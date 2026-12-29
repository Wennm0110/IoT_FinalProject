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

每個上表資源都帶 `acpi`：`requests` 用 `acp-care-command`，其餘用 `acp-care-read`。IPE（`C<IPE_AE>`）擁有除 DELETE 外的權限；照護端 `Ccare-app` 只能讀取、訂閱，並只能在 `requests` 建立 CIN，所以 `command-status` 與 `command-results` 只有 IPE 能寫。規則細節見 README 的「存取控制（ACP）」與 `src/acp.js`。TLS、密碼驗證、container 上限、訂閱續訂與稽核見[安全檢核表](security-checklist.md)。本文件的量測數據都是加入 TLS 和密碼驗證前的結果，加入後的比較也在該表。

`cse/init/care.fcp` 定義了 `care:door`、`care:plug`、`care:cmdSt` 與 `care:temp` 等自訂 FCNT。`tmp`、`bpct`、`upd` 是照護端使用的欄位。與 TS-0023 標準模組的逐欄對照、為什麼使用自訂型別，以及對 TS-0023 的改進建議，見 [SDT 對照](sdt-mapping.md)。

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

### UC3：電池溫度計的訊息量（`measure:sync`）

條件：每種模式 90 秒，溫度每 2 秒變化一次（共 45 次，屬於變化頻繁的情況），電池策略 30／300 秒。「Matter 訊息」計算 IPE 對溫度計發出的 Read（輪詢）或收到的訂閱回報；空的 keep-alive 回報不會傳到 WebSocket，所以不在計數內。原始數據見 `docs/results/sync.csv`。

| 模式 | Matter 訊息 | 每分鐘 | IPE 看到的不同值 | 平均延遲 | 最大延遲 |
| --- | --- | --- | --- | --- | --- |
| 10 秒輪詢（論文） | 9 | 5.97 | 10 | 5.9 秒 | 10.0 秒 |
| 一致訂閱（改良 A） | 45 | 29.88 | 46 | 0.07 秒 | 0.07 秒 |
| 每裝置策略（改良 A′） | 3 | 1.99 | 4 | 16.0 秒 | 30.1 秒 |

- 每裝置策略的訊息量比輪詢少 67%，比一致訂閱少 93%。代價是溫度最多晚 30 秒（min interval），這對室溫監測可以接受。
- 一致訂閱在每次變化都立刻回報，即時性最好，但對電池裝置反而是三者中最耗電的，這正是需要 A′ 的原因。
- 溫度不變時，輪詢仍固定每分鐘 6 次 Read；訂閱類模式只在 max interval 送 keep-alive，差距會更大。

`policy` 模式的整合測試（`test:system`）另外確認：門磁 150 ms 開關仍在 2 秒內寫入兩筆 CIN；3 秒內四次溫度變化只產生一次回報，且最後的值正確；自動訂閱關閉時插座控制仍能確認；WebSocket 重連後會重新建立各裝置訂閱。

## 提案驗證項目的量測結果

環境：Windows 11，Node.js 24，ACME 2026.5.3（tinydb），虛擬 Matter 網路（無無線傳輸，絕對延遲偏低，應看相對差異）。原始數據在 `docs/results/`，量測指令見 README。

### UC1：遺漏事件率（`measure:miss`，每組 20 次切換）

| 模式 | 間隔 | 寫入 CSE | 遺漏率 | 平均延遲 | p95 | 最大 |
| --- | --- | --- | --- | --- | --- | --- |
| 事件訂閱（A） | 1 秒 | 20／20 | 0% | 86 ms | 122 ms | 150 ms |
| 事件訂閱（A） | 2 秒 | 20／20 | 0% | 89 ms | 131 ms | 134 ms |
| 事件訂閱（A） | 5 秒 | 20／20 | 0% | 96 ms | 132 ms | 133 ms |
| 每裝置策略（A′） | 1 秒 | 20／20 | 0% | 89 ms | 132 ms | 132 ms |
| 每裝置策略（A′） | 2 秒 | 20／20 | 0% | 92 ms | 133 ms | 134 ms |
| 每裝置策略（A′） | 5 秒 | 20／20 | 0% | 80 ms | 119 ms | 121 ms |
| 10 秒輪詢（論文） | 1 秒 | 2／20 | 90% | — | — | — |
| 10 秒輪詢（論文） | 2 秒 | 4／20 | 80% | — | — | — |
| 10 秒輪詢（論文） | 5 秒 | 0／20 | 100% | — | — | — |

- 兩種訂閱模式在所有間隔都是 0 遺漏，平均與最差延遲都低於 1 秒，達成提案標準。門磁事件標為 urgent，所以 A′ 的延遲跟 A 相同。
- 輪詢在 5 秒間隔是 100% 遺漏：門每 5 秒切換一次，10 秒剛好切換兩次，每次讀到的狀態都和上次相同（取樣混疊），整段時間 CSE 沒有任何紀錄。這說明輪詢的遺漏不只發生在「很快的開關」，週期性的變化也可能完全看不到。
- 輪詢紀錄沒有裝置端時間，無法算延遲；理論上偵測延遲是 0–10 秒。

### UC2：控制確認（`measure:control`，各 20 次）

| 插座 | 結果 | 3 秒內 | 平均 | p95 | 最大 | IPE 內部平均 |
| --- | --- | --- | --- | --- | --- | --- |
| 在線 | 20 次 confirmed，事後確認插座皆已關閉 | 20／20 | 74 ms | 95 ms | 98 ms | 約 22 ms |
| 離線 | 20 次 failed | 20／20 | 2,168 ms | 2,184 ms | 2,189 ms | 約 2,120 ms |

時間從 App 在 CSE 建立請求開始，到 App 讀到 `result-<id>` 為止（App 每 20 ms 查一次，含最多約 20 ms 誤差）。離線時間主要是 IPE 的 2.1 秒 Matter 截止時間。論文做法是 CSE 先回成功、事後回寫舊值，App 無法分辨成功或失敗。

### 擴充性（`measure:scale`，IPE 獨立行程並綁定 1 個 CPU 核心，每組 60 秒）

| 裝置數 | 門磁數 | 切換週期 | 事件／秒 | 送出 | 寫入 CSE | 平均延遲 | p95 | 最大 | IPE CPU（單核 %） | IPE 記憶體 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 8 | 2 秒 | 4.0 | 239 | 239 | 81 ms | 89 ms | 110 ms | 1.2% | 173 MB |
| 30 | 28 | 2 秒 | 13.9 | 837 | 837 | 84 ms | 92 ms | 149 ms | 3.9% | 178 MB |
| 10 | 8 | 0.5 秒 | 15.8 | 947 | 947 | 84 ms | 95 ms | 237 ms | 4.1% | 174 MB |
| 30 | 28 | 0.5 秒 | 55.2 | 3,313 | 3,313 | 1,488 ms | 4,148 ms | 4,737 ms | 12.1% | 218 MB |

- 所有組合都是 0 遺漏。一般負載下，裝置從 10 台增加到 30 台，延遲幾乎不變（81 → 84 ms），CPU 隨事件量線性增加且仍很低。
- 壓力組（30 台、每門每秒切換 2 次，約 55 事件／秒）延遲上升到平均 1.5 秒，但 IPE 只用了 12% 單核 CPU，所以瓶頸不在 IPE 運算。推測是待送佇列逐筆寫入 CSE：55 筆／秒等於每筆只有約 18 ms，與本機 ACME（tinydb）單筆寫入時間相當，佇列因此累積。事件都保留在 SQLite 中並依序補送，沒有遺失。若要提高上限，可改成多個門磁平行寫入，或換用效能較好的 CSE 資料庫，可列為未來改進。
- 壓力組是刻意誇大的負載；照護情境下，一戶的門磁一天約數十次事件，30 戶也遠低於一般負載組。
