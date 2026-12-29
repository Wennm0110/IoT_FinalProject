// UC3 measurement: how many Matter messages the battery thermometer exchanges with the IPE under each sync mode,
// and what that costs in freshness. Runs without a CSE: only the device ↔ IPE leg matters for battery use.
//
//   npm run measure:sync -- --duration 120 --change-every 2 [--modes poll,subscribe,policy] [--csv out.csv]
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { LogLevel, Logger } from "@matter/main";
import { setTemperature } from "./devices.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { pollTemperature } from "./polling.js";
import { syncPolicyConfig } from "./sync-policy.js";

const modes = ["poll", "subscribe", "policy"];

async function runMode(mode, { durationS, changeEveryS, policy }) {
  const matter = await embeddedMatterServer({ syncMode: mode, syncPolicy: policy });
  const { controller } = matter;
  const changes = [];
  const seen = [];
  let subscription;
  try {
    const onChange = changed => {
      if (typeof changed.tmp === "number") seen.push({ at: Date.now(), tmp: changed.tmp });
    };
    subscription = mode === "poll" ?
      await pollTemperature(controller, 10000, onChange, () => {}) :
      await controller.subscribeTemperature(onChange);
    const baseline = structuredClone(controller.syncInfo().messages.devices.temperature ?? { reads: 0, reports: 0 });
    const started = Date.now();
    // Every value is distinct (0.01 °C steps), so each observed value identifies the change it came from.
    for (let index = 1; Date.now() - started < durationS * 1000; index++) {
      const tmp = Number((20 + index * 0.01).toFixed(2));
      await setTemperature(matter.devices.temperature.endpoint, tmp);
      changes.push({ at: Date.now(), tmp });
      await delay(changeEveryS * 1000);
    }
    const elapsedS = (Date.now() - started) / 1000;
    const counted = controller.syncInfo().messages.devices.temperature ?? { reads: 0, reports: 0 };
    const messages = (counted.reads - baseline.reads) + (counted.reports - baseline.reports);

    // Freshness: a change counts as delivered when the IPE first sees its value or a later one.
    const lags = [];
    let cursor = 0;
    for (const change of changes) {
      while (cursor < seen.length && (seen[cursor].at < change.at || seen[cursor].tmp < change.tmp)) cursor++;
      if (cursor < seen.length) lags.push(seen[cursor].at - change.at);
    }
    lags.sort((a, b) => a - b);
    const distinct = new Set(seen.filter(row => row.at >= started).map(row => row.tmp)).size;
    return {
      mode,
      plan: mode === "policy" ? controller.syncInfo().policy.temperature : undefined,
      durationS: Number(elapsedS.toFixed(1)),
      deviceChanges: changes.length,
      matterMessages: messages,
      messagesPerMinute: Number((messages / elapsedS * 60).toFixed(2)),
      valuesSeenByIpe: distinct,
      delivered: lags.length,
      lagMeanMs: lags.length ? Math.round(lags.reduce((a, b) => a + b, 0) / lags.length) : null,
      lagMaxMs: lags.at(-1) ?? null,
    };
  } finally {
    await subscription?.close?.();
    await matter.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    duration: { type: "string", default: "120" },
    "change-every": { type: "string", default: "2" },
    modes: { type: "string", default: modes.join(",") },
    csv: { type: "string" },
  } });
  const durationS = Number(values.duration);
  const changeEveryS = Number(values["change-every"]);
  const selected = values.modes.split(",").map(mode => mode.trim());
  if (!Number.isFinite(durationS) || durationS < 5 || !Number.isFinite(changeEveryS) || changeEveryS <= 0 ||
      selected.some(mode => !modes.includes(mode))) {
    throw new Error("Use --duration ≥5 (s), --change-every >0 (s), --modes from poll,subscribe,policy");
  }
  Logger.level = LogLevel.ERROR;
  const policy = syncPolicyConfig();
  const results = [];
  for (const mode of selected) {
    console.error(`Measuring ${mode} for ${durationS} s ...`);
    results.push(await runMode(mode, { durationS, changeEveryS, policy }));
  }
  console.table(results.map(({ plan, ...row }) => row));
  console.log(JSON.stringify({ changeEveryS, batteryPolicy: policy.battery, results }, null, 2));
  if (values.csv) {
    const columns = ["mode", "durationS", "deviceChanges", "matterMessages", "messagesPerMinute", "valuesSeenByIpe",
      "delivered", "lagMeanMs", "lagMaxMs"];
    const lines = [columns.join(","), ...results.map(row => columns.map(column => row[column] ?? "").join(","))];
    await writeFile(values.csv, `${lines.join("\n")}\n`);
    console.error(`CSV written to ${values.csv}`);
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
