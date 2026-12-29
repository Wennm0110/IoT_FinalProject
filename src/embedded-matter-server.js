import { once } from "node:events";
import { createServer } from "node:http";
import { ConfigStorage, MatterController, WebSocketControllerHandler } from "@matter-server/ws-controller";
import { startDevice } from "./devices.js";
import { simulatedHosts } from "./ipe-matter.js";
import { connectMatterWebSocket, matterSession } from "./matter-websocket.js";

// extraDoors adds door-02 … door-NN next to the three standard devices (scalability measurement).
export async function embeddedMatterServer({ port = 0, syncMode = "subscribe", syncPolicy, extraDoors = 0,
  log = () => {} } = {}) {
  const hosts = simulatedHosts();
  const { environment } = hosts.add("ws-controller", 1);
  const devices = {};
  const extras = [];
  const sockets = new Set();
  const web = createServer((_request, response) => response.writeHead(404).end());
  web.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let controller, handler, client, pairing;

  async function close() {
    try {
      await client?.close();
      pairing?.close();
      await handler?.unregister();
    } finally {
      if (web.listening) await new Promise(resolve => web.close(resolve));
      try {
        await controller?.stop();
      } finally {
        try {
          await Promise.all([...Object.values(devices), ...extras].map(device => device.node.close()));
        } finally {
          hosts.close();
        }
      }
    }
  }

  try {
    const config = await ConfigStorage.create(environment);
    controller = await MatterController.create(environment, config, {
      dclOffline: true, enableTestNetDcl: true, disableOtaProvider: true, disableThreadDiagnostics: true,
      // poll reads on demand; policy opens its own per-device subscriptions instead of the server's uniform one.
      disableAutoSubscription: syncMode === "poll" || syncMode === "policy",
    });
    handler = new WebSocketControllerHandler(controller, config, "1.6.1");
    await handler.register(web);
    web.listen(port, "127.0.0.1");
    await once(web, "listening");
    const url = `ws://127.0.0.1:${web.address().port}/ws`;
    pairing = matterSession(url);
    await pairing.start();
    const plan = [["door"], ["plug"], ["temperature"]];
    for (let number = 2; number <= extraDoors + 1; number++) {
      plan.push(["door", `door-${String(number).padStart(2, "0")}`, 1000 + number]);
    }
    for (const [index, [kind, id, discriminator]] of plan.entries()) {
      const host = hosts.add(id ?? kind, index + 2);
      const device = await startDevice(kind, { environment: host.environment, port: 5540, id, discriminator });
      if (id) extras.push({ ...device, id });
      else devices[kind] = device;
      const commissioning = device.node.state.commissioning;
      await pairing.client.commissionOnNetwork(commissioning.passcode, {
        filterType: 2, filter: commissioning.discriminator, ipAddr: host.ip, timeout: 16000,
      });
    }
    pairing.close();
    pairing = undefined;
    client = await connectMatterWebSocket({ url, env: {}, log, sync: syncMode, ...(syncPolicy && { policy: syncPolicy }) });
    return {
      ...client,
      devices,
      extraDoors: extras,
      url,
      dropConnections() { for (const socket of sockets) socket.destroy(); },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
