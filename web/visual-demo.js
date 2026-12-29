const element = id => document.getElementById(id);

export function visualDemo() {
  const sending = new Map();
  let available = false;
  let devices;
  let delivery;

  function error(message) {
    const notice = element("sim-error");
    notice.textContent = message;
    notice.hidden = !message;
  }

  function updateControls() {
    if (!devices) return;
    const { door, plug, temperature } = devices;
    const open = door.state === "open";
    const cycling = sending.get("door") === "door-cycle";
    const doorBusy = !available || door.busy || sending.has("door");
    const plugBusy = !available || plug.busy || sending.has("plug");
    const temperatureBusy = !available || temperature.busy || sending.has("temperature");
    element("sim-door-toggle").textContent = open ? "關上門" : "打開門";
    element("sim-door-toggle").disabled = doorBusy;
    element("sim-door-cycle").textContent = cycling ? "短開門進行中…" : "短開門 3 秒";
    element("sim-door-cycle").disabled = doorBusy || open;
    element("sim-plug-connection").textContent = plug.online ? "模擬斷線" : "恢復上線";
    element("sim-plug-connection").disabled = plugBusy;
    element("sim-plug-on").disabled = plugBusy || !plug.online || plug.on;
    element("sim-temperature-input").disabled = temperatureBusy;
    element("sim-temperature-submit").disabled = temperatureBusy;
    element("sim-door-state").textContent = open ? (cycling ? "門已打開 · 將自動關上" : "門已打開") : "門已關上";
    element("delivery-toggle").disabled = !available || !delivery || sending.has("door-upload");
  }

  async function issue(kind, input, url = "/api/demo") {
    if (!available || sending.has(kind)) return;
    sending.set(kind, input.action);
    error("");
    updateControls();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error((await response.json()).error || "裝置操作未完成");
    } catch (failure) {
      error(failure.name === "TimeoutError" ? "裝置操作逾時，請確認目前狀態" : failure.message);
    } finally {
      sending.delete(kind);
      updateControls();
    }
  }

  element("sim-door-toggle").addEventListener("click", () => {
    if (devices) void issue("door", { action: devices.door.state === "open" ? "door-close" : "door-open" });
  });
  element("sim-door-cycle").addEventListener("click", () => { void issue("door", { action: "door-cycle" }); });
  element("sim-plug-on").addEventListener("click", () => { void issue("plug", { action: "plug-on" }); });
  element("sim-plug-connection").addEventListener("click", () => {
    if (devices) void issue("plug", { action: devices.plug.online ? "plug-offline" : "plug-online" });
  });
  element("sim-temperature-form").addEventListener("submit", event => {
    event.preventDefault();
    void issue("temperature", { action: "temperature", value: element("sim-temperature-input").valueAsNumber });
  });
  element("delivery-toggle").addEventListener("click", () => {
    if (delivery) void issue("door-upload", { paused: !delivery.paused }, "/api/demo/door-upload");
  });

  function renderDelivery(status) {
    const panel = element("door-delivery");
    panel.hidden = !status;
    if (!status) return;
    const { paused, available, pending, received, recovered, storageError } = status;
    const waiting = paused || !available;
    const label = storageError ? "本機寫入失敗" : paused ? "模擬上傳中斷" : !available ? "等待 CSE" :
      pending ? "上傳中" : "已同步";
    panel.dataset.phase = storageError ? "error" : waiting ? "waiting" : "online";
    const badge = element("delivery-status");
    if (badge.textContent !== label) badge.textContent = label;
    element("delivery-received").textContent = received;
    element("delivery-pending").textContent = pending;
    element("delivery-recovered").textContent = recovered;
    element("delivery-toggle").textContent = paused ? "恢復門磁上傳" : "模擬門磁上傳中斷";
  }

  return {
    render(data) {
      if (!data.demo) return;
      if (!devices) {
        document.body.classList.add("visual-mode");
        document.title = "智慧照護 Demo｜Matter × oneM2M";
        element("page-title").textContent = "智慧照護 Demo";
        element("page-description").textContent = "模擬家人進出、插座斷線和室溫變化，即時查看照護端收到的回報。";
        element("simulator").hidden = false;
        element("mobile-jump").hidden = false;
      }
      devices = data.demo;
      delivery = data.doorDelivery;
      renderDelivery(delivery);
      const { door, plug, temperature } = devices;
      element("sim-door").dataset.state = door.state;
      const plugState = !plug.online ? "offline" : plug.on ? "powered" : "off";
      element("sim-plug").dataset.state = plugState;
      element("sim-plug-state").textContent = plugState === "offline" ? "插座離線" : plugState === "powered" ? "正在供電" : "已關閉";
      element("sim-temperature-state").textContent = temperature.celsius.toFixed(1);
      updateControls();
    },
    setConnection(connected) {
      available = connected;
      updateControls();
    },
  };
}
