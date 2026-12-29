# CareSync — Matter–oneM2M 智慧照護系統

本專案以居家照護為情境，將 Matter 虛擬門磁、智慧插座及溫度感測器透過 IPE 接入 oneM2M 平台（ACME CSE），提供瀏覽器照護儀表板。系統支援門磁即時事件、斷線期間的事件保存與恢復補送、遠端插座控制及回讀確認，以及溫度狀態同步。

原始實作版本是 v0.5.0。後續修訂加入 ACP 存取控制、HTTPS 與密碼驗證、稽核紀錄、每裝置同步策略（A′）和提案驗證項目的量測。

| 文件 | 內容 |
| --- | --- |
| [系統架構與驗證](docs/architecture.md) | 完整資料流程與量測結果 |
| [Demo 操作教學](docs/demo-tutorial.md) | 在 Windows 逐步操作，附每一步的預期結果 |
| [安全檢核表](docs/security-checklist.md) | 安全措施、明文段落與已知限制 |
| [SDT 對照](docs/sdt-mapping.md) | Matter 屬性、自訂 FCNT 與標準模組的對照 |

## 系統架構

```mermaid
flowchart LR
    D["Matter 虛擬裝置<br/>門磁 / 插座 / 溫度計"] <-->|Matter| M["Matter Server"]
    M <-->|WebSocket| I["IPE"]
    I <-->|持久化門磁待送事件| Q[("SQLite")]
    I -->|oneM2M HTTPS| C["ACME CSE"]
    C -->|HTTP 通知| I
    A["照護後端"] -->|oneM2M HTTPS| C
    C -->|HTTP 通知| A
    A <-->|HTTP / SSE| W["瀏覽器儀表板"]
```

門磁事件由 IPE 接收並先存入 SQLite 待送佇列，再寫進 CSE。照護後端收到 oneM2M 通知後，用 SSE 更新瀏覽器。遠端插座控制由照護端建立請求，IPE 執行 Matter 指令並讀回裝置狀態，再回報控制結果。

## 專案結構

```text
.
├── cse/
│   ├── acme.ini                  # ACME CSE 設定範本
│   └── init/care.fcp             # 自訂 flexContainer 類型
├── docs/                         # 架構、教學、安全檢核表、SDT 對照
│   └── results/                  # 量測數據（CSV）
├── src/
│   ├── devices.js                # Matter 虛擬裝置
│   ├── visual-devices.js         # 網頁操作與裝置狀態連動
│   ├── embedded-matter-server.js # 內嵌 Matter Server
│   ├── matter-websocket.js       # Matter Server WebSocket 客戶端
│   ├── ipe-matter.js             # Matter Controller 與 IPE 整合
│   ├── ipe.js                    # IPE 資源映射、事件同步及控制
│   ├── door-outbox.js            # SQLite 持久化門磁待送佇列
│   ├── polling.js                # 固定 10 秒輪詢對照
│   ├── sync-policy.js            # 每裝置同步策略（A′）
│   ├── onem2m.js                 # oneM2M 用戶端
│   ├── notifications.js          # 訂閱建立、續訂與通知接收
│   ├── acp.js                    # ACP 存取控制規則
│   ├── audit.js                  # 稽核紀錄
│   ├── env.js                    # 讀取 ipe.env
│   ├── setup-cse.js              # 產生 CSE 設定、憑證與密碼
│   ├── self-signed.js            # 自簽憑證
│   ├── dashboard.js              # 照護後端與 SSE
│   ├── dashboard-state.js        # 儀表板狀態
│   ├── measure-*.js, scale-ipe.js # 量測腳本
│   └── run*.js                   # 裝置、IPE、App、儀表板與 Demo 入口
├── web/                          # 照護端與虛擬裝置操作畫面
└── test/                         # 單元測試與系統整合測試
```

## 1. 啟動 ACME CSE

以下是 Linux 或 WSL 的指令，Windows 請照 [Demo 操作教學](docs/demo-tutorial.md)。需要 Git、瀏覽器、Python 3.11 以上，以及 Node.js 22.19 以上的 22.x 或 24.5 以上。

```bash
git clone https://github.com/Wennm0110/IoT_FinalProject.git
cd IoT_FinalProject
```

在終端 A 執行：

```bash
python3 -m venv .venv
.venv/bin/python -m pip install acmecse==2026.5.3
npm ci --ignore-scripts
npm run cse:setup
.venv/bin/acmecse --base-directory "$PWD/.cse-data" --headless
```

`npm run cse:setup` 會準備 `.cse-data/`（設定、自簽憑證、隨機密鑰）和 `ipe.env`（用戶端密碼），兩者都不進 git。重跑會保留既有密碼和資料，加上 `-- --reset` 會清空已存的資源。程式啟動時自動讀取 `ipe.env`。

CSE 的網址是 `https://127.0.0.1:8081/care-cse`。ACME 會啟動時載入 `care.fcp`，讓 IPE 能建立提案中的自訂 `flexContainer`。CSE 只接受本機連線。打開新終端也要進入同一個專案目錄。

## 2. 用瀏覽器操作 Demo

看見 ACME 啟動後，在終端 B 執行下列指令。

```bash
npm run demo:system
```

看見「可視化 Demo 已啟動」後開啟 [http://127.0.0.1:3020](http://127.0.0.1:3020)。這個指令會啟動三台虛擬裝置、Open Home Foundation 的 Matter Server、IPE 和照護網頁，並連到終端 A 的 ACME CSE。頁首顯示照護端連線狀態，架構圖下方顯示 Matter WebSocket 狀態和同步模式。投影時可按「全螢幕」，再用 Esc 回到原畫面。

| 示範情境 | 網頁上的操作 | 可看到的結果 |
| --- | --- | --- |
| 短暫開門 | 按「短開門 3 秒」 | 門的圖示會打開再關上。照護端收到開門提醒，事件列表保留兩筆紀錄。 |
| 插座正常關閉 | 先按「現場開啟」，再按「遠端關閉插座」 | 插座圖示先亮起。回讀成功後，照護端顯示「已確認關閉」，裝置端圖示也會熄滅。 |
| 插座離線 | 按「模擬斷線」，再按「遠端關閉插座」 | 從「待確認」轉成「關閉確認失敗」，並顯示失敗原因。可按「恢復上線」。 |
| 溫度更新 | 輸入溫度後按「調整溫度」 | 虛擬溫度計先更新，照護端在收到 Matter 屬性回報和 oneM2M 通知後更新。 |

畫面將裝置操作與照護端回報並列。「門磁事件時間軸」會跟隨最新事件，顯示門磁變化、IPE 收到、CSE 寫入和網頁收到的時間。點開任一筆門磁紀錄可查看那次開門或關門，再按「回到最新」恢復跟隨。內建虛擬裝置模式另顯示門磁到 IPE 的毫秒差。從 CSE 載入的歷史事件會在網頁接收欄顯示「已載入紀錄」。照護介面也保留同一個 `requestId` 給 HTTP 回覆未抵達時的重試。

### 門磁斷線補送

1. 在左側「門磁補送」按「模擬門磁上傳中斷」。這個按鈕會暫停 IPE 的門磁上傳，ACME 與 Matter WebSocket 可以繼續運作。
2. 用「打開門」和「關上門」交替操作 5 次。等「待送」增加 10 筆，右側門磁紀錄仍維持上次同步的內容。
3. 按「恢復門磁上傳」。等「待送」回到 0、「已補送」增加 10 筆，再從右側列表打開紀錄查看原始門磁時間。

要驗證 ACME 實際停機，可在終端 A 按 Ctrl+C，保留終端 B 的 Demo。在網頁操作門磁後，等「待送」累積，再用第一節最後一行指令重啟 ACME。IPE 會自動重連並補送。也可以在 ACME 停機期間重啟 Demo，再查看待送筆數。

SQLite 檔案預設是 `.ipe-data/door-outbox.sqlite`，由 Node.js 內建的 SQLite 模組建立。重啟時沿用同一個專案目錄及 CSE 連線設定。若要自訂檔案位置，可設定 `IPE_OUTBOX_PATH`，並在重啟時沿用該路徑。畫面計數以目前的 CSE 位址及 IPE 身分累計。 [Node.js SQLite 文件](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html)

### 10 秒輪詢對照

另開一個展示組時可執行下列指令。`IPE_AE` 和 `DASHBOARD_PORT` 讓對照組和訂閱組有各自的資源樹與畫面，`IPE_NOTIFY_PORT=0` 讓 IPE 分配空閒回呼埠。

```bash
IPE_SYNC_MODE=poll IPE_AE=care-poll DASHBOARD_PORT=3021 IPE_NOTIFY_PORT=0 npm run demo:system
```

在 [http://127.0.0.1:3021](http://127.0.0.1:3021) 操作。若開門與關門都落在兩次 Matter Read 之間，輪詢前後會同樣看到關門。若讓門維持開啟直到下一次 Read，CSE 會留下標成「輪詢」的變化紀錄，時間軸的裝置變化欄會標示「輪詢未量測」。

### 每裝置同步策略（A′）

```bash
IPE_SYNC_MODE=policy IPE_AE=care-policy DASHBOARD_PORT=3022 IPE_NOTIFY_PORT=0 npm run demo:system
```

`policy` 模式關掉 Matter Server 對所有節點一致的自動訂閱，改由 IPE 依每台裝置的供電方式各自開一條 Matter 訂閱。供電方式從 PowerSource cluster 的 FeatureMap（`1/47/65532`，Battery 位元）判斷，沒有這個 cluster 的裝置視為插電。

| 供電 | 預設 min／max interval | 環境變數 | 套用於 |
| --- | --- | --- | --- |
| 插電 | 0 秒／60 秒 | `IPE_MAINS_MIN_INTERVAL`、`IPE_MAINS_MAX_INTERVAL` | 門磁：另訂閱 `StateChange` 事件並標為 urgent，不受 min interval 延遲 |
| 電池 | 30 秒／300 秒 | `IPE_BATTERY_MIN_INTERVAL`、`IPE_BATTERY_MAX_INTERVAL` | 溫度計：30 秒內的多次變化合併成一次回報 |

頁首會顯示目前套用的策略。外接 Matter Server 時需用 `--disable-auto-subscription` 啟動，且 schema 須為 14 以上。`npm run demo:web`（內嵌 matter.js Controller）仍使用固定間隔，不支援 `policy`。

三種模式的訊息量可用下列指令比較，不需要 CSE：

```bash
npm run measure:sync -- --duration 90 --change-every 2 --csv docs/results/sync.csv
```

### 終端操作

`npm run demo:web` 提供內嵌 matter.js Controller 的網頁模式。終端示範可用 `npm run demo`，並在另一個終端執行 `npm run dashboard`。

| 終端 B 的操作 | 可以看到的結果 |
| --- | --- |
| `door cycle 150` | 模擬關閉的門在開門 150 毫秒後再關上。IPE 依事件序號寫入 `open`、`closed` 兩筆。也能分別輸入 `door open` 或 `door close`。 |
| `plug on`，接著 `off online-1` | 模擬插座原本開啟，App 在 CSE 建立請求。收到 `confirmed` 後可用 `status` 確認插座已關。 |
| `plug offline`，接著 `off offline-1` | 插座停止回應。IPE 在 Matter 控制逾時或通訊失敗後寫入 `failed`。可用 `plug online` 重新啟動插座。 |
| `temp 26.5` | 溫度改為 26.5 °C。CSE 依裝置訂閱回報更新，電量初始為 80%。 |
| `status` 或 `exit` | 查看三台裝置當前狀態，或結束本次 Demo。 |

另開終端可使用 App 指令直接讀寫 CSE。

```bash
npm run app -- events
npm run app -- temperature
npm run app -- off app-1
npm run app -- result app-1
npm run app -- status
```

每次要執行新一次關閉動作時，使用新 `requestId`。同一 `requestId` 代表同一筆請求。`off` 印出的接收結果對應 CSE 建立請求，待 `result` 顯示 `confirmed` 才代表 IPE 已讀回關閉狀態。`failed` 代表 IPE 無法確認關閉，原因會一併保存。

## 3. 資源配置及流程

| `/care-cse/care-ipe` 底下的路徑 | oneM2M 類型 | 資料和觸發點 |
| --- | --- | --- |
| `door-01/door-events` | `FCNT` 下的 `CNT` | 每個 Matter `StateChange` 建一筆 `CIN`。用 Matter fabric、Node ID 和事件序號命名，重送時可對到同一筆。 |
| `plug-01/requests` | `FCNT` 下的 `CNT` | App 寫入內容 `{"requestId":"app-1","action":"off"}` 的 `CIN`，CSE 的子資源建立通知會叫醒 IPE。 |
| `plug-01/command-status` | `FCNT` 下的自訂 `FCNT` | 最新處理狀態，包含 `rid`、`phase`、`reason`、`upd`。 |
| `plug-01/command-results` | `FCNT` 下的 `CNT` | 依請求 ID 保留 `pending-<id>` 和 `result-<id>`，方便 App 查詢與 IPE 重啟後對帳。 |
| `temp-01` | `FCNT` | `tmp` 是攝氏溫度，`bpct` 是電量百分比，`upd` 是 IPE 更新時間。 |

IPE 只在 requests 容器訂閱「直接子資源建立」。門磁事件的 `ipeReceivedAt` 由 IPE 收到事件時記錄，終端的 `cseAckAt` 則在 CSE 成功接受寫入後輸出。當 Matter 有提供 epoch 時鐘，資料另外包含 `matterEpochMs`。這些欄位可用於下一步量測同步延遲。

照護介面在 `door-events` 和 `requests` 訂閱子資源建立，在 `command-status` 和 `temp-01` 訂閱資源更新。瀏覽器重新連線時，後端會從 CSE 恢復事件和控制紀錄。預設介面和 CSE 回呼都在本機 `127.0.0.1:3020`，可用 `DASHBOARD_HOST`、`DASHBOARD_PORT` 和 `DASHBOARD_CALLBACK_ORIGIN` 設定跨主機連線。

### 存取控制（ACP）

照護端以自己的 AE `Ccare-app` 連線，不再使用 CSE 管理者 `CAdmin`（ACME 對管理者略過所有 ACP 檢查）。IPE 在自己的 AE 下建立兩個 `<ACP>`，並把 `acpi` 設到每個它建立的資源上。兩個 ACP 的 `pvs` 列出 IPE 和管理者 `CcareAdmin`，只有這兩者能修改權限本身。

| ACP | 套用到 | IPE | 照護端 `Ccare-app` |
| --- | --- | --- | --- |
| `acp-care-read` | `door-01`、`door-events`、`plug-01`、`command-status`、`command-results`、`temp-01` | 除 DELETE 外全部（55） | RETRIEVE＋DISCOVERY；CREATE 僅限子資源型別 `<subscription>`（`acod/chty=[23]`） |
| `acp-care-command` | `plug-01/requests` | 除 DELETE 外全部（55） | RETRIEVE＋DISCOVERY；CREATE 僅限 `<contentInstance>` 與 `<subscription>`（`chty=[4,23]`） |

結果：照護端只能讀取、訂閱，以及在 `requests` 送出關閉請求。改寫 `command-status`、偽造門磁事件或控制結果、刪除容器、修改 ACP，CSE 都回 `4103 ORIGINATOR_HAS_NO_PRIVILEGE`；未列在 ACP 的其他 originator 連讀取都會被拒。`npm run test:ipe` 的第一個子測試逐項驗證這些規則。之前已建立的資源在 IPE 重啟時會自動補上 `acpi`。若要改用其他照護端身分，設定 `CSE_APP_ORIGIN`（需以 `C` 開頭），IPE 與照護端要用同一個值。

## 4. 接上分開執行的虛擬裝置

整合 Demo 和下方的獨立程序模式擇一執行。CSE 的設定可以共用。沿用上一版的啟動方式，在各自的終端執行一行並記下配對碼。

```bash
npm start -- door
npm start -- plug
npm start -- temperature
```

在專案目錄的 `ipe.env`（`cse:setup` 已建立）加上下列設定，換成實際配對碼。設定檔中的 `::1` 適合同一台 Linux／WSL 上的 IPv6 loopback。若有調整裝置位址或埠，可以使用 `MATTER_DOOR_HOST`、`MATTER_PLUG_HOST`、`MATTER_TEMPERATURE_HOST` 與同前綴的 `*_PORT`。

```dotenv
MATTER_HOST=::1
MATTER_DOOR_CODE=門磁配對碼
MATTER_PLUG_CODE=插座配對碼
MATTER_TEMPERATURE_CODE=溫度計配對碼
```

```bash
IPE_ENV_FILE=ipe.env npm run ipe
```

IPE 的 Controller 配對資料預設在 `.ipe-matter`，模擬裝置仍使用 `.matter-data`。若裝置已配給先前的測試 Controller，可在各裝置終端設定 `MATTER_SIM_STORAGE=.matter-data-ipe` 再啟動一套使用新配對碼的裝置。跨主機部署時，`CSE_BASE` 可指定 CSE 入口，`IPE_NOTIFY_HOST`、`IPE_NOTIFY_PORT`、`IPE_NOTIFY_URL` 可設定 CSE 能連到的回呼位置，`IPE_NOTIFY_URL` 需以 `/onem2m/requests` 結尾。預設回呼是 `http://127.0.0.1:3010/onem2m/requests`。

## 驗證

`npm test` 驗證模擬裝置、Python Matter Server schema 11 的訊息格式，以及已寫入但回覆中斷時的佇列續送。ACME 跑起來後，可執行下列測試。整合測試會各自建立獨立的 AE。

```bash
npm run test:ipe
npm run test:dashboard
npm run test:system
npm run measure:door -- --count 100 --interval-ms 200
```

### 提案驗證項目的量測

以下指令都需要 ACME 已啟動（`measure:sync` 除外），結果存成 CSV，彙整在[系統架構與驗證](docs/architecture.md#提案驗證項目的量測結果)。

| 指令 | 對應提案 | 內容 |
| --- | --- | --- |
| `npm run measure:miss -- --count 20 --csv docs/results/miss.csv` | UC1 遺漏事件率 | 1／2／5 秒間隔各切換 20 次，比較 subscribe／policy／poll 寫入 CSE 的筆數與延遲 |
| `npm run measure:control -- --count 20 --csv docs/results/control.csv` | UC2 控制確認 | 插座在線、離線各送 20 次關閉，量 App 建立請求到 CSE 出現結果的時間 |
| `npm run measure:sync -- --duration 90 --csv docs/results/sync.csv` | UC3 省電策略 | 三種模式下電池溫度計的 Matter 訊息數與延遲 |
| `npm run measure:scale -- --devices 10,30 --duration 60 --period 2 --csv docs/results/scale.csv` | 擴充性 | 10／30 台裝置，所有門磁週期切換，IPE 獨立成子行程並綁定 1 個 CPU 核心 |

`measure:scale` 在 Windows 用 ProcessorAffinity、在 Linux 用 `taskset` 綁核，結果的 `pinnedToOneCore` 會標示是否成功。多出來的門磁（`door-02`…）寫入各自的 `door-NN/door-events`，套用同一個 ACP。

`test:system` 實測 Matter Server → WebSocket → IPE → ACME → 照護端資料，包含 WebSocket 重連、暫停上傳後補齊 10 筆門磁事件、插座回讀與輪詢對照。`measure:door` 記錄每次狀態變化至 CSE 接受寫入的時間，並印出收到的筆數、漏失、平均、p95 和最大值。Python Matter Server 外接方式在[系統架構與驗證](docs/architecture.md#外接-python-matter-server)。

規格參考 [oneM2M TS-0009 HTTP Header Fields](https://specifications.onem2m.org/ts/ts-0009/latest/6.4/)、[ACME FlexContainer Policies](https://acmecse.net/development/FlexContainerPolicies/) 與 [HTML Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)。

## 專案成員

    成員     │                               負責內容                               │
├──────────────┼──────────────────────────────────────────────────────────────────────┤
│ Wennm0110    │ 原始系統 v0.5.0：虛擬裝置、IPE、門磁斷線補送、照護網頁               │
├──────────────┼──────────────────────────────────────────────────────────────────────┤
│ jeremylu0830 │ 存取控制（ACP）、HTTPS 與密碼驗證、稽核紀錄、同步策略 A′、量測與文件 │

## 授權

本專案為課程期末專題，目前未另行指定開源授權。
