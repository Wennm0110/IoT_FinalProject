// UC1 measurement: missed door transitions and latency at 1, 2 and 5 s toggle intervals, per sync mode.
//
//   npm run measure:miss -- [--count 20] [--intervals 1,2,5] [--modes subscribe,policy,poll] [--csv out.csv]
// Needs a running ACME CSE. Each (mode, interval) run gets its own IPE AE, so the CSE counts are independent.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { LogLevel, Logger } from "@matter/main";
import { setDoor } from "./devices.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { startIpe } from "./ipe.js";
import { summarize, until, writeCsv } from "./measure-common.js";
import { labConfig, registerApp, appClient } from "./onem2m.js";

async function runInterval(matter, mode, intervalS, count, base) {
  const name = `miss-${mode}-${intervalS}s-${randomUUID().slice(0, 6)}`;
  const config = { ...base, name, origin: `C${name}`, syncMode: mode, notifyPort: 0, notifyUrl: undefined,
    outboxPath: ":memory:" };
  const door = matter.devices.door.endpoint;
  await setDoor(door, true);
  await delay(1500);
  const written = [];
  const ipe = await startIpe(config, matter, (type, record) => {
    if (type === "door-event") written.push(record);
    else if (type.endsWith("error")) console.error(type, record.error);
  });
  const app = appClient(config);
  // A new IPE replays the door's whole event journal, including earlier runs; only count this run's transitions.
  await delay(1000);
  const runStart = Date.now();
  const inRun = row => (row.matterEpochMs ?? Date.parse(row.ipeReceivedAt)) >= runStart;
  try {
    // count edges: open, close, open, ... ending closed when count is even.
    for (let index = 0; index < count; index++) {
      await setDoor(door, index % 2 === 1);
      if (index < count - 1) await delay(intervalS * 1000);
    }
    // Polling needs one more read to see the last state; subscriptions should be done within a second.
    await until(() => written.filter(inRun).length >= count, mode === "poll" ? 11000 : 3000, 50);
    if (mode === "poll") await delay(500);
    const container = await app.get(`${ipe.paths.events}?rcn=4`, "m2m:cnt");
    const stored = (container["m2m:cin"] ?? []).map(row => JSON.parse(row.con)).filter(inRun).length;
    const latency = summarize(written.filter(inRun).map(row => Date.parse(row.cseAckAt) - row.matterEpochMs));
    return {
      mode, intervalS, edges: count, stored,
      missing: Math.max(0, count - stored),
      missRatePct: Number((Math.max(0, count - stored) / count * 100).toFixed(1)),
      latencyMeanMs: latency.mean, latencyP95Ms: latency.p95, latencyMaxMs: latency.max,
    };
  } finally {
    await ipe.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    count: { type: "string", default: "20" },
    intervals: { type: "string", default: "1,2,5" },
    modes: { type: "string", default: "subscribe,policy,poll" },
    csv: { type: "string" },
  } });
  const count = Number(values.count);
  const intervals = values.intervals.split(",").map(Number);
  const modes = values.modes.split(",").map(mode => mode.trim());
  if (!Number.isInteger(count) || count < 2 || intervals.some(value => !(value > 0)) ||
      modes.some(mode => !["subscribe", "policy", "poll"].includes(mode))) {
    throw new Error("Use --count ≥2, --intervals of positive seconds, --modes from subscribe,policy,poll");
  }
  Logger.level = LogLevel.ERROR;
  const base = labConfig();
  await registerApp(appClient(base));
  const rows = [];
  for (const mode of modes) {
    const matter = await embeddedMatterServer({ syncMode: mode, syncPolicy: base.syncPolicy });
    try {
      for (const intervalS of intervals) {
        console.error(`${mode}: ${count} transitions every ${intervalS} s ...`);
        rows.push(await runInterval(matter, mode, intervalS, count, base));
      }
    } finally {
      await matter.close();
    }
  }
  console.table(rows);
  console.log(JSON.stringify(rows, null, 2));
  if (values.csv) {
    await writeCsv(values.csv, ["mode", "intervalS", "edges", "stored", "missing", "missRatePct", "latencyMeanMs",
      "latencyP95Ms", "latencyMaxMs"], rows);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
