import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Environment, Logger, LogLevel } from "@matter/main";
import { readDevice, setDoor, setPlug, setTemperature } from "./devices.js";
import { connectMatter } from "./ipe-matter.js";
import { startIpe } from "./ipe.js";
import { labConfig, registerApp, submitOff, appClient } from "./onem2m.js";

async function runDemo(input, config, matter, ipe, signal) {
  const app = appClient(config);
  await registerApp(app);
  const { door, plug, temperature } = matter.devices;
  console.log("Demo: door open | door close | door cycle [ms] | plug on | plug offline | plug online | temp <°C> | off [id] | status | exit");
  for await (const line of input) {
    if (signal.aborted) break;
    const [command, action, value, ...extra] = line.trim().split(/\s+/);
    if (!command) continue;
    if (command === "exit") break;
    try {
      if (extra.length) throw new Error("Too many arguments");
      if (command === "door" && action === "cycle") {
        const ms = Number(value ?? 150);
        if (!Number.isInteger(ms) || ms < 1 || ms > 60000) throw new Error("Use an interval of 1–60000 ms");
        await setDoor(door.endpoint, false);
        await delay(ms, undefined, { signal });
        await setDoor(door.endpoint, true);
      } else if (command === "door" && value === undefined && ["open", "close"].includes(action)) {
        await setDoor(door.endpoint, action === "close");
      } else if (command === "plug" && value === undefined && action === "on") {
        if (!plug.node.lifecycle.isOnline) throw new Error("Start the plug with 'plug online' first");
        await setPlug(plug.endpoint, true);
      } else if (command === "plug" && value === undefined && action === "offline") {
        await plug.node.stop();
      } else if (command === "plug" && value === undefined && action === "online") {
        if (!plug.node.lifecycle.isOnline) await plug.node.start();
      } else if (command === "temp" && action !== undefined && value === undefined) {
        await setTemperature(temperature.endpoint, Number(action));
      } else if (command === "off" && value === undefined) {
        const requestId = action ?? randomUUID();
        const location = await submitOff(app, ipe.paths, requestId);
        console.log(JSON.stringify({ type: "app-off", requestId, cseAccepted: location.created }));
      } else if (command === "status" && action === undefined) {
        console.log(JSON.stringify({ door: readDevice(door), plug: { online: plug.node.lifecycle.isOnline, ...readDevice(plug) },
          temperature: readDevice(temperature) }));
      } else {
        throw new Error("Unknown demo command");
      }
    } catch (error) {
      if (signal.aborted) break;
      console.error(error.message);
    }
  }
}

async function main() {
  const simulated = process.argv.includes("--simulated");
  if (process.env.IPE_ENV_FILE) process.loadEnvFile(process.env.IPE_ENV_FILE);
  Environment.default.vars.set("storage.path", resolve(process.env.IPE_MATTER_STORAGE ?? ".ipe-matter"));
  Logger.level = LogLevel.WARN;
  const config = labConfig();
  const stop = new AbortController();
  let input;
  let matter;
  let ipe;
  const shutdown = () => {
    stop.abort();
    input?.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    matter = await connectMatter({ simulated });
    ipe = await startIpe(config, matter);
    console.log(JSON.stringify({ type: "ipe-ready", ae: `${config.cseBase}${ipe.paths.ae}`, callback: ipe.notificationUrl }));
    if (stop.signal.aborted) return;
    if (simulated) {
      input = createInterface({ input: process.stdin, terminal: false });
      await runDemo(input, config, matter, ipe, stop.signal);
    } else {
      await new Promise(resolve => stop.signal.addEventListener("abort", resolve, { once: true }));
    }
  } finally {
    shutdown();
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    try {
      await ipe?.close();
    } finally {
      await matter?.close();
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
