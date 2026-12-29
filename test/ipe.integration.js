import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Logger, LogLevel } from "@matter/main";
import { readDevice, setDoor, setPlug, setTemperature } from "../src/devices.js";
import { connectMatter } from "../src/ipe-matter.js";
import { startIpe } from "../src/ipe.js";
import { OneM2M, labConfig, submitOff } from "../src/onem2m.js";

Logger.level = LogLevel.ERROR;

async function until(read, milliseconds = 5000) {
  const deadline = Date.now() + milliseconds;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`Condition was not reached within ${milliseconds} ms`);
}

test("Matter devices complete round trips through a running ACME CSE", { timeout: 45000 }, async t => {
  const name = `care-test-${randomUUID().slice(0, 8)}`;
  const config = { ...labConfig(), name, origin: `C${name}`, notifyPort: 0, notifyUrl: undefined };
  const app = new OneM2M(config.cseBase, config.appOrigin);
  await app.get("", "m2m:cb");
  const matter = await connectMatter({ simulated: true });
  let ipe;
  const logs = [];
  const capture = (type, detail) => {
    logs.push({ type, ...detail });
    if (type.endsWith("error")) t.diagnostic(JSON.stringify({ type, ...detail }));
  };
  t.after(async () => {
    try {
      await ipe?.close();
    } finally {
      await matter.close();
    }
  });
  ipe = await startIpe(config, matter, capture);
  const { paths } = ipe;
  const { door, plug, temperature } = matter.devices;

  async function entries(path) {
    const tree = await app.get(`${path}?rcn=4`, "m2m:cnt");
    return (tree["m2m:cin"] ?? []).map(resource => JSON.parse(resource.con));
  }

  async function resultFor(requestId) {
    return until(async () => {
      const result = await app.find(`${paths.results}/result-${requestId}`, "m2m:cin");
      return result && JSON.parse(result.con);
    });
  }

  await t.test("ACME stores both door events as separate content instances", async check => {
    await setDoor(door.endpoint, false);
    await delay(150);
    await setDoor(door.endpoint, true);
    const events = await until(async () => {
      const rows = await entries(paths.events);
      return rows.length === 2 && rows;
    });
    events.sort((a, b) => Number(BigInt(a.eventNumber) - BigInt(b.eventNumber)));
    assert.deepEqual(events.map(event => event.closed), [false, true]);
    assert.notEqual(events[0].eventNumber, events[1].eventNumber);
    check.diagnostic(`CSE event numbers: ${events.map(event => event.eventNumber).join(", ")}`);
  });

  await t.test("CSE requests drive Off and confirm from Matter readback", async () => {
    await setPlug(plug.endpoint, true);
    await submitOff(app, paths, "online-1");
    const result = await resultFor("online-1");
    assert.equal(result.phase, "confirmed");
    assert.equal(result.reason, "readback-off");
    assert.equal(readDevice(plug).on, false);
    const pending = await app.get(`${paths.results}/pending-online-1`, "m2m:cin");
    assert.equal(JSON.parse(pending.con).phase, "pending");
    await until(async () => (await app.get(paths.status, "care:cmdSt")).phase === "confirmed");
  });

  await t.test("Delivered request IDs are not executed twice", async () => {
    await setPlug(plug.endpoint, true);
    await app.writeEntry(paths.requests, "same-request-id", { requestId: "online-1", action: "off" });
    await submitOff(app, paths, "online-2");
    const result = await resultFor("online-2");
    assert.equal(result.phase, "confirmed");
    const repeated = logs.filter(row => row.type === "plug-command" && row.requestId === "online-1");
    assert.deepEqual(repeated.map(row => row.phase), ["pending", "confirmed"]);
  });

  await t.test("Offline plug reports failed and temperature continues updating", async () => {
    await plug.node.stop();
    await setTemperature(temperature.endpoint, 26.5);
    await submitOff(app, paths, "offline-1");
    const result = await resultFor("offline-1");
    assert.equal(result.phase, "failed");
    const reading = await until(async () => {
      const resource = await app.get(paths.temperature, "care:temp");
      return resource.tmp === 26.5 && resource;
    }, 14000);
    assert.equal(reading.bpct, 80);
    const final = await app.get(paths.status, "care:cmdSt");
    assert.equal(final.rid, "offline-1");
    assert.equal(final.phase, "failed");
  });

  await t.test("IPE restart reconciles stored results and resumes receiving command notifications", async () => {
    await ipe.close();
    ipe = undefined;
    await app.update(paths.status, "care:cmdSt", { rid: "offline-1", phase: "pending", reason: "awaiting-matter" });
    ipe = await startIpe(config, matter, capture);
    await until(async () => (await app.get(paths.status, "care:cmdSt")).phase === "failed");
    assert.equal((await entries(paths.events)).length, 2);
    await plug.node.start();
    await setPlug(plug.endpoint, true);
    await submitOff(app, paths, "after-restart");
    assert.equal((await resultFor("after-restart")).phase, "confirmed");
  });
});
