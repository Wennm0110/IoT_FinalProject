import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Logger, LogLevel } from "@matter/main";
import { readDevice, setDoor, setPlug, setTemperature } from "../src/devices.js";
import { connectMatter } from "../src/ipe-matter.js";
import { startIpe } from "../src/ipe.js";
import { WRITER } from "../src/acp.js";
import { OneM2M, OneM2MError, labConfig, registerApp, submitOff, appClient, ipeClient } from "../src/onem2m.js";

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

test("Matter devices complete round trips through a running ACME CSE", { timeout: 90000 }, async t => {
  const name = `care-test-${randomUUID().slice(0, 8)}`;
  const auditPath = `.ipe-data/test-audit-${name}.jsonl`;
  const config = { ...labConfig(), name, origin: `C${name}`, notifyPort: 0, notifyUrl: undefined, auditPath };
  const audited = async () => (await readFile(auditPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const app = appClient(config);
  await registerApp(app);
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
      await rm(auditPath, { force: true });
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

  await t.test("ACP lets the app read and request, and refuses every other write", async () => {
    const refused = async (attempt, label) => {
      await assert.rejects(attempt, error => error instanceof OneM2MError && error.forbidden, label);
    };
    await app.get(paths.status, "care:cmdSt");
    await app.get(paths.temperature, "care:temp");
    await app.get(`${paths.events}?rcn=4`, "m2m:cnt");
    await refused(() => app.update(paths.status, "care:cmdSt", { phase: "confirmed", rid: "forged" }), "update commandStatus");
    await refused(() => app.update(paths.temperature, "care:temp", { tmp: 99 }), "update temperature");
    await refused(() => app.writeEntry(paths.events, "forged-door", { closed: false }), "create door event");
    await refused(() => app.writeEntry(paths.results, "result-forged", { phase: "confirmed" }), "create result");
    await refused(() => app.request("DELETE", paths.events), "delete door-events");
    await refused(() => app.ensure(paths.requests, 3, "m2m:cnt", { rn: "nested" }), "create container in requests");
    await refused(() => app.update(`${paths.ae}/acp-care-read`, "m2m:acp",
      { pv: { acr: [{ acor: [config.appOrigin], acop: 63 }] } }), "rewrite ACP");
    // Valid credentials, but an originator no ACP names.
    const stranger = new OneM2M(config.cseBase, "Cstranger-app", config.appAuth);
    await refused(() => stranger.get(paths.status, "care:cmdSt"), "unknown originator reads");
    await refused(() => submitOff(stranger, paths, "stranger-1"), "unknown originator requests");
    if (config.appAuth) {
      const anonymous = new OneM2M(config.cseBase, config.appOrigin);
      await assert.rejects(() => anonymous.get(paths.status, "care:cmdSt"), error => error.unauthorized, "no credentials");
    }
    // The IPE writes but may not delete; only the IPE and the administrator may change a policy.
    const asIpe = ipeClient(config);
    await refused(() => asIpe.request("DELETE", paths.events), "IPE deletes door-events");
    const policy = await asIpe.get(`${paths.ae}/acp-care-read`, "m2m:acp");
    assert.ok(policy.pv.acr.every(rule => (rule.acop & 8) === 0), "no rule grants DELETE");
    assert.deepEqual(policy.pvs.acr, [{ acor: [config.origin], acop: WRITER }, { acor: [config.adminOrigin], acop: 63 }]);
    assert.equal((await app.get(paths.status, "care:cmdSt")).phase, "idle");
  });

  await t.test("Containers are bounded and the IPE subscription is capped", async () => {
    for (const path of [paths.events, paths.requests, paths.results]) {
      const container = await app.get(path, "m2m:cnt");
      assert.ok(container.mni > 0 && container.mbs > 0 && container.mia > 0, `${path} has mni/mbs/mia`);
      assert.ok(container.acpi?.length === 1, `${path} has an explicit acpi`);
    }
    const subscription = await ipeClient(config).get(`${paths.requests}/ipe-requests`, "m2m:sub");
    assert.deepEqual(subscription.enc.net, [3]);
    assert.equal(subscription.exc, config.subscriptionExc);
    assert.deepEqual(subscription.nu, [ipe.notificationUrl]);
  });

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
    // The CSE records who wrote each entry, and the IPE audit log ties the result to the requester.
    assert.equal((await app.get(`${paths.requests}/off-online-1`, "m2m:cin")).cr, config.appOrigin);
    assert.equal((await app.get(`${paths.results}/result-online-1`, "m2m:cin")).cr, config.origin);
    const trail = await until(async () => {
      const rows = (await audited()).filter(row => row.requestId === "online-1");
      return rows.length === 2 && rows;
    });
    assert.deepEqual(trail.map(row => [row.action, row.actor]),
      [["plug-off-requested", config.appOrigin], ["plug-off-result", config.origin]]);
    assert.equal(trail[1].phase, "confirmed");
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
    // Only the IPE may write command-status, so the interrupted state is staged with its originator.
    const asIpe = ipeClient(config);
    await asIpe.update(paths.status, "care:cmdSt", { rid: "offline-1", phase: "pending", reason: "awaiting-matter" });
    ipe = await startIpe(config, matter, capture);
    await until(async () => (await app.get(paths.status, "care:cmdSt")).phase === "failed");
    assert.equal((await entries(paths.events)).length, 2);
    await plug.node.start();
    await setPlug(plug.endpoint, true);
    await submitOff(app, paths, "after-restart");
    assert.equal((await resultFor("after-restart")).phase, "confirmed");
  });

  await t.test("An expired subscription (exc used up) is renewed and no request is lost", async () => {
    await ipe.close();
    ipe = await startIpe({ ...config, subscriptionExc: 2 }, matter, capture);
    for (const id of ["exc-1", "exc-2", "exc-3", "exc-4"]) {
      await setPlug(plug.endpoint, true);
      await submitOff(app, paths, id);
      assert.equal((await resultFor(id)).phase, "confirmed", id);
    }
    assert.ok(logs.some(row => row.type === "subscription-expired"), "the CSE sent a deletion notification");
    const renewals = (await audited()).filter(row => row.action === "subscription-created");
    assert.ok(renewals.length >= 1, "the IPE subscribed again");
  });
});
