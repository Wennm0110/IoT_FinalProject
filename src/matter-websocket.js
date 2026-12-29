import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { MatterClient } from "@matter-server/ws-client";
import WebSocket from "ws";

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

function reading(attributes = {}) {
  const value = {};
  if (Number.isFinite(attributes[temperaturePath])) value.tmp = attributes[temperaturePath] / 100;
  if (Number.isFinite(attributes[batteryPath])) value.bpct = attributes[batteryPath] / 2;
  return value;
}

export async function connectMatterWebSocket({ url, env = process.env, log = () => {} }) {
  if (!/^wss?:\/\//.test(url)) throw new Error("MATTER_SERVER_URL must be a ws:// or wss:// address");
  const doorListeners = new Set();
  const temperatureListeners = new Set();
  const connectionListeners = new Set();
  let roles, fabric, active, opening, connectTask, retry;
  let closed = false;

  function connectedClient() {
    if (!active?.client.connection.connected) throw new Error("Matter Server WebSocket is offline");
    return active.client;
  }

  function doorEvent(raw) {
    if (!roles || String(raw.node_id) !== String(roles.door) || raw.endpoint_id !== 1 || raw.cluster_id !== 69 || raw.event_id !== 0) return;
    const closed = raw.data?.stateValue ?? raw.data?.state_value ?? raw.data?.[0];
    const eventNumber = String(raw.event_number);
    if (typeof closed !== "boolean" || !/^\d+$/.test(eventNumber)) return;
    const timestamp = Number(raw.timestamp);
    const matterNodeId = String(roles.door);
    const event = {
      resourceName: `ev-${fabric}-${matterNodeId}-${eventNumber}`,
      deviceId: "door-01", matterNodeId, eventNumber, closed,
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
    try {
      // Newer servers can read the device journal even when nobody was listening on WebSocket.
      const { events } = client.serverInfo.schema_version >= 14 ?
        await client.read({ node_id: roles.door, event_paths: [{ path: "1/69/0" }] }, 2500) :
        await client.sendCommand("diagnostics", 0, {}, 2000);
      if (active?.client === client && Array.isArray(events)) events.forEach(doorEvent);
    } catch (error) {
      log("matter-event-replay-error", { error: error.message });
    }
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
    client.addNodeEventListener(event => { if (active === session) doorEvent(event); });
    client.addEventListener("nodes_changed", change => {
      if (active === session && String(change.nodeId) === String(roles.temperature)) sendTemperature(client);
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
      roles = selected;
      fabric = identity;
      active = session;
      log("matter-ws-online", { schema: client.serverInfo.schema_version });
      for (const listener of connectionListeners) listener();
      sendTemperature(client);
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
    async readDoor() {
      const value = (await connectedClient().readAttribute(roles.door, doorPath, 2000))[doorPath];
      if (typeof value !== "boolean") throw new Error("Matter door read returned no Boolean State");
      return value;
    },
    async readTemperature() {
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
