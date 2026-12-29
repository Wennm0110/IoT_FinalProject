import { once } from "node:events";
import { createServer } from "node:http";
import { ConfigStorage, MatterController, WebSocketControllerHandler } from "@matter-server/ws-controller";
import { startDevice } from "./devices.js";
import { simulatedHosts } from "./ipe-matter.js";
import { connectMatterWebSocket, matterSession } from "./matter-websocket.js";

export async function embeddedMatterServer({ port = 0, syncMode = "subscribe", log = () => {} } = {}) {
  const hosts = simulatedHosts();
  const { environment } = hosts.add("ws-controller", 1);
  const devices = {};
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
          await Promise.all(Object.values(devices).map(device => device.node.close()));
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
      disableAutoSubscription: syncMode === "poll",
    });
    handler = new WebSocketControllerHandler(controller, config, "1.6.1");
    await handler.register(web);
    web.listen(port, "127.0.0.1");
    await once(web, "listening");
    const url = `ws://127.0.0.1:${web.address().port}/ws`;
    pairing = matterSession(url);
    await pairing.start();
    for (const [index, kind] of ["door", "plug", "temperature"].entries()) {
      const host = hosts.add(kind, index + 2);
      const device = await startDevice(kind, { environment: host.environment, port: 5540 });
      devices[kind] = device;
      const { passcode, discriminator } = device.node.state.commissioning;
      await pairing.client.commissionOnNetwork(passcode, {
        filterType: 2, filter: discriminator, ipAddr: host.ip, timeout: 16000,
      });
    }
    pairing.close();
    pairing = undefined;
    client = await connectMatterWebSocket({ url, env: {}, log });
    return {
      ...client,
      devices,
      url,
      dropConnections() { for (const socket of sockets) socket.destroy(); },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
