# 系統架構與驗證

## 運作模式

| 入口 | Matter Controller | IPE 接收方式 |
| --- | --- | --- |
| `npm run demo:system` | Open Home Foundation Matter Server 1.6.1，三台虛擬裝置使用各自的模擬 Matter 網路位址 | WebSocket，schema 15 |
| `IPE_SYNC_MODE=poll npm run demo:system` | 同一套 Matter Server，停用它的自動訂閱 | WebSocket 每 10 秒執行 Matter Read |
| `MATTER_SERVER_URL=ws://127.0.0.1:5580/ws npm run demo:system` | 另一程序中的 Matter Server，例如 Python Matter Server 8.1.2 | WebSocket，從已配對節點選出門磁、插座和溫度計 |
| `npm run demo:web` | 內嵌 matter.js Controller | 程式內呼叫，沿用原有展示流程 |

主要 Demo 的裝置、Controller 和照護端可以在同一台主機執行。Controller 與 IPE 之間仍建立一條真正的 TCP WebSocket 連線。ACME 預設在 `8081`，照護介面在 `3020`，IPE 通知入口在 `3010/onem2m/requests`。內建 Matter Server 會在 loopback 取得空閒 TCP 埠，程式啟動時會印出其 WebSocket 位址。

## 門磁資料上行

```mermaid
sequenceDiagram
    participant D as 門磁
    participant M as Matter Server
    participant I as IPE AE
    participant C as ACME CSE
    participant U as 照護端
    D-->>M: Matter StateChange
    M-->>I: WebSocket node_event
    I->>I: 事件寫入 SQLite
    I->>C: 建立 door-events CIN
    opt 寫入未確認
        Note over I: 保留待送事件
        I->>C: 恢復後以相同名稱補送
    end
    C-->>I: 確認或讀回同名 CIN
    I->>I: 標記已送
    C-->>U: oneM2M 子資源建立通知
    Note over U: 後端用 SSE 更新瀏覽器
```

- **事件識別**用 Matter fabric、Node ID、Event Number 組合 CIN 名稱。SQLite 以寫入目的地與事件名稱為唯一鍵，開門與關門各存一筆。如果 ACME 已保存同名 CIN，IPE 會先核對裝置與事件內容，再確認送達。
- **IPE 到 CSE**採持久化待送佇列。IPE 收到事件時先提交 SQLite，再按入列順序上傳。CSE 的回覆若逾時，IPE 沿用同一事件名稱重試，等待間隔由 250 ms 增至最多 2 秒。程序重啟後會讀取先前未完成的項目。ACME 保存的門磁歷史上限為 2,000 筆。
- **Matter 到 IPE**的 WebSocket 重連會重新建立訂閱。schema 14 以上向門磁讀取仍保留的 `StateChange`，schema 11 讀取 Matter Server 的診斷事件歷史。這一段可補回的事件受裝置或伺服器的留存範圍限制。
- **溫度與電量**在端點 1 讀取 `1/1026/0` 和 `1/47/12`。溫度除以 100 得攝氏值，電量除以 2 得百分比。IPE 有變動才更新 `temp-01`，照護端訂閱該資源的更新。
- **輪詢對照**先讀初始 `StateValue`，之後每 10 秒比較新讀值。讀到的前後狀態不同才寫入 `source: poll` 的 CIN，該 CIN 記錄 IPE 偵測時間。

## 插座指令下行

```mermaid
sequenceDiagram
    participant U as 照護端
    participant C as ACME CSE
    participant I as IPE AE
    participant M as Matter Server
    participant P as 插座
    U->>C: 建立 requests CIN 與 requestId
    C-->>I: 通知新請求
    I->>C: 寫入 pending
    I->>M: WebSocket device_command Off
    M->>P: Matter Invoke
    I->>M: WebSocket read_attribute 1/6/0
    M->>P: Matter Read
    P-->>M: OnOff 屬性
    M-->>I: Read 回應
    I->>C: 寫入 confirmed 或 failed
    C-->>U: command-status 資源更新通知
```

`requestId` 讓請求、處理中狀態和最終結果可以對帳。需先成功執行 `Off`，再單獨送出 Matter Read 並讀到 `OnOff=false`，才能回報 `confirmed`。裝置離線、讀回為開啟或逾時會回報 `failed`。WebSocket Controller 的 2.1 秒截止時間涵蓋 Invoke 與 Read。從瀏覽器送出到顯示結果的總時間還會包含 CSE 與照護端的傳遞時間。

| oneM2M 資源 | 用途 | 通知對象 |
| --- | --- | --- |
| `care-ipe` AE | IPE 的 oneM2M 身分 | 由 IPE 建立 |
| `door-01/door-events` CNT | 按事件序號保存門磁 CIN | 照護後端 |
| `plug-01/requests` CNT | App 建立 `Off` 請求 CIN | IPE 和照護後端 |
| `plug-01/command-status` FCNT | 最新控制狀態 | 照護後端 |
| `plug-01/command-results` CNT | 按 `requestId` 保存處理中與最終結果 | 提供重新連線後查詢 |
| `temp-01` FCNT | 溫度、電量與更新時間 | 照護後端 |

`cse/init/care.fcp` 定義了 `care:door`、`care:plug`、`care:cmdSt` 與 `care:temp` 等自訂 FCNT。`tmp`、`bpct`、`upd` 是照護端使用的欄位。若報告要引用 TS-0023 的標準裝置模組，可將上述 Matter 屬性與標準 SDT 模組另行對照。

## 外接 Python Matter Server

這條路徑在一般 Linux 或 WSL 主機啟動 Python Matter Server。使用 Python 3.12，在專案目錄執行下列指令。開發用虛擬裝置可使用測試 DCL 選項。

```bash
python3.12 -m venv .venv-matter
.venv-matter/bin/python -m pip install 'python-matter-server[server]==8.1.2'
.venv-matter/bin/matter-server --storage-path "$PWD/.python-matter-data" --listen-address 127.0.0.1 --port 5580 --enable-test-net-dcl
```

用 `npm start -- door`、`npm start -- plug`、`npm start -- temperature` 各啟動一個虛擬裝置。透過 Python Matter Server 介面使用各裝置的配對碼進行 `commission_with_code`，裝置已在 IP 網路上時可傳入 `network_only: true`。配對後用下列指令啟動 IPE 與照護網頁。虛擬裝置的 `door-01`、`plug-01`、`temp-01` 序號會自動匹配。也可指定 `MATTER_DOOR_NODE_ID`、`MATTER_PLUG_NODE_ID` 和 `MATTER_TEMPERATURE_NODE_ID`，端點 1 需要提供對應的 Matter Cluster。 [Python Matter Server WebSocket API](https://github.com/matter-js/python-matter-server/blob/main/docs/websockets_api.md)

```bash
MATTER_SERVER_URL=ws://127.0.0.1:5580/ws npm run demo:system
```

端到端測試使用 Open Home Foundation Matter Server 與三台虛擬裝置。Python Matter Server 的套件可以安裝，但測試環境拒絕 SDK 開啟 netlink socket，原生 CHIP 堆疊在完成初始化前停止。`npm test` 另外用 schema 11 格式測試 `node_event`、重連補回、`Off` 與 `read_attribute`，Python 端完整配對與上行測試要在能啟動 CHIP 的主機執行。 [相容 API 說明](https://github.com/matter-js/matterjs-server/blob/main/docs/websockets_api.md#python-matter-server-compatibility)

## 檢查紀錄

| 測項 | 實測結果 |
| --- | --- |
| 門磁相隔 150 ms 開關 | WebSocket 傳遞兩筆 `StateChange`，ACME 存兩筆相異 CIN，照護介面保留兩筆紀錄 |
| 插座正常與離線 | 正常時讀回關閉才確認，離線時回報失敗，重新上線可接受新的控制請求 |
| 同一個 `requestId` 重送 | 只保留一筆處理中和一筆最終結果 |
| WebSocket 全斷 | 保持 Matter Server 與裝置運作時，斷線期間的開門和關門在重連後補回，既有 CIN 維持原筆數 |
| ACME 停機與 IPE 重啟 | 停機後先保存 8 筆。在 ACME 維持停機時強制結束並重啟 Demo，8 筆仍在，也能再收 2 筆。ACME 恢復後依入列順序補回 10 筆，漏失與重複皆為 0，內容及原始時間與 SQLite 相符。 |
| 網頁模擬上傳中斷 | 待送達 10 筆時 CSE 的門磁紀錄維持原筆數。按恢復後待送變為 0、已補送增加 10 筆。 |
| 溫度與電量 | 插座離線時，室溫仍更新，電量保留 80% |
| 10 秒輪詢對照 | 150 ms 開關全落在兩個讀取點中間時存入 0 筆，持續開門跨過讀取點時存入 1 筆 |
| 瀏覽器 | 裝置操作、門磁四站時間軸、查看舊事件與跟隨最新、插座控制成功與離線失敗、重新整理載回紀錄、全螢幕和手機排版 |

本機 ACME 停機測試中，從首次觀察到 CSE 恢復回應至最後一筆補送的 CSE 寫入回覆約為 636 ms。`measure:door` 使用相同主機的 Matter epoch 時間與 IPE 收到 ACME 成功回覆的時間量測正常運作的延遲。預設做 100 次切換，每次相隔 200 ms，並輸出平均、p95、最大值、漏失與順序。瀏覽器收到事件的時間另由展示頁記錄。

加入 SQLite 佇列後，一輪 100 次驗證共寫入 100 筆，依序抵達、漏失 0 筆。裝置變化至 ACME 寫入回覆的平均為 67.68 ms，p95 為 75 ms，最大值為 82 ms。這些數字對應本機虛擬裝置、單一門磁及 200 ms 切換間隔。

提案的 1、2、5 秒各組重播、在線與離線各 20 次控制耗時、溫度訊息量，以及 10／30 台的單核壓力測試，可沿這套資料路徑繼續量測。
