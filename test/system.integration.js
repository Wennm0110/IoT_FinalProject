import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LogLevel, Logger } from "@matter/main";
import { startDashboard } from "../src/dashboard.js";
import { readDevice, setDoor, setPlug, setTemperature } from "../src/devices.js";
import { embeddedMatterServer } from "../src/embedded-matter-server.js";
import { startIpe } from "../src/ipe.js";
import { labConfig, registerApp, submitOff, appClient } from "../src/onem2m.js";
import { visualDevices } from "../src/visual-devices.js";

Logger.level = LogLevel.ERROR;

async function until(read, timeout = 6500) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(35);
  } while (Date.now() < deadline);
  assert.fail(`Expected state not received within ${timeout} ms`);
}

function verificationConfig(syncMode) {
  const name = `system-${syncMode}-${randomUUID().slice(0, 8)}`;
  return { ...labConfig(), name, origin: `C${name}`, syncMode, notifyPort: 0, notifyUrl: undefined };
}

async function entries(cse, path) {
  const resource = await cse.get(`${path}?rcn=4`, "m2m:cnt");
  return (resource["m2m:cin"] ?? []).map(item => ({ name: item.rn, ...JSON.parse(item.con) }));
}

test("Official Matter Server crosses WebSocket, IPE and ACME before updating the care app", { timeout: 55000 }, async t => {
  const config = verificationConfig("subscribe");
  const cse = appClient(config);
  await registerApp(cse);
  const records = [];
  const log = (type, details) => records.push({ type, ...details });
  const matter = await embeddedMatterServer({ log });
  const devices = visualDevices(matter);
  let ipe, dashboard;
  t.after(async () => {
    await dashboard?.close();
    await devices.close();
    await ipe?.close();
    await matter.close();
  });
  ipe = await startIpe(config, matter, log);
  dashboard = await startDashboard(config, { port: 0, devices, controller: matter.controller, doorDelivery: ipe.doorDelivery });
  const state = () => fetch(`${dashboard.address}/api/dashboard`).then(response => response.json());
  const { door, plug, temperature } = matter.devices;
  assert.equal((await state()).matterWsConnected, true);

  async function requestOff(requestId) {
    const response = await fetch(`${dashboard.address}/api/commands`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "off", requestId }),
    });
    assert.equal(response.status, 202, await response.clone().text());
    return response.json();
  }
  async function waitForResult(requestId) {
    return until(async () => (await state()).commands.find(command => command.requestId === requestId &&
      ["confirmed", "failed"].includes(command.phase)));
  }

  await t.test("two rapid StateChange reports are written as two distinct CINs", async () => {
    await setDoor(door.endpoint, false);
    await delay(150);
    await setDoor(door.endpoint, true);
    const displayed = await until(async () => {
      const values = (await state()).doorEvents;
      return values.length === 2 && values;
    });
    assert.deepEqual(displayed.map(event => event.closed), [true, false]);
    const recorded = await entries(cse, ipe.paths.events);
    assert.equal(new Set(recorded.map(event => event.name)).size, 2);
    assert.ok(recorded.every(event => event.source === "subscribe" && event.matterEpochMs));
  });

  await t.test("Off requires readback, repeated request IDs invoke it a single time", async () => {
    await setPlug(plug.endpoint, true);
    assert.equal((await requestOff("ws-online")).created, true);
    const result = await waitForResult("ws-online");
    assert.equal(result.phase, "confirmed");
    assert.equal(result.reason, "readback-off");
    assert.equal(readDevice(plug).on, false);
    await setPlug(plug.endpoint, true);
    assert.equal((await requestOff("ws-online")).created, false);
    await delay(180);
    assert.equal(readDevice(plug).on, true);
    const outcomes = await entries(cse, ipe.paths.results);
    assert.deepEqual(outcomes.filter(entry => entry.requestId === "ws-online").map(entry => entry.phase), ["pending", "confirmed"]);
  });

  await t.test("offline plug fails and temperature independently reaches ACME", async () => {
    await plug.node.stop();
    await requestOff("ws-plug-offline");
    await setTemperature(temperature.endpoint, 28.4);
    assert.equal((await waitForResult("ws-plug-offline")).phase, "failed");
    const newTemperature = await until(async () => {
      const sample = (await state()).temperature;
      return sample?.celsius === 28.4 && sample;
    }, 12000);
    assert.equal(newTemperature.battery, 80);
  });

  await t.test("WebSocket reconnection replays missed door events without duplicating CINs", async () => {
    matter.dropConnections();
    await until(() => !matter.controller.connected);
    await setDoor(door.endpoint, false);
    await delay(150);
    await setDoor(door.endpoint, true);
    const recovered = await until(async () => {
      const current = await state();
      return current.matterWsConnected && current.doorEvents.length === 4 && current;
    });
    assert.deepEqual(recovered.doorEvents.map(event => event.closed), [true, false, true, false]);
    assert.equal((await entries(cse, ipe.paths.events)).length, 4);
    assert.ok(records.some(record => record.type === "matter-ws-offline"));
    assert.ok(records.filter(record => record.type === "matter-ws-online").length >= 2);
  });

  await t.test("a new request succeeds after the plug comes online", async () => {
    await plug.node.start();
    await setPlug(plug.endpoint, true);
    // The Matter Server also must rediscover and establish a new session with the plugged-in node.
    await delay(1100);
    await requestOff("ws-restored");
    assert.equal((await waitForResult("ws-restored")).phase, "confirmed");
  });

  await t.test("pausing the demo upload queues ten real events and resuming drains them once", async () => {
    async function setUploadPaused(paused) {
      const response = await fetch(`${dashboard.address}/api/demo/door-upload`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paused }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json()).paused, paused);
    }

    await until(async () => (await state()).doorDelivery.pending === 0);
    const before = await entries(cse, ipe.paths.events);
    await setUploadPaused(true);
    for (let index = 0; index < 10; index += 1) {
      await setDoor(door.endpoint, index % 2 === 1);
      await delay(150);
    }
    await until(async () => (await state()).doorDelivery.pending === 10);
    assert.equal((await entries(cse, ipe.paths.events)).length, before.length);
    const resumed = Date.now();
    await setUploadPaused(false);
    const snapshot = await until(async () => {
      const current = await state();
      return current.doorDelivery.pending === 0 && current.doorEvents.length === before.length + 10 && current;
    });
    assert.equal(snapshot.doorDelivery.recovered, 10);
    const after = await entries(cse, ipe.paths.events);
    assert.equal(new Set(after.map(event => event.name)).size, before.length + 10);
    assert.deepEqual(after.slice(before.length).map(event => event.closed),
      [false, true, false, true, false, true, false, true, false, true]);
    assert.ok(after.slice(before.length).every(event => event.matterEpochMs < resumed));
  });
});

test("per-device policy: urgent door events, coalesced battery reports, control still confirmed", { timeout: 45000 }, async t => {
  const config = { ...verificationConfig("policy"),
    syncPolicy: { mains: { minInterval: 0, maxInterval: 60 }, battery: { minInterval: 3, maxInterval: 20 } } };
  const cse = appClient(config);
  await registerApp(cse);
  const matter = await embeddedMatterServer({ syncMode: config.syncMode, syncPolicy: config.syncPolicy });
  let ipe;
  t.after(async () => {
    await ipe?.close();
    await matter.close();
  });
  ipe = await startIpe(config, matter, () => {});
  const { door, plug, temperature } = matter.devices;
  const { policy } = matter.controller.syncInfo();
  assert.deepEqual([policy.door.power, policy.door.minInterval], ["mains", 0]);
  assert.deepEqual([policy.temperature.power, policy.temperature.minInterval, policy.temperature.maxInterval],
    ["battery", 3, 20]);

  // Urgent events bypass min_interval: a 150 ms pulse still produces two CINs, well within a second.
  await setDoor(door.endpoint, false);
  await delay(150);
  await setDoor(door.endpoint, true);
  const doors = await until(async () => {
    const rows = await entries(cse, ipe.paths.events);
    return rows.length === 2 && rows;
  }, 2000);
  assert.ok(doors.every(event => event.source === "subscribe"));

  // Four changes inside the 3 s window arrive as one report carrying only the last value.
  const before = matter.controller.syncInfo().messages.devices.temperature.reports;
  const started = Date.now();
  for (const celsius of [21.5, 22.5, 23.5, 24.5]) {
    await setTemperature(temperature.endpoint, celsius);
    await delay(150);
  }
  await until(async () => (await cse.get(ipe.paths.temperature, "care:temp")).tmp === 24.5, 8000);
  assert.ok(Date.now() - started >= 2000, "battery report was not held back by min_interval");
  assert.equal(matter.controller.syncInfo().messages.devices.temperature.reports - before, 1);

  // With the server's auto subscription off, Off + readback still confirms.
  await setPlug(plug.endpoint, true);
  await submitOff(cse, ipe.paths, "policy-off");
  const result = await until(async () => {
    const found = await cse.find(`${ipe.paths.results}/result-policy-off`, "m2m:cin");
    return found && JSON.parse(found.con);
  });
  assert.equal(result.phase, "confirmed");
  assert.equal(readDevice(plug).on, false);

  // Subscriptions belong to the WebSocket connection, so a reconnect must reopen them.
  matter.dropConnections();
  await until(() => !matter.controller.connected);
  await until(() => matter.controller.connected);
  await setDoor(door.endpoint, false);
  await until(async () => (await entries(cse, ipe.paths.events)).length === 3, 4000);
  await setTemperature(temperature.endpoint, 19.5);
  await until(async () => (await cse.get(ipe.paths.temperature, "care:temp")).tmp === 19.5, 8000);
});

test("extra doors each get their own ACP-protected container", { timeout: 45000 }, async t => {
  const config = verificationConfig("subscribe");
  const cse = appClient(config);
  await registerApp(cse);
  const matter = await embeddedMatterServer({ extraDoors: 2 });
  let ipe;
  t.after(async () => {
    await ipe?.close();
    await matter.close();
  });
  assert.deepEqual(matter.controller.doorDevices, ["door-01", "door-02", "door-03"]);
  ipe = await startIpe(config, matter, () => {});
  for (const extra of matter.extraDoors) await setDoor(extra.endpoint, false);
  for (const id of ["door-02", "door-03"]) {
    const rows = await until(async () => {
      const found = await entries(cse, `${ipe.paths.ae}/${id}/door-events`);
      return found.length === 1 && found;
    });
    assert.equal(rows[0].deviceId, id);
    await assert.rejects(() => cse.writeEntry(`${ipe.paths.ae}/${id}/door-events`, "forged", {}), error => error.forbidden);
  }
  assert.deepEqual(await entries(cse, ipe.paths.events), []);
});

test("10-second Matter Reads miss a closed-to-closed pulse and capture a held open door", { timeout: 45000 }, async t => {
  const config = verificationConfig("poll");
  const cse = appClient(config);
  await registerApp(cse);
  const matter = await embeddedMatterServer({ syncMode: config.syncMode });
  let ipe;
  t.after(async () => {
    await ipe?.close();
    await matter.close();
  });
  const { door } = matter.devices;
  assert.equal(await matter.controller.readDoor(), true);
  ipe = await startIpe(config, matter, () => {});
  await setDoor(door.endpoint, false);
  await delay(150);
  await setDoor(door.endpoint, true);
  await delay(10300);
  assert.deepEqual(await entries(cse, ipe.paths.events), []);
  await setDoor(door.endpoint, false);
  const result = await until(async () => (await entries(cse, ipe.paths.events))[0], 11500);
  assert.equal(result.closed, false);
  assert.equal(result.source, "poll");
  assert.equal(result.matterEpochMs, undefined);
});
