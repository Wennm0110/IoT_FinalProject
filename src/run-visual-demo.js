import { Logger, LogLevel } from "@matter/main";
import { dashboardOptions, startDashboard } from "./dashboard.js";
import { embeddedMatterServer } from "./embedded-matter-server.js";
import { startIpe } from "./ipe.js";
import { connectMatter } from "./ipe-matter.js";
import { connectMatterWebSocket } from "./matter-websocket.js";
import { labConfig } from "./onem2m.js";
import { visualDevices } from "./visual-devices.js";

async function main() {
  if (process.env.IPE_ENV_FILE) process.loadEnvFile(process.env.IPE_ENV_FILE);
  const config = labConfig();
  Logger.level = LogLevel.WARN;
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  let matter, ipe, devices, dashboard;
  try {
    const url = process.env.MATTER_SERVER_URL;
    const log = (type, data) => console.log(JSON.stringify({ type, ...data }));
    if (url) {
      matter = await connectMatterWebSocket({ url, log, sync: config.syncMode, policy: config.syncPolicy });
    } else if (process.argv.includes("--ws")) {
      matter = await embeddedMatterServer({ syncMode: config.syncMode, syncPolicy: config.syncPolicy, log });
    } else {
      matter = await connectMatter({ simulated: true });
    }
    ipe = await startIpe(config, matter);
    if (matter.devices) devices = visualDevices(matter);
    dashboard = await startDashboard(config, { ...dashboardOptions(), devices, controller: matter.controller,
      doorDelivery: ipe.doorDelivery });
    if (matter.url) console.log(`Matter Server WebSocket ${matter.url}`);
    console.log(`可視化 Demo 已啟動 ${dashboard.address}`);
    if (!stop.signal.aborted) await new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    try {
      await devices?.close();
      await dashboard?.close();
    } finally {
      try {
        await ipe?.close();
      } finally {
        await matter?.close();
      }
    }
  }
}

main().catch(error => {
  console.error(`可視化 Demo 啟動失敗。\n${error.message}`);
  process.exitCode = 1;
});
