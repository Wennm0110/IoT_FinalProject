import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { LogLevel, Logger } from "@matter/main";
import { setDoor } from "./devices.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { startIpe } from "./ipe.js";
import { labConfig, OneM2M } from "./onem2m.js";

async function main() {
  const { values } = parseArgs({ options: { count: { type: "string", default: "100" },
    "interval-ms": { type: "string", default: "200" } } });
  const count = Number(values.count);
  const intervalMs = Number(values["interval-ms"]);
  if (!Number.isInteger(count) || count < 1 || count > 1000 ||
      !Number.isInteger(intervalMs) || intervalMs < 10 || intervalMs > 10000) {
    throw new Error("Use --count 1–1000 and --interval-ms 10–10000");
  }
  Logger.level = LogLevel.ERROR;
  const name = `measure-door-${randomUUID().slice(0, 8)}`;
  const config = { ...labConfig(), name, origin: `C${name}`, syncMode: "subscribe", notifyPort: 0, notifyUrl: undefined };
  const cse = new OneM2M(config.cseBase, config.appOrigin);
  await cse.get("", "m2m:cb");
  const actual = [];
  const matter = await embeddedMatterServer();
  let ipe;
  try {
    ipe = await startIpe(config, matter, (type, record) => {
      if (type === "door-event") actual.push(record);
      else if (type.endsWith("error")) console.error(type, record.error);
    });
    for (let index = 0; index < count; index++) {
      await setDoor(matter.devices.door.endpoint, index % 2 === 1);
      if (index < count - 1) await delay(intervalMs);
    }
    const deadline = Date.now() + 6500;
    while (actual.length < count && Date.now() < deadline) await delay(40);
    const container = await cse.get(`${ipe.paths.events}?rcn=4`, "m2m:cnt");
    const stored = (container["m2m:cin"] ?? []).map(row => JSON.parse(row.con));
    const ordered = stored.length === count && stored.every((event, index) => event.closed === (index % 2 === 1) &&
      (index === 0 || BigInt(event.eventNumber) > BigInt(stored[index - 1].eventNumber)));
    const times = actual.filter(row => Number.isSafeInteger(row.matterEpochMs) && row.matterEpochMs > 0)
      .map(row => Date.parse(row.cseAckAt) - row.matterEpochMs).filter(ms => Number.isFinite(ms) && ms >= 0).sort((a, b) => a - b);
    const deviceToCseAckMs = times.length ? {
      samples: times.length,
      mean: Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(2)),
      p95: times[Math.ceil(.95 * times.length) - 1],
      max: times.at(-1),
    } : { samples: 0 };
    console.log(JSON.stringify({ run: name, edgesSent: count, intervalMs, stored: stored.length,
      missing: Math.max(0, count - stored.length), ordered, deviceToCseAckMs }, null, 2));
    if (!ordered || times.length !== count || deviceToCseAckMs.max >= 1000) process.exitCode = 1;
  } finally {
    try {
      await ipe?.close();
    } finally {
      await matter.close();
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
