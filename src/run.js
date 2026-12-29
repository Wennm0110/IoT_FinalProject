import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Environment, Logger, LogLevel } from "@matter/main";
import { readDevice, setDoor, setPlug, setTemperature, startDevice } from "./devices.js";

const commands = {
  door: "open, close, cycle [ms], status, exit",
  plug: "on, off, status, exit",
  temperature: "set <°C>, status, exit",
};

function show(device) {
  console.log(JSON.stringify({
    device: device.node.id,
    time: new Date().toISOString(),
    ...readDevice(device),
  }));
}

async function handleCommand(device, line, signal) {
  const [command, argument, ...extra] = line.trim().split(/\s+/);
  if (extra.length > 0) throw new Error("Too many arguments.");
  if (!command) return;

  const { kind, endpoint } = device;
  if (command === "status" && argument === undefined) {
    show(device);
  } else if (kind === "door" && argument === undefined && ["open", "close"].includes(command)) {
    await setDoor(endpoint, command === "close");
    show(device);
  } else if (kind === "door" && command === "cycle") {
    const ms = Number(argument ?? 3000);
    if (!Number.isInteger(ms) || ms < 1 || ms > 60000) {
      throw new RangeError("Cycle delay must be 1–60000 ms.");
    }
    await setDoor(endpoint, false);
    show(device);
    await delay(ms, undefined, { signal });
    await setDoor(endpoint, true);
    show(device);
  } else if (kind === "plug" && argument === undefined && ["on", "off"].includes(command)) {
    await setPlug(endpoint, command === "on");
    show(device);
  } else if (kind === "temperature" && command === "set" && argument !== undefined) {
    await setTemperature(endpoint, Number(argument));
    show(device);
  } else {
    throw new Error(`Available commands: ${commands[kind]}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      port: { type: "string" },
    },
  });
  const [kind, ...extra] = positionals;
  if (values.help) {
    console.log("Usage: npm start -- <door|plug|temperature> [--port <UDP port>]");
    return;
  }
  if (!kind || !Object.hasOwn(commands, kind) || extra.length) {
    throw new Error("Usage: npm start -- <door|plug|temperature> [--port <UDP port>]");
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new RangeError("Port must be an integer from 1 to 65535.");
  }

  const storage = resolve(process.env.MATTER_SIM_STORAGE ?? ".matter-data");
  Environment.default.vars.set("storage.path", storage);
  Logger.level = LogLevel.WARN;
  const device = await startDevice(kind, { port });
  const input = createInterface({ input: process.stdin, terminal: false });
  const stop = new AbortController();
  const shutdown = () => {
    stop.abort();
    input.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    const { node, endpoint } = device;
    console.log(`${node.id}, UDP port ${node.state.network.operationalPort}, endpoint ${endpoint.number}`);
    if (node.state.commissioning.commissioned) {
      console.log("Previously paired. The stored Matter fabric is active.");
    } else {
      const code = node.state.commissioning.pairingCodes;
      console.log(`Manual pairing code: ${code.manualPairingCode}`);
      console.log(`QR payload: ${code.qrPairingCode}`);
    }
    console.log(`Commands: ${commands[kind]}`);
    show(device);
    for await (const line of input) {
      if (line.trim() === "exit" || stop.signal.aborted) break;
      try {
        await handleCommand(device, line, stop.signal);
      } catch (error) {
        if (stop.signal.aborted) break;
        console.error(error.message);
      }
    }
  } finally {
    shutdown();
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await device.node.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
