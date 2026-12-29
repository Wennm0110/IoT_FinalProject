import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { MatterClient } from "@matter-server/ws-client";
import WebSocket from "ws";
import { subscriptionFor, syncCounters, syncPolicyConfig } from "./sync-policy.js";

const temperaturePath = "1/1026/0";
const batteryPath = "1/47/12";
const doorPath = "1/69/0";
const plugPath = "1/6/0";
const serialPath = "0/40/15";
const serials = { door: "door-01", plug: "plug-01", temperature: "temp-01" };
const expectedPath = { door: doorPath, plug: plugPath, temperature: temperaturePath };

export function matterSession(url) {
  let socket;
  const silent = () => {};
  const client = new MatterClient(url, {
    wsFactory: address => (socket = new WebSocket(address)),
    logger: { debug: silent, info: silent, warn: silent, error: silent },
  });
  client.commandTimeout = 4000;
  return {
    client,
    async start() {
      const deadline = new AbortController();
      const expiry = delay(6000, undefined, { signal: deadline.signal, ref: false }).then(() => {
        throw new Error(`No Matter Server handshake at ${url}`);
      });
      try {
        await Promise.race([client.startListening(), expiry]);
        const schema = client.serverInfo?.schema_version;
        if (!Number.isSafeInteger(schema) || schema < 11) throw new Error(`Unsupported Matter Server schema: ${schema}`);
      } finally {
        deadline.abort();
      }
    },
    close() {
      client.disconnect();
      if (socket?.readyState === WebSocket.CONNECTING) socket.close();
    },
  };
}

function resolveRoles(nodes, env) {
  const roles = {};
  for (const [role, serial] of Object.entries(serials)) {
    const name = `MATTER_${role.toUpperCase()}_NODE_ID`;
    const configured = env[name];
    const matching = Object.values(nodes).filter(node => configured ? String(node.node_id) === configured :
      node.attributes[serialPath] === serial);
    if (matching.length !== 1) throw new Error(`Expected one ${role} on the Matter Server. Set ${name} to its paired Node ID.`);
    const node = matching[0];
    if (!Object.hasOwn(node.attributes, expectedPath[role])) throw new Error(`Node ${node.node_id} lacks ${expectedPath[role]} for ${role}`);
    roles[role] = node.node_id;
  }
  if (new Set(Object.values(roles).map(String)).size !== 3) throw new Error("Use distinct Matter Node IDs for the three devices");
  return roles;
}

// Every node whose serial is door-NN is a door. door-01 is the primary one (same as before); the rest exist
// for the scalability measurement and are written to /<IPE AE>/door-NN/door-events.
function resolveDoors(nodes, roles) {
  // Keyed by String(node_id); keeps the server's own node_id value, which may be a bigint.
  const doors = new Map([[String(roles.door), { deviceId: "door-01", nodeId: roles.door }]]);
  for (const node of Object.values(nodes)) {
    const serial = node.attributes[serialPath];
    if (typeof serial === "string" && /^door-\d{2,3}$/.test(serial) && serial !== "door-01" &&
        String(node.node_id) !== String(roles.door) && Object.hasOwn(node.attributes, doorPath)) {
      doors.set(String(node.node_id), { deviceId: serial, nodeId: node.node_id });
    }
  }
  return doors;
}

const counterKey = deviceId => deviceId === "door-01" ? "door" : deviceId;

function reading(attributes = {}) {
  const value = {};
  if (Number.isFinite(attributes[temperaturePath])) value.tmp = attributes[temperaturePath] / 100;
  if (Number.isFinite(attributes[batteryPath])) value.bpct = attributes[batteryPath] / 2;
  return value;
}

// sync: "subscribe" = the Matter Server's own subscription, the same for every node (improvement A);
//       "policy"    = the IPE opens one subscription per device with intervals from its power source (A′);
//       "poll"      = no subscription, the IPE reads every 10 s (the paper's baseline).
// "policy" and "poll" need the Matter Server to run with auto subscription disabled.
export async function connectMatterWebSocket({ url, env = process.env, log = () => {}, sync = "subscribe",
  policy = syncPolicyConfig(env) }) {
  if (!/^wss?:\/\//.test(url)) throw new Error("MATTER_SERVER_URL must be a ws:// or wss:// address");
  const doorListeners = new Set();
  const temperatureListeners = new Set();
  const connectionListeners = new Set();
  const counters = syncCounters();
  const plans = {};
  let roles, doors, fabric, active, opening, connectTask, retry;
  let closed = false;
  let temperatureReportQueued = false;

  function connectedClient() {
    if (!active?.client.connection.connected) throw new Error("Matter Server WebSocket is offline");
    return active.client;
  }

  function doorEvent(raw) {
    const deviceId = doors?.get(String(raw.node_id))?.deviceId;
    if (!deviceId || raw.endpoint_id !== 1 || raw.cluster_id !== 69 || raw.event_id !== 0) return;
    const closed = raw.data?.stateValue ?? raw.data?.state_value ?? raw.data?.[0];
    const eventNumber = String(raw.event_number);
    if (typeof closed !== "boolean" || !/^\d+$/.test(eventNumber)) return;
    const timestamp = Number(raw.timestamp);
    const matterNodeId = String(raw.node_id);
    const event = {
      resourceName: `ev-${fabric}-${matterNodeId}-${eventNumber}`,
      deviceId, matterNodeId, eventNumber, closed,
      source: "subscribe", state: closed ? "closed" : "open",
      matterEpochMs: raw.timestamp_type === 1 && Number.isSafeInteger(timestamp) ? timestamp : undefined,
      matterSystemMs: raw.timestamp_type === 0 && Number.isSafeInteger(timestamp) ? timestamp : undefined,
      ipeReceivedAt: new Date().toISOString(),
    };
    for (const listener of doorListeners) listener(event);
  }

  function sendTemperature(client) {
    const sample = reading(client.nodes[String(roles.temperature)]?.attributes);
    for (const listener of temperatureListeners) listener(sample);
  }

  async function replayDoor(client) {
    if (doorListeners.size === 0) return;
    if (client.serverInfo.schema_version < 14) {
      try {
        const { events } = await client.sendCommand("diagnostics", 0, {}, 2000);
        if (active?.client === client && Array.isArray(events)) events.forEach(doorEvent);
      } catch (error) {
        log("matter-event-replay-error", { error: error.message });
      }
      return;
    }
    // Newer servers can read each device's journal even when nobody was listening on WebSocket.
    await Promise.all([...doors.values()].map(async ({ nodeId }) => {
      try {
        const { events } = await client.read({ node_id: nodeId, event_paths: [{ path: "1/69/0" }] }, 2500);
        if (active?.client === client && Array.isArray(events)) events.forEach(doorEvent);
      } catch (error) {
        log("matter-event-replay-error", { nodeId: String(nodeId), error: error.message });
      }
    }));
  }

  function applyReport(role, client, data) {
    if (role === "door") {
      (data?.events ?? []).forEach(doorEvent);
    } else {
      const sample = reading(data?.attributes);
      if (Object.keys(sample).length) for (const listener of temperatureListeners) listener(sample);
    }
  }

  // target: { key, role, nodeId }. key names the plan and counter: "door" (door-01), "temperature", or door-NN.
  async function openSubscription(session, target) {
    const { client } = session;
    const { key, role, nodeId } = target;
    const { power, minInterval, maxInterval, ...paths } = subscriptionFor(role, client.nodes[String(nodeId)]?.attributes, policy);
    const listener = {
      report(data) {
        if (active !== session) return;
        counters.report(key);
        applyReport(role, client, data);
      },
      closed() {
        if (active === session && !closed) {
          log("matter-subscription-ended", { key });
          retrySubscription(session, target);
        }
      },
    };
    const priming = await client.subscribe({ node_id: nodeId, ...paths, min_interval: minInterval, max_interval: maxInterval },
      listener, 6000);
    plans[key] = { nodeId: String(nodeId), power, minInterval, maxInterval };
    log("matter-sync-policy", { key, ...plans[key] });
    counters.report(key);
    applyReport(role, client, priming);
  }

  function retrySubscription(session, target, waitMs = 1000) {
    const timer = setTimeout(async () => {
      if (active !== session || closed) return;
      try {
        await openSubscription(session, target);
      } catch (error) {
        log("matter-subscribe-error", { key: target.key, error: error.message });
        retrySubscription(session, target, Math.min(waitMs * 2, 10000));
      }
    }, waitMs);
    timer.unref();
  }

  async function openPolicySubscriptions(session) {
    const targets = [
      ...[...doors.values()].map(({ deviceId, nodeId }) => ({ key: counterKey(deviceId), role: "door", nodeId })),
      { key: "temperature", role: "temperature", nodeId: roles.temperature },
    ];
    await Promise.all(targets.map(async target => {
      try {
        await openSubscription(session, target);
      } catch (error) {
        // A device that is offline at start-up must not keep the others from syncing.
        log("matter-subscribe-error", { key: target.key, error: error.message });
        retrySubscription(session, target);
      }
    }));
  }

  function scheduleReconnect() {
    if (closed || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      connectTask = connect().catch(error => {
        log("matter-ws-retry", { error: error.message });
        scheduleReconnect();
      });
    }, 650);
    retry.unref();
  }

  async function connect() {
    const session = matterSession(url);
    const { client } = session;
    opening = session;
    client.addNodeEventListener(event => {
      if (active !== session) return;
      const deviceId = doors.get(String(event.node_id))?.deviceId;
      if (sync === "subscribe" && deviceId) counters.report(counterKey(deviceId));
      doorEvent(event);
    });
    client.addEventListener("nodes_changed", change => {
      if (active !== session || String(change.nodeId) !== String(roles.temperature)) return;
      // The server announces each changed attribute separately; one report carrying two counts once.
      if (sync === "subscribe" && change.reason === "attribute_updated" && !temperatureReportQueued) {
        temperatureReportQueued = true;
        counters.report("temperature");
        setImmediate(() => { temperatureReportQueued = false; });
      }
      sendTemperature(client);
    });
    client.addEventListener("connection_lost", () => {
      if (active !== session) return;
      active = undefined;
      log("matter-ws-offline", {});
      for (const listener of connectionListeners) listener();
      scheduleReconnect();
    });
    try {
      await session.start();
      if (closed) throw new Error("Matter WebSocket adapter is closed");
      if (!client.connection.connected) throw new Error("Matter Server disconnected during setup");
      const identity = String(client.serverInfo.compressed_fabric_id);
      if (!/^\d+$/.test(identity) || (fabric && fabric !== identity)) {
        throw new Error("Matter fabric changed or is missing. Confirm paired nodes and restart IPE.");
      }
      const selected = resolveRoles(client.nodes, env);
      if (roles && Object.keys(roles).some(role => String(roles[role]) !== String(selected[role]))) {
        throw new Error("Paired node mapping changed. Confirm the new Node IDs and restart IPE.");
      }
      if (sync === "policy" && client.serverInfo.schema_version < 14) {
        throw new Error("IPE_SYNC_MODE=policy needs Matter Server schema 14 or newer");
      }
      roles = selected;
      doors = resolveDoors(client.nodes, selected);
      fabric = identity;
      active = session;
      log("matter-ws-online", { schema: client.serverInfo.schema_version });
      for (const listener of connectionListeners) listener();
      sendTemperature(client);
      if (sync === "policy") await openPolicySubscriptions(session);
      await replayDoor(client);
    } catch (error) {
      if (active === session) active = undefined;
      session.close();
      throw error;
    } finally {
      if (opening === session) opening = undefined;
    }
  }

  await connect();
  const controller = {
    doorNodeId: String(roles.door),
    get doorDevices() { return [...doors.values()].map(door => door.deviceId).sort(); },
    get connected() { return Boolean(active?.client.connection.connected); },
    onConnection(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    async subscribeDoor(listener) {
      doorListeners.add(listener);
      if (active) await replayDoor(active.client);
      return { close: () => doorListeners.delete(listener) };
    },
    async subscribeTemperature(onChange) {
      const previous = {};
      function listener(sample) {
        const changed = {};
        for (const [key, value] of Object.entries(sample)) {
          if (previous[key] !== value) changed[key] = value;
        }
        Object.assign(previous, changed);
        if (Object.keys(changed).length) onChange(changed);
      }
      temperatureListeners.add(listener);
      if (active) sendTemperature(active.client);
      return { close: () => temperatureListeners.delete(listener) };
    },
    syncInfo: () => ({ mode: sync, policy: structuredClone(plans), messages: counters.snapshot() }),
    async readDoor() {
      counters.read("door");
      const value = (await connectedClient().readAttribute(roles.door, doorPath, 2000))[doorPath];
      if (typeof value !== "boolean") throw new Error("Matter door read returned no Boolean State");
      return value;
    },
    async readTemperature() {
      counters.read("temperature");
      return reading(await connectedClient().readAttribute(roles.temperature, [temperaturePath, batteryPath], 2000));
    },
    async confirmPlugOff() {
      const deadline = performance.now() + 2100;
      try {
        const client = connectedClient();
        await client.deviceCommand(roles.plug, 1, 6, "Off", {}, { timeout: 2100, interactionTimeoutMs: 2100 });
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return { phase: "failed", reason: "matter-timeout" };
        const state = (await client.readAttribute(roles.plug, plugPath, remaining))[plugPath];
        if (performance.now() >= deadline) return { phase: "failed", reason: "matter-timeout" };
        return state === false ? { phase: "confirmed", reason: "readback-off" } : { phase: "failed", reason: "readback-not-off" };
      } catch (error) {
        const timedOut = error.name === "CommandTimeoutError" || performance.now() >= deadline;
        return { phase: "failed", reason: timedOut ? "matter-timeout" : "matter-communication" };
      }
    },
  };
  return {
    controller,
    async close() {
      closed = true;
      clearTimeout(retry);
      const session = active;
      active = undefined;
      opening?.close();
      session?.close();
      await connectTask;
    },
  };
}
