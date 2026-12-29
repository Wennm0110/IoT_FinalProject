import { setTimeout as delay } from "node:timers/promises";
import { ObserverGroup } from "@matter/main";
import { readDevice, setDoor, setPlug, setTemperature } from "./devices.js";
import { HttpProblem } from "./notifications.js";

export function visualDevices(matter) {
  const { door, plug, temperature } = matter.devices;
  const doorNodeId = matter.controller?.doorNodeId ?? String(matter.peers.door.peerAddress.nodeId);
  const observers = new ObserverGroup();
  const listeners = new Set();
  const active = new Map();
  const stop = new AbortController();
  const duration = 3000;

  function changed() {
    for (const listener of listeners) listener();
  }

  // Device events also cover changes made through the remote Matter command path.
  for (const event of [door.endpoint.events.booleanState.stateValue$Changed, plug.endpoint.events.onOff.onOff$Changed,
    temperature.endpoint.events.temperatureMeasurement.measuredValue$Changed, plug.node.lifecycle.online, plug.node.lifecycle.offline]) {
    observers.on(event, () => queueMicrotask(changed));
  }

  function snapshot() {
    return {
      door: { ...readDevice(door), nodeId: doorNodeId, busy: active.has("door") },
      plug: { ...readDevice(plug), online: plug.node.lifecycle.isOnline, busy: active.has("plug") },
      temperature: { ...readDevice(temperature), busy: active.has("temperature") },
    };
  }

  const operations = {
    "door-open": ["door", () => setDoor(door.endpoint, false)],
    "door-close": ["door", () => setDoor(door.endpoint, true)],
    "door-cycle": ["door", async () => {
      if (readDevice(door).state === "open") throw new HttpProblem(409, "請先關門，再示範短暫開門");
      await setDoor(door.endpoint, false);
      await delay(duration, undefined, { signal: stop.signal });
      await setDoor(door.endpoint, true);
    }],
    "plug-on": ["plug", () => {
      if (!plug.node.lifecycle.isOnline) throw new HttpProblem(409, "請先讓插座上線");
      return setPlug(plug.endpoint, true);
    }],
    "plug-offline": ["plug", () => plug.node.stop()],
    "plug-online": ["plug", () => plug.node.start()],
    temperature: ["temperature", async value => {
      try {
        await setTemperature(temperature.endpoint, value);
      } catch (error) {
        if (error instanceof RangeError) throw new HttpProblem(400, "請輸入 −40 到 85 °C 的溫度");
        throw error;
      }
    }],
  };

  return {
    snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async operate(input) {
      if (stop.signal.aborted) throw new HttpProblem(503, "展示正在結束");
      if (!input || typeof input.action !== "string" || !Object.hasOwn(operations, input.action)) {
        throw new HttpProblem(400, "找不到這項裝置操作");
      }
      const [kind, apply] = operations[input.action];
      if (active.has(kind)) throw new HttpProblem(409, "裝置正在執行上一項操作");
      const work = Promise.resolve().then(() => apply(input.value));
      active.set(kind, work);
      changed();
      try {
        await work;
      } finally {
        active.delete(kind);
        changed();
      }
    },
    async close() {
      stop.abort();
      observers.close();
      listeners.clear();
      await Promise.allSettled(active.values());
    },
  };
}
