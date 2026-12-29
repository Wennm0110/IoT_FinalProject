import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { auditLog } from "./audit.js";
import { dashboardState } from "./dashboard-state.js";
import { acceptNotification, HttpProblem, isDeletionNotice, readJson, subscribeNotifications } from "./notifications.js";
import { appClient, carePaths, registerApp, requestIdIsValid, submitOff } from "./onem2m.js";

const assets = {
  "/": ["index.html", "text/html"],
  "/dashboard.css": ["dashboard.css", "text/css"],
  "/dashboard.js": ["dashboard.js", "text/javascript"],
  "/visual-demo.css": ["visual-demo.css", "text/css"],
  "/visual-demo.js": ["visual-demo.js", "text/javascript"],
};

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export function dashboardOptions(env = process.env) {
  return {
    host: env.DASHBOARD_HOST ?? "127.0.0.1",
    port: Number(env.DASHBOARD_PORT ?? 3020),
    callbackOrigin: env.DASHBOARD_CALLBACK_ORIGIN,
    auditPath: env.DASHBOARD_AUDIT_PATH ?? ".ipe-data/dashboard-audit.jsonl",
  };
}

export async function startDashboard(config, { host = "127.0.0.1", port = 3020, callbackOrigin, devices, controller,
  doorDelivery, auditPath, log = console.error } = {}) {
  const cse = appClient(config);
  const audit = auditLog(auditPath, "dashboard");
  const paths = carePaths(config.name);
  const state = dashboardState();
  const streams = new Set();
  const callbacks = new Map();
  const callbackToken = randomUUID();
  let ready = false;
  let refresh;
  let setup;
  let retry;
  let closed = false;
  let unsubscribeDelivery;
  let lastAvailable = doorDelivery?.available;

  const snapshot = () => ({
    ...state.snapshot(ready),
    demo: devices?.snapshot(),
    doorDelivery: doorDelivery?.snapshot(),
    syncMode: config.syncMode,
    sync: controller?.syncInfo?.(),
    matterWsConnected: controller?.connected,
  });
  const message = () => `event: dashboard\ndata: ${JSON.stringify(snapshot())}\n\n`;

  function publish() {
    const data = message();
    for (const stream of streams) {
      if (!stream.write(data)) stream.end();
    }
  }

  async function contentInstances(path) {
    return (await cse.get(`${path}?rcn=4`, "m2m:cnt"))["m2m:cin"] ?? [];
  }

  function syncFromCse() {
    if (!refresh) {
      refresh = Promise.all([
        contentInstances(paths.events), contentInstances(paths.requests), contentInstances(paths.results),
        cse.get(paths.status, "care:cmdSt"), cse.get(paths.temperature, "care:temp"),
      ]).then(([doors, requests, results, status, temperature]) => {
        doors.forEach(state.door);
        requests.forEach(state.request);
        results.forEach(state.commandResult);
        state.commandStatus(status);
        state.reading(temperature);
      }).finally(() => { refresh = undefined; });
    }
    return refresh;
  }

  function registerWithCse() {
    if (closed || setup || doorDelivery?.available === false) return setup;
    clearTimeout(retry);
    retry = undefined;
    setup = (async () => {
      await registerApp(cse);
      for (const { parent, url, eventType } of callbacks.values()) {
        await subscribeNotifications(cse, parent, "care-dashboard", url, eventType, { exc: config.subscriptionExc });
      }
      await syncFromCse();
      ready = !closed && doorDelivery?.available !== false;
    })().catch(error => {
      ready = false;
      log(`Dashboard CSE registration: ${error.message}`);
    }).finally(() => {
      setup = undefined;
      if (!closed && !ready && doorDelivery?.available !== false) {
        retry = setTimeout(registerWithCse, 1000);
        retry.unref();
      }
      publish();
    });
    return setup;
  }

  function addStream(response) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    streams.add(response);
    response.once("close", () => streams.delete(response));
    response.write(`retry: 1500\n\n${message()}`);
    if (ready) {
      syncFromCse().then(publish).catch(error => {
        log(`Dashboard refresh: ${error.message}`);
        ready = false;
        publish();
        void registerWithCse();
      });
    }
  }

  async function browserJson(request) {
    const origin = request.headers.origin;
    if (origin && origin !== `http://${request.headers.host}`) throw new HttpProblem(403, "請從照護介面送出請求");
    if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      throw new HttpProblem(415, "請使用 JSON 格式送出請求");
    }
    return readJson(request, 2048);
  }

  async function command(request, response) {
    if (!ready) throw new HttpProblem(503, "照護端正在等待 CSE 恢復");
    const input = await browserJson(request);
    if (input?.action !== "off" || !requestIdIsValid(input.requestId)) {
      throw new HttpProblem(400, "請提供有效的關閉請求 ID");
    }
    const result = await submitOff(cse, paths, input.requestId);
    audit.record("plug-off-submitted", { actor: config.appOrigin, client: request.socket.remoteAddress,
      requestId: input.requestId, created: result.created });
    if (state.request(result.resource)) publish();
    sendJson(response, 202, { requestId: input.requestId, accepted: true, created: result.created });
  }

  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://127.0.0.1").pathname;
      if (request.method === "GET" && Object.hasOwn(assets, path)) {
        const [filename, type] = assets[path];
        const asset = await readFile(new URL(`../web/${filename}`, import.meta.url));
        response.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" });
        response.end(asset);
      } else if (request.method === "GET" && path === "/api/stream") {
        addStream(response);
      } else if (request.method === "GET" && path === "/api/dashboard") {
        sendJson(response, 200, snapshot());
      } else if (request.method === "POST" && path === "/api/commands") {
        await command(request, response);
      } else if (request.method === "POST" && path === "/api/demo" && devices) {
        await devices.operate(await browserJson(request));
        sendJson(response, 200, devices.snapshot());
      } else if (request.method === "POST" && path === "/api/demo/door-upload" && devices && doorDelivery) {
        const input = await browserJson(request);
        if (typeof input?.paused !== "boolean") throw new HttpProblem(400, "請指定是否暫停門磁上傳");
        await doorDelivery.setPaused(input.paused);
        sendJson(response, 200, doorDelivery.snapshot());
      } else if (request.method === "POST" && callbacks.has(path)) {
        const signal = await acceptNotification(request, response);
        const { parent, url, eventType, key, apply } = callbacks.get(path);
        if (isDeletionNotice(signal)) {
          // The subscription used up its exc budget: subscribe again and reload what may have been missed.
          void subscribeNotifications(cse, parent, "care-dashboard", url, eventType, { exc: config.subscriptionExc })
            .then(() => {
              audit.record("subscription-renewed", { actor: config.appOrigin, subscription: `${parent}/care-dashboard` });
              return syncFromCse();
            })
            .then(publish)
            .catch(error => log(`Dashboard subscription renewal: ${error.message}`));
          return;
        }
        const resource = signal.nev?.rep?.[key];
        if (signal.nev?.net === eventType && resource && apply(resource)) publish();
      } else {
        sendJson(response, 404, { error: "找不到此頁面" });
      }
    } catch (error) {
      if (!(error instanceof HttpProblem)) log(`Dashboard request: ${error.message}`);
      if (!response.headersSent) {
        sendJson(response, error.status ?? 502, { error: error.status ? error.message : "暫時無法取得 CSE 確認" });
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(": connected\n\n");
  }, 15000);
  heartbeat.unref();
  const unsubscribeDevices = devices?.subscribe(publish);
  const unsubscribeController = controller?.onConnection(publish);

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(retry);
    unsubscribeDelivery?.();
    unsubscribeDevices?.();
    unsubscribeController?.();
    clearInterval(heartbeat);
    await setup;
    for (const stream of streams) stream.end();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await audit.flush();
  }

  try {
    server.listen(port, host);
    await once(server, "listening");
    const address = `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`;
    const base = callbackOrigin ? new URL(callbackOrigin).origin : address;
    const channels = [
      { name: "door", parent: paths.events, eventType: 3, key: "m2m:cin", apply: state.door },
      { name: "requests", parent: paths.requests, eventType: 3, key: "m2m:cin", apply: state.request },
      { name: "status", parent: paths.status, eventType: 1, key: "care:cmdSt", apply: state.commandStatus },
      { name: "temperature", parent: paths.temperature, eventType: 1, key: "care:temp", apply: state.reading },
    ];
    for (const channel of channels) {
      const path = `/onem2m/dashboard/${callbackToken}/${channel.name}`;
      callbacks.set(path, { ...channel, url: `${base}${path}` });
    }
    unsubscribeDelivery = doorDelivery?.subscribe(() => {
      const available = doorDelivery.available;
      if (available !== lastAvailable) {
        lastAvailable = available;
        if (available) void registerWithCse();
        else ready = false;
      }
      publish();
    });
    await registerWithCse();
    return { address, close };
  } catch (error) {
    await close();
    throw error;
  }
}
