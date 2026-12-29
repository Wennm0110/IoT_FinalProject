import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { openDoorOutbox } from "./door-outbox.js";
import { directController } from "./ipe-matter.js";
import { acceptNotification, subscribeNotifications } from "./notifications.js";
import { OneM2M, OneM2MError, carePaths, requestIdIsValid } from "./onem2m.js";
import { pollDoor, pollTemperature } from "./polling.js";

const notifyPath = "/onem2m/requests";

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

async function provision(cse, paths, name, origin) {
  const ae = await cse.ensure("", 2, "m2m:ae", { rn: name, api: "N.care-ipe", rr: false, srv: ["4"] });
  if (ae.resource.aei !== origin) throw new Error(`${paths.ae} is registered to a different AE originator.`);
  await Promise.all([
    cse.ensure(paths.ae, 28, "care:door", { rn: "door-01", cnd: "edu.care.door" }),
    cse.ensure(paths.ae, 28, "care:plug", { rn: "plug-01", cnd: "edu.care.plug" }),
    cse.ensure(paths.ae, 28, "care:temp", { rn: "temp-01", cnd: "edu.care.temperature" }),
  ]);
  await Promise.all([
    cse.ensure(paths.door, 3, "m2m:cnt", { rn: "door-events", mni: 2000 }),
    cse.ensure(paths.plug, 3, "m2m:cnt", { rn: "requests", mni: 300 }),
    cse.ensure(paths.plug, 3, "m2m:cnt", { rn: "command-results", mni: 800 }),
    cse.ensure(paths.plug, 28, "care:cmdSt", { rn: "command-status", cnd: "edu.care.commandStatus", phase: "idle" }),
  ]);
}

async function notifyServer(config, onRequest, log) {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== notifyPath) {
      response.writeHead(404).end();
      return;
    }
    try {
      const signal = await acceptNotification(request, response);
      const cin = signal.nev?.rep?.["m2m:cin"];
      if (signal.nev?.net === 3 && cin?.rn) onRequest(cin.rn);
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
  const cse = new OneM2M(config.cseBase, config.origin);
  const controller = matter.controller ?? directController(matter);
  const paths = carePaths(config.name);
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
    const written = await cse.writeEntry(paths.events, resourceName, event);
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
    await provision(cse, paths, config.name, config.origin);
    await subscribeNotifications(cse, paths.requests, "ipe-requests", listener.url, 3);
    const tree = await cse.get(`${paths.requests}?rcn=4`, "m2m:cnt");
    for (const request of tree["m2m:cin"] ?? []) enqueueRequest(request.rn);
    if (currentTemperature) queueTemperature(currentTemperature);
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
    if (!requestId) {
      log("invalid-command", { name });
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
      result = await controller.confirmPlugOff();
    }
    const final = { requestId, ...result, updatedAt: now() };
    await cseWrite(() => cse.writeEntry(paths.results, finalName, final));
    if (started.created || (await cse.get(paths.status, "care:cmdSt")).rid === requestId) await updateStatus(final);
    log("plug-command", final);
  }

  const enqueueRequest = name => commands.push(() => handleRequest(name));

  async function close() {
    await Promise.allSettled(subscriptions.map(subscription => subscription.close()));
    try {
      await doorDelivery.close();
    } finally {
      if (listener) await new Promise(resolve => listener.server.close(resolve));
      await Promise.all([commands.drain(), readings.drain()]);
    }
  }

  try {
    listener = await notifyServer(config, enqueueRequest, log);
    const onDoor = event => {
      const { resourceName, ...data } = event;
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
