import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  ControllerBehavior,
  Crypto,
  Entropy,
  Environment,
  Logger,
  LogLevel,
  MockStorageService,
  Network,
  NetworkSimulator,
  Seconds,
  ServerNode,
} from "@matter/main";
import { OnOffClient } from "@matter/main/behaviors/on-off";
import { Read, Subscribe } from "@matter/main/protocol";
import { setDoor, setTemperature, startDevice } from "../src/devices.js";

Logger.level = LogLevel.ERROR;

async function readAttribute(peer, clusterId, attributeId) {
  const path = { endpointId: 1, clusterId, attributeId };
  const request = { ...Read({ attributes: [path] }), includeKnownVersions: true };
  for await (const chunk of peer.interaction.read(request)) {
    for await (const report of chunk) {
      if (report.kind === "attr-value") return report.value;
    }
  }
  assert.fail(`Attribute ${clusterId}/${attributeId} was not returned.`);
}

test("Matter controller commissions and interacts with all three simulated devices", { timeout: 25000 }, async t => {
  const network = new NetworkSimulator();
  const devices = [];
  const environments = [];

  function host(id, index) {
    const environment = new Environment(id);
    const networkHost = network.addHost(index);
    environment.set(Network, networkHost);
    environment.set(Crypto, Environment.default.get(Crypto));
    environment.set(Entropy, Environment.default.get(Entropy));
    new MockStorageService(environment);
    environments.push(environment);
    return { environment, address: networkHost.defaultRoute };
  }

  const controllerHost = host("controller-host", 1);
  const controller = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
    id: "simulator-controller",
    environment: controllerHost.environment,
    commissioning: { enabled: false },
    network: { ble: false },
    controller: { adminFabricLabel: "Care simulator lab", ble: false },
  });
  t.after(async () => {
    try {
      await controller.close();
    } finally {
      try {
        await Promise.all(devices.map(device => device.node.close()));
      } finally {
        for (const environment of environments) environment[Symbol.dispose]();
      }
    }
  });
  await controller.start();

  async function commission(kind, index) {
    const { address, environment } = host(`${kind}-host`, index);
    const device = await startDevice(kind, { environment });
    devices.push(device);

    const peer = await controller.peers.forDescriptor({
      addresses: [{ ip: address, port: device.node.state.network.operationalPort, type: "udp" }],
    });
    await peer.commission({
      passcode: device.node.state.commissioning.passcode,
      autoSubscribe: false,
    });
    assert.equal(peer.lifecycle.isCommissioned, true);
    return { ...device, peer };
  }

  const door = await commission("door", 2);
  await t.test("door reports both StateChange events in order", async subtest => {
    const clusterId = 0x0045;
    assert.equal(await readAttribute(door.peer, clusterId, 0), true);
    const events = [];
    let complete;
    const bothEvents = new Promise(resolve => { complete = resolve; });
    const subscription = await door.peer.interaction.subscribe({
      ...Subscribe({
        events: [{ endpointId: 1, clusterId, eventId: 0, isUrgent: true }],
        minIntervalFloor: Seconds(0),
        maxIntervalCeiling: Seconds(5),
      }),
      updated: async reports => {
        for await (const chunk of reports) {
          for await (const report of chunk) {
            if (report.kind === "event-value") {
              events.push({ number: report.number, closed: report.value.stateValue });
              if (events.length === 2) complete(true);
            }
          }
        }
      },
    });
    try {
      await setDoor(door.endpoint, false);
      await delay(150);
      await setDoor(door.endpoint, true);
      const delivered = await Promise.race([bothEvents, delay(7000, false, { ref: false })]);
      assert.equal(delivered, true, "Expected the open and close events");
      assert.deepEqual(events.map(event => event.closed), [false, true]);
      assert.ok(events[0].number < events[1].number, "Expected distinct, increasing event numbers");
      assert.equal(await readAttribute(door.peer, clusterId, 0), true);
      subtest.diagnostic(`Door event numbers ${events[0].number}, ${events[1].number}`);
    } finally {
      await subscription.close();
    }
  });

  const plug = await commission("plug", 3);
  await t.test("plug accepts Matter On and Off and returns the resulting state", async () => {
    const endpoint = [...plug.peer.endpoints].find(part => part.number === 1);
    assert.ok(endpoint);
    await endpoint.act(agent => agent.get(OnOffClient).on());
    assert.equal(await readAttribute(plug.peer, 0x0006, 0), true);
    await endpoint.act(agent => agent.get(OnOffClient).off());
    assert.equal(await readAttribute(plug.peer, 0x0006, 0), false);
  });

  const temperature = await commission("temperature", 4);
  await t.test("temperature and battery are readable independently of the plug", async () => {
    await setTemperature(temperature.endpoint, 26.5);
    await plug.node.stop();
    assert.equal(plug.node.lifecycle.isOnline, false);
    assert.equal(temperature.node.lifecycle.isOnline, true);
    assert.equal(await readAttribute(temperature.peer, 0x0402, 0), 2650);
    assert.equal(await readAttribute(temperature.peer, 0x002f, 0x000c), 160);
  });
});
