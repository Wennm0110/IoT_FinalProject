import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Logger, LogLevel } from "@matter/main";
import { startDashboard } from "../src/dashboard.js";
import { readDevice, setDoor, setPlug, setTemperature } from "../src/devices.js";
import { connectMatter } from "../src/ipe-matter.js";
import { startIpe } from "../src/ipe.js";
import { OneM2M, labConfig } from "../src/onem2m.js";
import { visualDevices } from "../src/visual-devices.js";

Logger.level = LogLevel.ERROR;

async function until(read, milliseconds = 5500) {
  const limit = Date.now() + milliseconds;
  do {
    const value = await read();
    if (value) return value;
    await delay(30);
  } while (Date.now() < limit);
  assert.fail(`Dashboard did not publish the expected state within ${milliseconds} ms`);
}

async function streamDashboard(address) {
  const stop = new AbortController();
  const response = await fetch(`${address}/api/stream`, { signal: stop.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const snapshots = [];
  let error;
  const receive = (async () => {
    let pending = "";
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        const messages = pending.split("\n\n");
        pending = messages.pop();
        for (const message of messages) {
          const body = message.split("\n").find(line => line.startsWith("data: "));
          if (body) snapshots.push(JSON.parse(body.slice(6)));
        }
      }
    } catch (failure) {
      if (!stop.signal.aborted) error = failure;
    }
  })();
  return {
    snapshots,
    latest() {
      if (error) throw error;
      return snapshots.at(-1);
    },
    async close() {
      stop.abort();
      await receive;
    },
  };
}

async function postOff(address, requestId) {
  const response = await fetch(`${address}/api/commands`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId, action: "off" }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return response.json();
}

test("Dashboard streams real oneM2M notifications and sends Matter Off via ACME", { timeout: 50000 }, async t => {
  const name = `care-ui-test-${randomUUID().slice(0, 8)}`;
  const config = { ...labConfig(), name, origin: `C${name}`, notifyPort: 0, notifyUrl: undefined };
  const cse = new OneM2M(config.cseBase, config.appOrigin);
  await cse.get("", "m2m:cb");
  const matter = await connectMatter({ simulated: true });
  let ipe, dashboard, live, devices;
  t.after(async () => {
    try {
      await live?.close();
      await dashboard?.close();
      await devices?.close();
    } finally {
      try {
        await ipe?.close();
      } finally {
        await matter.close();
      }
    }
  });
  ipe = await startIpe(config, matter, (type, detail) => {
    if (type.endsWith("error")) t.diagnostic(JSON.stringify({ type, ...detail }));
  });
  dashboard = await startDashboard(config, { port: 0, log: message => t.diagnostic(message) });
  const html = await fetch(dashboard.address).then(response => response.text());
  assert.match(html, /住家即時狀態/);
  live = await streamDashboard(dashboard.address);
  await until(() => live.latest()?.ready);

  const { door, plug, temperature } = matter.devices;

  await t.test("A short door opening leaves two rows in the live stream", async () => {
    await setDoor(door.endpoint, false);
    await delay(150);
    await setDoor(door.endpoint, true);
    const events = await until(() => {
      const values = live.latest()?.doorEvents;
      return values?.length === 2 && values;
    });
    assert.deepEqual(events.map(event => event.closed), [true, false]);
    assert.notEqual(events[0].eventNumber, events[1].eventNumber);
  });

  await t.test("A dashboard request shows confirmation only after Matter readback", async () => {
    await setPlug(plug.endpoint, true);
    assert.equal((await postOff(dashboard.address, "browser-online")).accepted, true);
    const status = await until(() => live.latest()?.commands.find(command => command.requestId === "browser-online" &&
      command.phase === "confirmed"));
    assert.equal(status.reason, "readback-off");
    assert.equal(readDevice(plug).on, false);
    assert.equal((await postOff(dashboard.address, "browser-online")).created, false);
    assert.equal(live.latest().commands[0].phase, "confirmed");
  });

  await t.test("Offline request goes through waiting and failed while temperature still updates", async () => {
    await plug.node.stop();
    await postOff(dashboard.address, "browser-offline");
    const pending = await until(() => live.snapshots.some(snapshot => snapshot.commands.some(command =>
      command.requestId === "browser-offline" && command.phase === "pending")));
    assert.equal(pending, true);
    await setTemperature(temperature.endpoint, 26.5);
    await until(() => live.latest()?.commands.find(command => command.requestId === "browser-offline" && command.phase === "failed"));
    await until(() => live.latest()?.temperature?.celsius === 26.5, 12500);
    assert.equal(live.latest().temperature.battery, 80);
  });

  await t.test("Reopening the dashboard restores CSE history and receives new live events", async () => {
    await live.close();
    await dashboard.close();
    dashboard = undefined;
    live = undefined;
    await setDoor(door.endpoint, false);
    await until(async () => ((await cse.get(`${ipe.paths.events}?rcn=4`, "m2m:cnt"))["m2m:cin"] ?? []).length >= 3);
    dashboard = await startDashboard(config, { port: 0, log: message => t.diagnostic(message) });
    live = await streamDashboard(dashboard.address);
    const restored = await until(() => live.latest());
    assert.equal(restored.doorEvents.length, 3);
    assert.equal(restored.commands.find(command => command.requestId === "browser-offline").phase, "failed");
    await setDoor(door.endpoint, true);
    await until(() => live.latest()?.doorEvents.length === 4);
  });

  await t.test("Browser controls change the virtual devices and show their real Matter results", async () => {
    await live.close();
    await dashboard.close();
    dashboard = undefined;
    live = undefined;
    devices = visualDevices(matter);
    dashboard = await startDashboard(config, { port: 0, devices, log: message => t.diagnostic(message) });
    live = await streamDashboard(dashboard.address);
    const snapshot = await until(() => live.latest());
    assert.equal(snapshot.demo.door.state, "closed");

    async function operate(action, value) {
      const response = await fetch(`${dashboard.address}/api/demo`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, value }) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    }

    const pulse = operate("door-cycle");
    await until(() => live.latest()?.demo.door.state === "open");
    assert.equal((await pulse).door.state, "closed");
    const events = await until(() => {
      const events = live.latest()?.doorEvents;
      return events?.length === 6 && events;
    });
    assert.deepEqual(events.slice(0, 2).map(event => event.closed), [true, false]);
    assert.equal(events[0].nodeId, snapshot.demo.door.nodeId);
    assert.ok(events[0].ipeAt && events[0].storedAt);

    assert.equal((await operate("plug-online")).plug.online, true);
    assert.equal((await operate("plug-on")).plug.on, true);
    await postOff(dashboard.address, "visual-off");
    await until(() => live.latest()?.commands.some(command => command.requestId === "visual-off" && command.phase === "confirmed"));
    assert.equal(live.latest().demo.plug.on, false);
  });
});
