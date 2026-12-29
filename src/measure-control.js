// UC2 measurement: time from the app creating an Off request in the CSE until the CSE holds the final result,
// with the plug online (expect confirmed) and offline (expect failed within 3 s).
//
//   npm run measure:control -- [--count 20] [--mode subscribe] [--csv out.csv]
// Needs a running ACME CSE. The app polls the result every 20 ms, so times include up to ~20 ms of polling slack.
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { LogLevel, Logger } from "@matter/main";
import { readDevice, setPlug } from "./devices.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { startIpe } from "./ipe.js";
import { summarize, until, writeCsv } from "./measure-common.js";
import { labConfig, registerApp, submitOff, appClient } from "./onem2m.js";

async function runScenario(scenario, count, { app, ipe, plug, ipeLog }) {
  const samples = [];
  for (let index = 1; index <= count; index++) {
    const requestId = `${scenario}-${index}-${randomUUID().slice(0, 6)}`;
    if (scenario === "online") {
      await setPlug(plug.endpoint, true);
      await delay(200);
    }
    const started = performance.now();
    await submitOff(app, ipe.paths, requestId);
    const result = await until(async () => {
      const found = await app.find(`${ipe.paths.results}/result-${requestId}`, "m2m:cin");
      return found && JSON.parse(found.con);
    }, 10000, 20);
    const endToEndMs = Math.round(performance.now() - started);
    const pending = ipeLog.find(row => row.requestId === requestId && row.phase === "pending");
    samples.push({
      requestId,
      phase: result?.phase ?? "no-result",
      reason: result?.reason,
      endToEndMs,
      ipeMs: pending && result ? Date.parse(result.updatedAt) - Date.parse(pending.updatedAt) : null,
      plugOffAfter: scenario === "online" ? readDevice(plug).on === false : null,
    });
    await delay(150);
  }
  const endToEnd = summarize(samples.map(row => row.endToEndMs));
  const ipeSide = summarize(samples.map(row => row.ipeMs));
  return {
    summary: {
      scenario, requests: count,
      confirmed: samples.filter(row => row.phase === "confirmed").length,
      failed: samples.filter(row => row.phase === "failed").length,
      noResult: samples.filter(row => row.phase === "no-result").length,
      plugReallyOff: scenario === "online" ? samples.filter(row => row.plugOffAfter).length : null,
      within3s: samples.filter(row => row.endToEndMs <= 3000).length,
      endToEndMeanMs: endToEnd.mean, endToEndP95Ms: endToEnd.p95, endToEndMaxMs: endToEnd.max,
      ipeMeanMs: ipeSide.mean, ipeMaxMs: ipeSide.max,
    },
    samples,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    count: { type: "string", default: "20" },
    mode: { type: "string", default: "subscribe" },
    csv: { type: "string" },
  } });
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1 || !["subscribe", "policy", "poll"].includes(values.mode)) {
    throw new Error("Use --count ≥1 and --mode subscribe|policy|poll");
  }
  Logger.level = LogLevel.ERROR;
  const name = `control-${randomUUID().slice(0, 8)}`;
  const config = { ...labConfig(), name, origin: `C${name}`, syncMode: values.mode, notifyPort: 0, notifyUrl: undefined,
    outboxPath: ":memory:" };
  const app = appClient(config);
  await registerApp(app);
  const matter = await embeddedMatterServer({ syncMode: config.syncMode, syncPolicy: config.syncPolicy });
  const ipeLog = [];
  let ipe;
  try {
    ipe = await startIpe(config, matter, (type, record) => {
      if (type === "plug-command") ipeLog.push(record);
      else if (type.endsWith("error")) console.error(type, record.error);
    });
    const { plug } = matter.devices;
    const context = { app, ipe, plug, ipeLog };
    console.error(`online: ${count} requests ...`);
    const online = await runScenario("online", count, context);
    await plug.node.stop();
    await delay(500);
    console.error(`offline: ${count} requests ...`);
    const offline = await runScenario("offline", count, context);
    await plug.node.start();
    const rows = [online.summary, offline.summary];
    console.table(rows);
    console.log(JSON.stringify({ mode: values.mode, results: rows, samples: [...online.samples, ...offline.samples] }, null, 2));
    if (values.csv) {
      await writeCsv(values.csv, ["scenario", "requests", "confirmed", "failed", "noResult", "plugReallyOff", "within3s",
        "endToEndMeanMs", "endToEndP95Ms", "endToEndMaxMs", "ipeMeanMs", "ipeMaxMs"], rows);
    }
  } finally {
    await ipe?.close();
    await matter.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
