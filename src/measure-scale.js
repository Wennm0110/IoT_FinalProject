// Scalability measurement: N devices (door-01, plug, thermometer, plus N-3 extra doors), every door toggling
// periodically, with the IPE as its own process pinned to one CPU core.
//
//   npm run measure:scale -- [--devices 10,30] [--duration 30] [--period 2] [--csv out.csv]
// Needs a running ACME CSE. Pinning uses ProcessorAffinity on Windows and taskset on Linux; the result says
// whether it was applied. Devices and the Matter Server run in this (parent) process, not on the IPE's core.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LogLevel, Logger } from "@matter/main";
import { setDoor } from "./devices.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { summarize, until, writeCsv } from "./measure-common.js";
import { carePaths, labConfig, registerApp, appClient } from "./onem2m.js";

function pinToOneCore(pid) {
  if (process.platform === "win32") {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).ProcessorAffinity = 1`]);
    return result.status === 0;
  }
  if (process.platform === "linux") {
    const result = spawnSync("taskset", ["-cp", "0", String(pid)]);
    return result.status === 0;
  }
  return false;
}

function startChild(env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./scale-ipe.js", import.meta.url))], {
    env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"],
  });
  const messages = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    messages.push(message);
    if (message.type === "error") console.error("ipe:", message.source, message.error);
    for (const waiter of [...waiters]) waiter();
  });
  return {
    child,
    messages,
    async next(type, timeoutMs) {
      const found = await until(() => messages.find(message => message.type === type), timeoutMs, 50);
      if (!found) throw new Error(`IPE child sent no ${type} within ${timeoutMs} ms`);
      return found;
    },
    send: line => child.stdin.write(`${line}\n`),
  };
}

async function runSize(devices, { durationS, periodS, base }) {
  const extraDoors = devices - 3;
  console.error(`${devices} devices: commissioning ${extraDoors + 1} doors, plug, thermometer ...`);
  const matter = await embeddedMatterServer({ extraDoors });
  const name = `scale-${devices}-${randomUUID().slice(0, 6)}`;
  const ipe = startChild({ MATTER_SERVER_URL: matter.url, IPE_AE: name, IPE_ORIGIN: `C${name}`, CSE_BASE: base.cseBase,
    CSE_APP_ORIGIN: base.appOrigin, IPE_NOTIFY_PORT: "0" });
  try {
    const ready = await ipe.next("ready", 60000);
    const pinned = pinToOneCore(ipe.child.pid);
    const doors = [{ id: "door-01", endpoint: matter.devices.door.endpoint },
      ...matter.extraDoors.map(door => ({ id: door.id, endpoint: door.endpoint }))];
    await delay(1500);
    const runStart = Date.now();
    ipe.send("start");

    // Each door toggles every periodS, offset so the load is spread evenly over the period.
    let edgesSent = 0;
    await Promise.all(doors.map(async (door, index) => {
      await delay(index * periodS * 1000 / doors.length);
      for (let state = false; Date.now() - runStart < durationS * 1000; state = !state) {
        await setDoor(door.endpoint, state);
        edgesSent++;
        await delay(periodS * 1000);
      }
    }));
    const inRun = message => message.type === "door-event" && message.matterEpochMs >= runStart;
    await until(() => ipe.messages.filter(inRun).length >= edgesSent, 15000, 100);
    ipe.send("stop");
    const stats = await ipe.next("stats", 15000);

    const app = appClient(base);
    const paths = carePaths(name);
    let stored = 0;
    for (const door of doors) {
      const path = door.id === "door-01" ? paths.events : `${paths.ae}/${door.id}/door-events`;
      const container = await app.get(`${path}?rcn=4`, "m2m:cnt");
      stored += (container["m2m:cin"] ?? []).filter(row => JSON.parse(row.con).matterEpochMs >= runStart).length;
    }
    const latency = summarize(ipe.messages.filter(inRun).map(message => Date.parse(message.cseAckAt) - message.matterEpochMs));
    const elapsedS = (Date.now() - runStart) / 1000;
    return {
      devices, doors: ready.doors, durationS, periodS, edgesSent, stored,
      missing: Math.max(0, edgesSent - stored),
      eventsPerSecond: Number((edgesSent / durationS).toFixed(1)),
      latencyMeanMs: latency.mean, latencyP95Ms: latency.p95, latencyMaxMs: latency.max,
      ipeCpuPercent: stats.cpuPercentOfOneCore, ipeRssMaxMb: stats.rssMaxMb,
      pinnedToOneCore: pinned, elapsedS: Number(elapsedS.toFixed(1)),
    };
  } finally {
    if (ipe.child.exitCode === null) {
      ipe.send("stop");
      await Promise.race([once(ipe.child, "exit"), delay(10000)]);
      if (ipe.child.exitCode === null) ipe.child.kill();
    }
    await matter.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    devices: { type: "string", default: "10,30" },
    duration: { type: "string", default: "30" },
    period: { type: "string", default: "2" },
    csv: { type: "string" },
  } });
  const sizes = values.devices.split(",").map(Number);
  const durationS = Number(values.duration);
  const periodS = Number(values.period);
  if (sizes.some(size => !Number.isInteger(size) || size < 3 || size > 200) || !(durationS >= 5) || !(periodS > 0)) {
    throw new Error("Use --devices of integers 3–200, --duration ≥5 (s), --period >0 (s)");
  }
  Logger.level = LogLevel.ERROR;
  const base = labConfig();
  await registerApp(appClient(base));
  const rows = [];
  for (const devices of sizes) rows.push(await runSize(devices, { durationS, periodS, base }));
  console.table(rows);
  console.log(JSON.stringify(rows, null, 2));
  if (values.csv) {
    await writeCsv(values.csv, ["devices", "doors", "durationS", "periodS", "edgesSent", "stored", "missing",
      "eventsPerSecond", "latencyMeanMs", "latencyP95Ms", "latencyMaxMs", "ipeCpuPercent", "ipeRssMaxMb",
      "pinnedToOneCore"], rows);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
