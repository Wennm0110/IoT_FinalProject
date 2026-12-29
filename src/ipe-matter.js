import {
  ControllerBehavior,
  Crypto,
  Entropy,
  Environment,
  MockStorageService,
  Network,
  NetworkSimulator,
  Seconds,
  ServerAddress,
  ServerNode,
} from "@matter/main";
import { OnOffClient } from "@matter/main/behaviors/on-off";
import { ControllerCommissioningFlow, PeerSet, Read, Subscribe } from "@matter/main/protocol";
import { ManualPairingCodeCodec, NodeId } from "@matter/main/types";
import { setTimeout as delay } from "node:timers/promises";
import { startDevice } from "./devices.js";

const endpoints = { door: 5541, plug: 5542, temperature: 5543 };
const path = (clusterId, attributeId = 0) => ({ endpointId: 1, clusterId, attributeId });
const onOff = path(0x0006);
const doorState = path(0x0045);
const temperature = path(0x0402);
const battery = path(0x002f, 0x000c);

async function startController(environment) {
  const controller = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
    id: "care-matter-controller",
    environment,
    commissioning: { enabled: false },
    network: { ble: false },
    controller: { adminFabricLabel: "Care IPE lab", ble: false },
  });
  try {
    await controller.start();
    return controller;
  } catch (error) {
    await controller.close();
    throw error;
  }
}

async function pair(controller, kind, ip, port, passcode, nodeId) {
  const address = { ip, port, type: "udp" };
  const transportPeers = controller.env.get(PeerSet);
  const previous = [...controller.peers].find(node => {
    if (!node.lifecycle.isCommissioned || !node.peerAddress) return false;
    const known = transportPeers.get(node.peerAddress)?.descriptor.operationalAddress;
    return known !== undefined && ServerAddress.isEqual(known, address);
  });
  if (previous) return previous;

  const peer = await controller.peers.forDescriptor({ addresses: [address] });
  if (!peer.lifecycle.isCommissioned) {
    if (passcode === undefined) throw new Error(`Set MATTER_${kind.toUpperCase()}_CODE to the displayed manual pairing code.`);
    class KnownAddressFlow extends ControllerCommissioningFlow {
      constructor(interaction, authority, fabric, options, transitionToCase) {
        super(interaction, authority, fabric, options, (operationalPeer, concurrent) => {
          // The simulator keeps the same UDP address after commissioning.
          transportPeers.for(operationalPeer).descriptor.operationalAddress = address;
          return transitionToCase(operationalPeer, concurrent);
        });
      }
    }
    try {
      await peer.commission({
        passcode,
        nodeId,
        autoSubscribe: false,
        commissioningFlowImpl: KnownAddressFlow,
        caseConnectionTimeout: Seconds(15),
      });
    } catch (error) {
      throw new Error(`Matter commissioning for ${kind} at ${ip} port ${port} failed: ${error.message}`, { cause: error });
    }
  }
  return peer;
}

export function simulatedHosts() {
  const environments = [];
  const network = new NetworkSimulator();
  return {
    add(name, index) {
      const environment = new Environment(name);
      environments.push(environment);
      const networkHost = network.addHost(index);
      environment.set(Network, networkHost);
      environment.set(Crypto, Environment.default.get(Crypto));
      environment.set(Entropy, Environment.default.get(Entropy));
      new MockStorageService(environment);
      return { environment, ip: networkHost.defaultRoute };
    },
    close() {
      for (const environment of environments) environment[Symbol.dispose]();
    },
  };
}

export async function connectMatter({ simulated, env = process.env }) {
  const devices = {};
  const peers = {};
  const hosts = simulated ? simulatedHosts() : undefined;
  let controller;

  async function close() {
    try {
      await controller?.close();
    } finally {
      try {
        await Promise.all(Object.values(devices).map(device => device.node.close()));
      } finally {
        hosts?.close();
      }
    }
  }

  try {
    controller = await startController(hosts?.add("controller", 1).environment);
    let hostIndex = 2;
    for (const [kind, defaultPort] of Object.entries(endpoints)) {
      const prefix = `MATTER_${kind.toUpperCase()}`;
      if (simulated) {
        const { environment, ip } = hosts.add(kind, hostIndex++);
        const device = await startDevice(kind, { environment });
        devices[kind] = device;
        // A fresh demo fabric must not reuse event keys already stored by a previous demo run.
        const nodeId = NodeId.randomOperationalNodeId(environment.get(Crypto));
        peers[kind] = await pair(controller, kind, ip, defaultPort, device.node.state.commissioning.passcode, nodeId);
      } else {
        const ip = env[`${prefix}_HOST`] ?? env.MATTER_HOST ?? "::1";
        const port = Number(env[`${prefix}_PORT`] ?? defaultPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${prefix}_PORT`);
        const code = env[`${prefix}_CODE`];
        const passcode = code ? ManualPairingCodeCodec.decode(code).passcode : undefined;
        peers[kind] = await pair(controller, kind, ip, port, passcode);
      }
    }
    return { peers, devices, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function collect(reports, handler) {
  for await (const chunk of reports) {
    for await (const report of chunk) handler(report);
  }
}

async function readAttributes(peer, attributes, handler) {
  await collect(peer.interaction.read({ ...Read({ attributes }), includeKnownVersions: true }), handler);
}

function temperatureFields(report) {
  if (report.kind !== "attr-value" || typeof report.value !== "number") return {};
  return report.path.clusterId === temperature.clusterId ? { tmp: report.value / 100 } : { bpct: report.value / 2 };
}

export function directController({ peers }) {
  return {
    doorNodeId: String(peers.door.peerAddress.nodeId),
    subscribeDoor: onEvent => subscribeDoor(peers.door, onEvent),
    subscribeTemperature: onChange => subscribeTemperature(peers.temperature, onChange),
    confirmPlugOff: () => confirmPlugOff(peers.plug),
    async readDoor() {
      let closed;
      await readAttributes(peers.door, [doorState], report => {
        if (report.kind === "attr-value" && typeof report.value === "boolean") closed = report.value;
      });
      if (closed === undefined) throw new Error("Matter door read returned no Boolean State");
      return closed;
    },
    async readTemperature() {
      const sample = {};
      await readAttributes(peers.temperature, [temperature, battery], report => Object.assign(sample, temperatureFields(report)));
      return sample;
    },
  };
}

export async function subscribeDoor(peer, onEvent) {
  const nodeId = String(peer.peerAddress.nodeId);
  return peer.interaction.subscribe({
    ...Subscribe({
      events: [{ endpointId: 1, clusterId: 0x0045, eventId: 0, isUrgent: true }],
      minIntervalFloor: Seconds(0),
      maxIntervalCeiling: Seconds(5),
    }),
    sustain: true,
    bootstrapWithRead: false,
    updated: reports => collect(reports, report => {
      if (report.kind !== "event-value" || typeof report.value?.stateValue !== "boolean") return;
      const closed = report.value.stateValue;
      onEvent({
        deviceId: "door-01",
        matterNodeId: nodeId,
        eventNumber: String(report.number),
        closed,
        state: closed ? "closed" : "open",
        matterEpochMs: report.epochTimestamp === undefined ? undefined : Number(report.epochTimestamp),
        matterSystemMs: report.systemTimestamp === undefined ? undefined : Number(report.systemTimestamp),
        ipeReceivedAt: new Date().toISOString(),
      });
    }),
  });
}

export async function subscribeTemperature(peer, onChange) {
  const attributes = [temperature, battery];
  const current = {};
  function accept(report, changed) {
    for (const [field, value] of Object.entries(temperatureFields(report))) {
      if (current[field] !== value) {
        current[field] = value;
        changed[field] = value;
      }
    }
  }
  const sample = {};
  await readAttributes(peer, attributes, report => accept(report, sample));
  onChange(sample);
  return peer.interaction.subscribe({
    ...Subscribe({ attributes, minIntervalFloor: Seconds(5), maxIntervalCeiling: Seconds(30) }),
    sustain: true,
    bootstrapWithRead: false,
    includeKnownVersions: true,
    updated: async reports => {
      const changed = {};
      await collect(reports, report => accept(report, changed));
      if (Object.keys(changed).length) onChange(changed);
    },
  });
}

export async function confirmPlugOff(peer) {
  const deadline = new AbortController();
  let expired = false;
  const expire = delay(2100, undefined, { signal: deadline.signal, ref: false }).then(() => {
    expired = true;
    return { phase: "failed", reason: "matter-timeout" };
  });
  const control = (async () => {
    try {
      const endpoint = [...peer.endpoints].find(part => part.number === 1);
      if (!endpoint) throw new Error("Missing Matter endpoint 1");
      await endpoint.act(agent => agent.get(OnOffClient).off());
      if (expired) return { phase: "failed", reason: "matter-timeout" };
      let off;
      await readAttributes(peer, [onOff], report => {
        if (report.kind === "attr-value") off = report.value === false;
      });
      return off ? { phase: "confirmed", reason: "readback-off" } : { phase: "failed", reason: "readback-not-off" };
    } catch {
      return { phase: "failed", reason: "matter-communication" };
    }
  })();
  try {
    const result = await Promise.race([control, expire]);
    if (expired && peer.peerAddress) {
      // Drop the stale session so the next request can establish a new one after the plug returns.
      try {
        await peer.env.get(PeerSet).get(peer.peerAddress)?.disconnect(new Error("Plug confirmation timed out"));
      } catch {
        return result;
      }
    }
    return result;
  } finally {
    deadline.abort();
  }
}
