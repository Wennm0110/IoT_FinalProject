// Child process for measure-scale.js: an IPE alone, connected to an external Matter Server, so that its CPU use can be
// pinned and measured on its own. Talks to the parent over stdio with one JSON object per line.
//   stdout: {"type":"ready"} | {"type":"door-event",...} | {"type":"stats",...} | {"type":"error",...}
//   stdin:  "start" (begin CPU accounting) | "stop" (report stats, shut down)
import { createInterface } from "node:readline";
import { connectMatterWebSocket } from "./matter-websocket.js";
import { startIpe } from "./ipe.js";
import { labConfig } from "./onem2m.js";

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);

async function main() {
  const config = { ...labConfig(), notifyPort: 0, notifyUrl: undefined, outboxPath: ":memory:" };
  const matter = await connectMatterWebSocket({ url: process.env.MATTER_SERVER_URL, sync: "subscribe",
    log: (type, data) => { if (type.endsWith("error")) send({ type: "error", source: type, ...data }); } });
  const ipe = await startIpe(config, matter, (type, record) => {
    if (type === "door-event") {
      send({ type, deviceId: record.deviceId, matterEpochMs: record.matterEpochMs, cseAckAt: record.cseAckAt });
    } else if (type.endsWith("error")) {
      send({ type: "error", source: type, error: record.error });
    }
  });
  send({ type: "ready", doors: matter.controller.doorDevices.length });

  let cpuStart, wallStart, rssMax = 0, sampler;
  for await (const line of createInterface({ input: process.stdin })) {
    if (line === "start") {
      cpuStart = process.cpuUsage();
      wallStart = process.hrtime.bigint();
      rssMax = process.memoryUsage().rss;
      sampler = setInterval(() => { rssMax = Math.max(rssMax, process.memoryUsage().rss); }, 250);
    } else if (line === "stop") {
      clearInterval(sampler);
      const cpu = process.cpuUsage(cpuStart);
      const wallUs = Number(process.hrtime.bigint() - wallStart) / 1000;
      send({ type: "stats", cpuPercentOfOneCore: Number(((cpu.user + cpu.system) / wallUs * 100).toFixed(1)),
        rssMaxMb: Number((rssMax / 1048576).toFixed(1)) });
      break;
    }
  }
  await ipe.close();
  await matter.close();
}

main().then(() => process.exit(0), error => {
  send({ type: "error", source: "scale-ipe", error: error.message });
  process.exit(1);
});
