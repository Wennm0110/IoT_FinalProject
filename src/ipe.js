import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { ensurePolicies, ensureWithAcp } from "./acp.js";
import { auditLog } from "./audit.js";
import { openDoorOutbox } from "./door-outbox.js";
import { directController } from "./ipe-matter.js";
import { acceptNotification, isDeletionNotice, subscribeNotifications } from "./notifications.js";
import { OneM2MError, carePaths, ipeClient, requestIdIsValid } from "./onem2m.js";
import { pollDoor, pollTemperature } from "./polling.js";

const notifyPath = "/onem2m/requests";

// Container limits keep the CSE from filling up: at most mni instances, mbs bytes, and instances older than mia seconds
// are removed. Sizes assume ≤ 1 kB per entry.
const DAY = 86400;
const LIMITS = {
  doorEvents: { mni: 2000, mbs: 2_000_000, mia: 30 * DAY },
  requests: { mni: 300, mbs: 300_000, mia: 7 * DAY },
  results: { mni: 800, mbs: 800_000, mia: 30 * DAY },
};

function workQueue(log, name) {
  let tail = Promise.resolve();
  return {
    push(work) {
      tail = tail.then(work).catch(error => log("ipe-error", { queue: name, error: error.message }));
    },
    drain: () => tail,
  };
}

async function cseWrite(write) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt === 2 || (error instanceof OneM2MError && error.httpStatus < 500)) throw error;
      await delay(150 * (attempt + 1));
    }
  }
}

async function provision(cse, paths, config, doorDevices, audit) {
  const ae = await cse.ensure("", 2, "m2m:ae", { rn: config.name, api: "N.care-ipe", rr: false, srv: ["4"] });
  if (ae.resource.aei !== config.origin) throw new Error(`${paths.ae} is registered to a different AE originator.`);
  // Every resource below carries an acpi, so access no longer depends on who happened to create it.
  const acp = await ensurePolicies(cse, paths.ae, config.origin, config.appOrigin, config.adminOrigin,
    (name, change) => audit.record(`acp-${change}`, { actor: config.origin, acp: `${paths.ae}/${name}` }));
  const read = [acp.read];
  // Extra doors (door-02 …) only exist in the scalability measurement; each gets the same structure as door-01.
  const extraDoors = doorDevices.filter(id => id !== "door-01");
  await Promise.all(extraDoors.map(async id => {
    await ensureWithAcp(cse, paths.ae, 28, "care:door", { rn: id, cnd: "edu.care.door" }, read);
    await ensureWithAcp(cse, `${paths.ae}/${id}`, 3, "m2m:cnt", { rn: "door-events", ...LIMITS.doorEvents }, read);
  }));
  await Promise.all([
    ensureWithAcp(cse, paths.ae, 28, "care:door", { rn: "door-01", cnd: "edu.care.door" }, read),
    ensureWithAcp(cse, paths.ae, 28, "care:plug", { rn: "plug-01", cnd: "edu.care.plug" }, read),
    ensureWithAcp(cse, paths.ae, 28, "care:temp", { rn: "temp-01", cnd: "edu.care.temperature" }, read),
  ]);
  await Promise.all([
    ensureWithAcp(cse, paths.door, 3, "m2m:cnt", { rn: "door-events", ...LIMITS.doorEvents }, read),
    ensureWithAcp(cse, paths.plug, 3, "m2m:cnt", { rn: "requests", ...LIMITS.requests }, [acp.command]),
    ensureWithAcp(cse, paths.plug, 3, "m2m:cnt", { rn: "command-results", ...LIMITS.results }, read),
    ensureWithAcp(cse, paths.plug, 28, "care:cmdSt",
      { rn: "command-status", cnd: "edu.care.commandStatus", phase: "idle" }, read),
  ]);
}

async function notifyServer(config, onRequest, onSubscriptionDeleted, log) {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== notifyPath) {
      response.writeHead(404).end();
      return;
    }
    try {
      const signal = await acceptNotification(request, response);
      const cin = signal.nev?.rep?.["m2m:cin"];
      if (isDeletionNotice(signal)) onSubscriptionDeleted();
      else if (signal.nev?.net === 3 && cin?.rn) onRequest(cin.rn);
    } catch (error) {
      log("notify-error", { error: error.message });
      if (!response.headersSent) response.writeHead(error.status ?? 400).end();
    }
  });
  server.listen(config.notifyPort, config.notifyHost);
  await once(server, "listening");
  const host = config.notifyHost.includes(":") ? `[${config.notifyHost}]` : config.notifyHost;
  return { server, url: config.notifyUrl ?? `http://${host}:${server.address().port}${notifyPath}` };
}

function decodeCommand(content) {
  let command;
  try {
    command = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (command?.action === "off" && requestIdIsValid(command.requestId)) return command.requestId;
}

export async function startIpe(config, matter, log = (type, data) => console.log(JSON.stringify({ type, ...data }))) {
  const cse = ipeClient(config);
  const audit = auditLog(config.auditPath, "ipe");
  const controller = matter.controller ?? directController(matter);
  const paths = carePaths(config.name);
  const doorDevices = controller.doorDevices ?? ["door-01"];
  if (doorDevices.some(id => !/^door-\d{2,3}$/.test(id))) throw new Error(`Invalid door device IDs: ${doorDevices}`);
  const doorEventsPath = deviceId => deviceId === "door-01" || deviceId === undefined ? paths.events :
    `${paths.ae}/${deviceId}/door-events`;
  const commands = workQueue(log, "commands");
  const readings = workQueue(log, "temperature");
  const subscriptions = [];
  let listener;
  let currentTemperature;
  const doorDelivery = openDoorOutbox(config.outboxPath ?? ".ipe-data/door-outbox.sqlite", {
    destination: JSON.stringify([cse.base, config.name, config.origin]),
    prepare: prepareCse,
    deliver: writeDoor,
    log,
  });

  async function writeDoor(resourceName, event) {
    const written = await cse.writeEntry(doorEventsPath(event.deviceId), resourceName, event);
    if (!written.created) {
      const saved = JSON.parse(written.resource.con);
      if (saved.closed !== event.closed || String(saved.eventNumber) !== String(event.eventNumber) ||
          String(saved.matterNodeId) !== String(event.matterNodeId) || saved.deviceId !== event.deviceId ||
          (saved.source ?? "subscribe") !== (event.source ?? "subscribe")) {
        throw new Error(`CSE resource ${resourceName} contains a different event`);
      }
    }
    return written.created;
  }

  function queueTemperature(fields) {
    readings.push(async () => {
      const updatedAt = new Date().toISOString();
      await cseWrite(() => cse.update(paths.temperature, "care:temp", { ...fields, upd: updatedAt }));
      log("temperature", { ...fields, updatedAt });
    });
  }

  async function prepareCse() {
    await provision(cse, paths, config, doorDevices, audit);
    await subscribeRequests();
    if (currentTemperature) queueTemperature(currentTemperature);
  }

  // Subscribe (or renew) and pick up every request, including any created while no subscription existed.
  async function subscribeRequests() {
    const outcome = await subscribeNotifications(cse, paths.requests, "ipe-requests", listener.url, 3,
      { exc: config.subscriptionExc });
    audit.record(`subscription-${outcome}`, { actor: config.origin, subscription: `${paths.requests}/ipe-requests` });
    const tree = await cse.get(`${paths.requests}?rcn=4`, "m2m:cnt");
    for (const request of tree["m2m:cin"] ?? []) enqueueRequest(request.rn);
  }

  function renewRequests() {
    log("subscription-expired", { subscription: `${paths.requests}/ipe-requests` });
    commands.push(subscribeRequests);
  }

  function updateStatus(record) {
    return cseWrite(() => cse.update(paths.status, "care:cmdSt", {
      rid: record.requestId, phase: record.phase, reason: record.reason, upd: record.updatedAt,
    }));
  }

  async function handleRequest(name) {
    if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(name)) return;
    const resource = await cse.find(`${paths.requests}/${name}`, "m2m:cin");
    if (!resource) return;
    const requestId = decodeCommand(resource.con);
    const requester = resource.cr;
    if (!requestId) {
      log("invalid-command", { name });
      audit.record("invalid-command", { actor: requester, request: `${paths.requests}/${name}` });
      return;
    }
    const finalName = `result-${requestId}`;
    const existing = await cse.find(`${paths.results}/${finalName}`, "m2m:cin");
    if (existing) {
      const status = await cse.get(paths.status, "care:cmdSt");
      if (status.rid === requestId && status.phase === "pending") await updateStatus(JSON.parse(existing.con));
      return;
    }

    const now = () => new Date().toISOString();
    const pending = { requestId, phase: "pending", reason: "awaiting-matter", updatedAt: now() };
    const started = await cseWrite(() => cse.writeEntry(paths.results, `pending-${requestId}`, pending));

    let result = { phase: "failed", reason: "interrupted" };
    if (started.created) {
      await updateStatus(pending);
      log("plug-command", pending);
      audit.record("plug-off-requested", { actor: requester, requestId, request: `${paths.requests}/${name}` });
      result = await controller.confirmPlugOff();
    }
    const final = { requestId, ...result, updatedAt: now() };
    await cseWrite(() => cse.writeEntry(paths.results, finalName, final));
    if (started.created || (await cse.get(paths.status, "care:cmdSt")).rid === requestId) await updateStatus(final);
    log("plug-command", final);
    audit.record("plug-off-result", { actor: config.origin, requestedBy: requester, requestId, phase: final.phase,
      reason: final.reason });
  }

  const enqueueRequest = name => commands.push(() => handleRequest(name));

  async function close() {
    await Promise.allSettled(subscriptions.map(subscription => subscription.close()));
    try {
      await doorDelivery.close();
    } finally {
      if (listener) await new Promise(resolve => listener.server.close(resolve));
      await Promise.all([commands.drain(), readings.drain()]);
      await audit.flush();
    }
  }

  try {
    listener = await notifyServer(config, enqueueRequest, renewRequests, log);
    audit.record("ipe-started", { actor: config.origin, cse: cse.base, syncMode: config.syncMode });
    const onDoor = event => {
      const { resourceName, ...data } = event;
      // A door paired after start-up has no container yet; it is picked up on the next IPE start.
      if (data.deviceId !== undefined && !doorDevices.includes(data.deviceId)) {
        log("door-unknown", { deviceId: data.deviceId });
        audit.record("door-unknown", { deviceId: data.deviceId, matterNodeId: String(data.matterNodeId) });
        return;
      }
      doorDelivery.enqueue(resourceName ?? `ev-${data.matterNodeId}-${data.eventNumber}`, data);
    };
    const onTemperature = changed => {
      currentTemperature = { ...currentTemperature, ...changed };
      if (doorDelivery.available) queueTemperature(changed);
    };
    if (config.syncMode === "poll") {
      const onError = error => log("matter-read-error", { error: error.message });
      subscriptions.push(await pollDoor(controller, config.pollIntervalMs, onDoor, onError));
      subscriptions.push(await pollTemperature(controller, config.pollIntervalMs, onTemperature, onError));
    } else {
      subscriptions.push(await controller.subscribeDoor(onDoor));
      subscriptions.push(await controller.subscribeTemperature(onTemperature));
    }
    await doorDelivery.start();
    if (doorDelivery.available) await readings.drain();
    return { paths, close, notificationUrl: listener.url, doorDelivery };
  } catch (error) {
    await close();
    throw error;
  }
}
