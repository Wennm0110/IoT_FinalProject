import { visualDemo } from "./visual-demo.js";

const byId = id => document.getElementById(id);
const demo = visualDemo();
const timeOptions = {
  timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
};
const dateFormat = new Intl.DateTimeFormat("zh-TW", { ...timeOptions, month: "2-digit", day: "2-digit" });
const traceClock = new Intl.DateTimeFormat("zh-TW", { ...timeOptions, fractionalSecondDigits: 3 });
const clock = milliseconds => milliseconds ? dateFormat.format(milliseconds) : "—";
const phases = { queued: "待確認", pending: "待確認", confirmed: "已確認關閉", failed: "關閉確認失敗" };
const reasons = {
  "awaiting-matter": "等待 Matter 控制與讀回",
  "readback-off": "Matter 讀回狀態為關閉",
  "readback-not-off": "讀回狀態仍未關閉",
  "matter-timeout": "裝置回應逾時",
  "matter-communication": "無法與裝置通訊",
  interrupted: "前一次控制在確認前中斷",
};

let data = { ready: false, doorEvents: [], commands: [] };
let connected = false;
let connectionEstablished = false;
let rendered = false;
let lastOpenId;
let alertTimer;
let sending = false;
let retryId;
let selectedDoorId;
const browserTimes = new Map();

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function timestamp(milliseconds) {
  const element = node("time", "event-time", milliseconds ?
    dateFormat.format(milliseconds) + "." + String(milliseconds % 1000).padStart(3, "0") : "—");
  if (milliseconds) element.dateTime = new Date(milliseconds).toISOString();
  return element;
}

function reason(command) {
  return reasons[command.reason] ?? (command.phase === "queued" ? "CSE 已接收請求" : "等待插座回報");
}

function showConnection() {
  const live = connected && data.ready;
  const liveLabel = live ? "照護端即時連線" : connected ? "照護端等待 CSE" :
    connectionEstablished ? "照護端重新連線中" : "照護端連線中";
  byId("connection").dataset.live = String(live);
  if (byId("connection-label").textContent !== liveLabel) byId("connection-label").textContent = liveLabel;
  const phase = data.commands[0]?.phase;
  const awaiting = phase === "queued" || phase === "pending";
  byId("off-button").disabled = !live || sending || awaiting;
  byId("off-button").textContent = sending ? "送出中…" : awaiting ? "等待控制結果…" : retryId ?
    "重試關閉" : data.demo ? "遠端關閉插座" : "關閉插座";
  demo.setConnection(connected);
}

function renderDoors(events) {
  const latest = events[0];
  const lastOpen = events.find(event => !event.closed);
  byId("door-card").dataset.state = latest ? (latest.closed ? "closed" : "open") : "unknown";
  byId("door-state").textContent = latest ? (latest.closed ? "門已關上" : "門已開啟") : "等待事件";
  byId("door-detail").textContent = latest ?
    `最近${latest.closed ? "關門" : "開門"} ${clock(latest.at)}` : "收到第一筆事件後顯示門的狀態";
  if (rendered && lastOpen && lastOpen.id !== lastOpenId) {
    byId("door-announcement").textContent = `玄關開門 ${clock(lastOpen.at)}`;
    byId("door-alert-time").textContent = clock(lastOpen.at);
    const alert = byId("door-alert");
    alert.hidden = false;
    clearTimeout(alertTimer);
    alertTimer = setTimeout(() => { alert.hidden = true; }, 6500);
  }
  lastOpenId = lastOpen?.id;

  const eventIds = new Set(events.map(event => event.id));
  for (const id of browserTimes.keys()) if (!eventIds.has(id)) browserTimes.delete(id);
  const browserAt = rendered ? Date.now() : undefined;
  for (const { id } of events) if (!browserTimes.has(id)) browserTimes.set(id, browserAt);

  const list = byId("door-events");
  byId("door-empty").hidden = events.length > 0;
  const rows = Array.from(list.children);
  if (rows.length === events.length && rows.every((row, index) => row.dataset.eventId === events[index].id)) return;

  const buttons = new Map(Array.from(list.querySelectorAll("button"), button => [button.dataset.eventId, button]));
  const focused = document.activeElement;
  list.replaceChildren(...events.map(event => {
    let button = buttons.get(event.id);
    if (!button) {
      button = node("button", "event-choice");
      button.type = "button";
      button.dataset.eventId = event.id;
      button.setAttribute("aria-controls", "visual-trace");
      const name = node("span", "event-body");
      name.append(node("span", `event-dot${event.closed ? "" : " open"}`),
        node("span", "event-name", event.closed ? "關門" : "開門"),
        node("span", "event-meta", `${event.source === "poll" ? "輪詢 " : ""}#${event.eventNumber}`));
      button.append(name, timestamp(event.at));
    }

    const row = node("li", "event-row");
    row.dataset.eventId = event.id;
    row.dataset.eventNumber = event.eventNumber;
    row.append(button);
    return row;
  }));
  if (list.contains(focused)) focused.focus({ preventScroll: true });
}

function traceTime(id, milliseconds, empty = "—") {
  const time = byId(id);
  time.textContent = milliseconds ? traceClock.format(milliseconds) : empty;
  time.closest("li").dataset.ready = String(Boolean(milliseconds));
  if (milliseconds) time.dateTime = new Date(milliseconds).toISOString();
  else time.removeAttribute("datetime");
}

function renderTrace() {
  const { doorEvents, demo: devices, syncMode, matterWsConnected, doorDelivery } = data;
  const latest = devices ? doorEvents.find(event => event.nodeId === devices.door.nodeId) : doorEvents[0];
  const selected = doorEvents.find(event => event.id === selectedDoorId);
  selectedDoorId = selected?.id;
  const event = selected ?? latest;
  const isPoll = event?.source === "poll";
  const browserAt = browserTimes.get(event?.id);
  const waiting = !selected && devices && (latest ?
    latest.closed !== (devices.door.state === "closed") : devices.door.state === "open");
  const awaitingUpload = !selected && doorDelivery?.pending > 0 && (doorDelivery.paused || !doorDelivery.available);
  const websocketDown = matterWsConnected === false;
  byId("trace-event").textContent = event ?
    `${event.closed ? "關門" : "開門"} #${event.eventNumber} · ${isPoll ? "輪詢紀錄" : "Matter 事件"}` : "等待第一筆門磁事件";
  byId("trace-follow").hidden = !selected;
  for (const button of byId("door-events").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.eventId === selectedDoorId));
  }

  traceTime("trace-device", event?.deviceAt, isPoll ? "輪詢未量測" : "—");
  traceTime("trace-ipe", event?.ipeAt);
  traceTime("trace-cse", event?.storedAt);
  traceTime("trace-browser", browserAt, event ? "已載入紀錄" : "—");

  const note = byId("trace-note");
  let message = "操作門磁後，這裡會顯示各站收到資料的時間。";
  if (websocketDown) message = "Matter WebSocket 重連中。";
  else if (awaitingUpload) message = "IPE 已在本機保存新事件，等待補送至 CSE。";
  else if (waiting) message = syncMode === "poll" ? "現場門況已變更，等待下一次輪詢。" : "現場門況已變更，等待照護端更新。";
  else if (isPoll) message = "輪詢記錄的是讀到變化的時間。";
  else if (event) message = browserAt ? "點選下方門磁紀錄可查看個別事件。" : "這筆事件從 CSE 的歷史紀錄載入。";
  else if (syncMode === "poll") message = "每 10 秒讀取一次門磁，狀態改變時新增紀錄。";
  if (note.textContent !== message) note.textContent = message;
  note.dataset.waiting = String(Boolean(waiting || websocketDown || awaitingUpload));

  const latency = event?.ipeAt - event?.deviceAt;
  const hasLatency = devices && !isPoll && Number.isFinite(latency) && latency >= 0;
  byId("trace-latency").hidden = !hasLatency;
  if (hasLatency) byId("trace-latency-value").textContent = `${latency} ms`;
}

function renderTemperature(temperature) {
  byId("celsius").textContent = temperature?.celsius == null ? "—" : temperature.celsius.toFixed(1);
  const battery = temperature?.battery;
  byId("battery-text").textContent = battery == null ? "—" : `${battery}%`;
  const meter = byId("battery-meter");
  meter.hidden = battery == null;
  if (battery != null) meter.value = battery;
}

function renderRequests(commands) {
  const latest = commands[0];
  const phase = latest?.phase ?? "idle";
  const pill = byId("plug-phase");
  const detail = byId("plug-detail");
  const label = phases[phase] ?? "尚未操作";
  const explanation = latest ? reason(latest) : "等待遠端關閉請求";
  if (pill.textContent !== label) pill.textContent = label;
  if (detail.textContent !== explanation) detail.textContent = explanation;
  pill.dataset.phase = phase;
  byId("plug-card").dataset.phase = phase;
  byId("requests-empty").hidden = commands.length > 0;
  byId("requests").replaceChildren(...commands.map(command => {
    const row = node("li", "event-row request");
    row.dataset.requestId = command.requestId;
    const name = node("div", "");
    const identifier = node("p", "event-meta", command.requestId);
    identifier.title = command.requestId;
    name.append(node("p", "event-name", reason(command)), identifier);
    const result = node("div", "request-result");
    const badge = node("span", "result-pill", phases[command.phase]);
    badge.dataset.phase = command.phase;
    result.append(badge, timestamp(command.at));
    row.append(name, result);
    return row;
  }));
}

function feedback(text) {
  const element = byId("feedback");
  element.textContent = text;
  element.hidden = !text;
}

function render(next) {
  data = next;
  renderDoors(data.doorEvents);
  renderTrace();
  renderTemperature(data.temperature);
  renderRequests(data.commands);
  demo.render(data);
  if (retryId && data.commands.some(command => command.requestId === retryId)) {
    retryId = undefined;
    feedback("");
  }
  byId("last-sync").textContent = data.lastSync ? `最近同步 ${clock(data.lastSync)}` : "等待 oneM2M 資料";
  const matterStatus = byId("matter-connection");
  matterStatus.hidden = data.matterWsConnected === undefined && data.syncMode !== "poll";
  matterStatus.dataset.online = String(data.matterWsConnected !== false);
  const temperaturePlan = data.sync?.policy?.temperature;
  const modeLabel = data.syncMode === "poll" ? "10 秒輪詢" : data.syncMode === "policy" ?
    `每裝置策略${temperaturePlan ? `（溫度計${temperaturePlan.power === "battery" ? "電池" : "插電"} ${temperaturePlan.minInterval}–${temperaturePlan.maxInterval} 秒）` : ""}` :
    "事件訂閱";
  const matterLabel = data.matterWsConnected === undefined ? modeLabel :
    `Matter WebSocket ${data.matterWsConnected ? "已連線" : "正在重連"} · ${modeLabel}`;
  if (matterStatus.textContent !== matterLabel) matterStatus.textContent = matterLabel;
  rendered ||= data.ready;
  showConnection();
}

byId("door-events").addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button) return;
  selectedDoorId = selectedDoorId === button.dataset.eventId ? undefined : button.dataset.eventId;
  renderTrace();
  const heading = byId("trace-heading");
  heading.focus({ preventScroll: true });
  byId("visual-trace").scrollIntoView({ block: "nearest" });
});

byId("trace-follow").addEventListener("click", () => {
  selectedDoorId = undefined;
  byId("trace-heading").focus({ preventScroll: true });
  renderTrace();
});

if (document.fullscreenEnabled) {
  const presentation = byId("presentation-toggle");
  presentation.hidden = false;
  presentation.addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      byId("presentation-message").textContent = "此瀏覽器無法切換全螢幕。";
    }
  });
  document.addEventListener("fullscreenchange", () => {
    byId("presentation-label").textContent = document.fullscreenElement ? "離開全螢幕" : "全螢幕";
  });
}

const stream = new EventSource("/api/stream");
stream.onopen = () => {
  connected = true;
  connectionEstablished = true;
  showConnection();
};
stream.onerror = () => {
  connected = false;
  showConnection();
};
stream.addEventListener("dashboard", event => render(JSON.parse(event.data)));

byId("off-button").addEventListener("click", async () => {
  const requestId = retryId ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2, "0")).join("");
  retryId = requestId;
  sending = true;
  feedback("");
  showConnection();
  try {
    const response = await fetch("/api/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, action: "off" }),
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) throw new Error(`Request ${response.status}`);
    retryId = undefined;
  } catch {
    if (retryId === requestId) feedback("暫未收到 CSE 確認。重試會沿用這一筆請求。");
  } finally {
    sending = false;
    showConnection();
  }
});
