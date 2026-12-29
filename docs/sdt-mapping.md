# Matter、本系統資源與 oneM2M TS-0023 SDT 對照

TS-0023 的名稱取自 ACME 2026.5.3 內附的 SDT 定義檔（`acmecse/init/cod-dev.fcp`、`cod-mc.fcp`，命名空間 `org.onem2m.common`）。本系統的自訂型別定義在 `cse/init/care.fcp`。

## 1. 裝置層級

| 裝置 | Matter 裝置類型 | 本系統資源 | TS-0023 裝置模型 | TS-0023 中包含的模組 |
| --- | --- | --- | --- | --- |
| 門磁 `door-01` | Contact Sensor | `care:door`（`door-01`）＋子 CNT `door-events` | `deviceDoor`（`cod:devD0`） | `doorStatus`、`openLevel`、`lock` |
| 插座 `plug-01` | On/Off Plug-in Unit | `care:plug`（`plug-01`）＋ `requests`、`command-status`、`command-results` | `deviceSmartPlug`（`cod:deSPg`） | `binarySwitch`、`faultDetection`、`relativeCurrentEnergyConsumption`、`smartDevicePowerOutage` |
| 溫度計 `temp-01` | Temperature Sensor＋Power Source（電池） | `care:temp`（`temp-01`） | `deviceThermometer`（`cod:devTr`） | `temperature`、`battery`、`temperatureAlarm` |

TS-0023 這一版沒有「接觸感測器」裝置模型，最接近的是 `deviceDoor`。

## 2. 屬性層級

| Matter（端點 1） | Matter 單位與型別 | 本系統欄位 | 轉換 | TS-0023 模組．屬性 | TS-0023 型別 |
| --- | --- | --- | --- | --- | --- |
| BooleanState `0x0045` / StateValue `0x0000` | bool，`true` = 關 | `door-events` CIN 的 `closed`、`state` | 直接對應 | `doorStatus.doorState`（`dooSe`） | nonNegInteger 列舉* |
| BooleanState `0x0045` / StateChange 事件 `0x00` | 事件，含 event number 與時間 | 每個事件一筆 CIN：`eventNumber`、`matterEpochMs`、`ipeReceivedAt` | 事件序號做 CIN 名稱 | 無對應（SDT 只描述目前狀態） | — |
| OnOff `0x0006` / OnOff `0x0000` | bool | IPE 讀回後寫入 `command-results` | `false` 代表已關 | `binarySwitch.state`（`state`） | boolean |
| OnOff `0x0006` / Off 指令 `0x00` | 指令 | `requests` CIN `{"requestId","action":"off"}` | IPE 收到通知後執行 | 以寫入 `binarySwitch.state=false` 表示，沒有指令物件 | — |
| （Invoke＋讀回的結果） | — | `care:cmdSt`：`rid`、`phase`、`reason`、`upd` | — | 無對應；`faultDetection` 的 `status`、`code`、`description` 可部分表達失敗 | — |
| TemperatureMeasurement `0x0402` / MeasuredValue `0x0000` | int16，0.01 °C | `care:temp.tmp` | ÷100 → 攝氏 | `temperature.currentTemperature`（`curT0`） | float |
| TemperatureMeasurement `0x0402` / Min、MaxMeasuredValue | int16，0.01 °C | 未存（裝置模擬器內使用） | ÷100 | `temperature.minValue`、`maxValue` | float |
| PowerSource `0x002F` / BatPercentRemaining `0x000C` | uint8，0.5 % | `care:temp.bpct` | ÷2 → 百分比 | `battery.level`（`lvl`） | integer |
| PowerSource `0x002F` / FeatureMap | bitmap，Battery 位元 | 不存，A′ 用來選同步策略 | — | 無直接對應 | — |
| （IPE 寫入時間） | — | `upd` | ISO 8601 | 各模組共有的 `dataGenerationTime`（`dgt`） | timestamp |

\* ACME 定義檔只記錄 `doorState` 的型別為 nonNegInteger，沒有列舉值。報告引用前請對照 TS-0023 的 `enumDoorState` 定義，確認「開」與「關」各對應哪個數值。

## 3. 為什麼使用自訂型別

標準模型可以完整表示「裝置現在的狀態」，本系統另外要做的三件事，在 SDT 中沒有標準寫法：

1. **保留每一次門磁變化（UC1）**
   `doorStatus.doorState` 只有一個值，新的狀態會覆蓋舊的。開門再關門若只更新這個屬性，CSE 上最後只看得到「關」，跟論文輪詢漏事件是同一類問題，只是發生在 CSE 這一端。訂閱者雖然會收到兩次更新通知，但通知送丟或照護端暫時離線時，CSE 上沒有可以補回的歷史紀錄。本系統讓每個 Matter `StateChange` 對應一筆 CIN，並用事件序號命名，所以可以去重、重送，也能事後查詢。

2. **分開「要求」與「結果」（UC2）**
   用 SDT 控制插座，是由 App 把 `binarySwitch.state` 改成 `false`。這個屬性同時代表「希望的狀態」與「實際的狀態」：CSE 收下寫入就回成功，這時裝置還沒動作，失敗時 IPE 只能把舊值寫回去。這正是論文 §7.3.4 指出的問題。本系統把流程拆成 `requests`（App 的要求）、`command-status`（最新狀態）、`command-results`（每個 `requestId` 的最終結果），`confirmed` 一定在 Matter 讀回 OnOff=false 之後才寫入。

3. **權限可以照角色劃分（ACP）**
   在 SDT 模型中，App 要控制插座就需要 `binarySwitch` 的 UPDATE 權限，有了這個權限也就能直接把狀態改成任意值。ACME 雖然支援屬性層級的 `aca`，但「能要求關閉」與「能宣告已關閉」用的是同一個屬性，仍然分不開。本系統的 App 只有在 `requests` 建立 CIN 的權限，結果只有 IPE 能寫。

此外，論文擴充 SDT 時使用 `mtd:` 命名空間，本系統沿用同樣的做法（`flexContainer`＋自訂 `cnd`），命名空間改為 `care:`。

## 4. 對 TS-0023 的改進建議（預期貢獻 ②）

建議新增一個可附加在任何可控制模組（例如 `binarySwitch`、`lock`、`openLevel`）旁的 ModuleClass：

| 名稱建議 | 屬性 | 型別 | 說明 |
| --- | --- | --- | --- |
| `commandStatus` | `requestID` | string | 對應發出指令的請求，用於重送去重與事後對帳 |
| | `phase` | 列舉：`pending`、`confirmed`、`failed` | 指令目前的狀態 |
| | `reason` | string | 結果原因，例如 `readback-off`、`matter-timeout`、`matter-communication` |
| | `targetState` | 依所附模組而定 | 要求的目標值，與模組本身的「實際值」分開 |
| | `dataGenerationTime` | timestamp | 與其他模組相同 |

有了這個模組，「CSE 收下要求」和「裝置確實執行」可以分開表示，IPE 實作也有標準寫法可依循。存取控制也能自然切開：App 只能寫 `targetState`，`phase` 只有 IPE 能寫。

## 5. 若需要與標準模型互通

如果第三方 App 只看得懂標準 SDT，可以讓 IPE 另外維護一組標準資源（`deviceDoor`、`deviceSmartPlug`、`deviceThermometer`），依上表同步寫入目前狀態；事件歷史和控制流程仍使用 `care:` 型別。這部分本專案沒有實作，可列為未來工作。
