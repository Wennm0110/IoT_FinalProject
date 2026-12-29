import { Endpoint, EndpointNumber, ServerNode, VendorId } from "@matter/main";
import { PowerSourceServer } from "@matter/main/behaviors/power-source";
import { PowerSource } from "@matter/main/clusters/power-source";
import { ContactSensorDevice } from "@matter/main/devices/contact-sensor";
import { OnOffPlugInUnitDevice } from "@matter/main/devices/on-off-plug-in-unit";
import { TemperatureSensorDevice } from "@matter/main/devices/temperature-sensor";

// This simulated sensor's bounds are published in Temperature Measurement.
const minTemperature = -40;
const maxTemperature = 85;
const temperatureEndpoint = TemperatureSensorDevice.with(PowerSourceServer.with("Battery"));

const configurations = {
  door: {
    id: "door-01",
    name: "Virtual Contact Sensor",
    type: ContactSensorDevice,
    port: 5541,
    discriminator: 256,
    productId: 0x9001,
    initial: { booleanState: { stateValue: true } },
  },
  plug: {
    id: "plug-01",
    name: "Virtual Smart Plug",
    type: OnOffPlugInUnitDevice,
    port: 5542,
    discriminator: 512,
    productId: 0x9002,
    initial: { onOff: { onOff: false } },
  },
  temperature: {
    id: "temp-01",
    name: "Virtual Battery Thermometer",
    type: temperatureEndpoint,
    port: 5543,
    discriminator: 768,
    productId: 0x9003,
    initial: {
      temperatureMeasurement: {
        measuredValue: 2500,
        minMeasuredValue: minTemperature * 100,
        maxMeasuredValue: maxTemperature * 100,
      },
      powerSource: {
        status: PowerSource.PowerSourceStatus.Active,
        order: 0,
        description: "Simulated battery",
        batPercentRemaining: 160,
        endpointList: [EndpointNumber(1)],
      },
    },
  },
};

// `id` gives extra instances of a kind their own identity, e.g. door-02 … door-30 for the scalability test.
export async function startDevice(kind, { port, environment, id, discriminator } = {}) {
  if (!Object.hasOwn(configurations, kind)) {
    throw new Error(`Unknown device: ${kind}`);
  }
  const config = { ...configurations[kind], ...(id && { id }), ...(discriminator !== undefined && { discriminator }) };
  const node = await ServerNode.create({
    id: config.id,
    environment,
    network: { port: port ?? config.port, ble: false },
    commissioning: { discriminator: config.discriminator },
    basicInformation: {
      vendorName: "oneM2M Course Lab",
      vendorId: VendorId(0xfff1),
      productName: config.name,
      productLabel: config.id,
      productId: config.productId,
      serialNumber: config.id,
      uniqueId: `care-sim-${config.id}`,
      hardwareVersion: 1,
      hardwareVersionString: "1",
      softwareVersion: 1,
      softwareVersionString: "0.1.0",
    },
  });

  try {
    const endpoint = new Endpoint(config.type, {
      id: kind,
      number: EndpointNumber(1),
      ...config.initial,
    });
    await node.add(endpoint);
    await node.start();
    return { kind, node, endpoint };
  } catch (error) {
    await node.close();
    throw error;
  }
}

export async function setDoor(endpoint, closed) {
  // The standard server emits StateChange when this Boolean State attribute changes.
  await endpoint.set({ booleanState: { stateValue: closed } });
}

export async function setPlug(endpoint, on) {
  await endpoint.set({ onOff: { onOff: on } });
}

export async function setTemperature(endpoint, celsius) {
  if (!Number.isFinite(celsius) || celsius < minTemperature || celsius > maxTemperature) {
    throw new RangeError(`Temperature must be between ${minTemperature} and ${maxTemperature} °C.`);
  }
  await endpoint.set({ temperatureMeasurement: { measuredValue: Math.round(celsius * 100) } });
}

export function readDevice({ kind, endpoint }) {
  switch (kind) {
    case "door":
      return { state: endpoint.state.booleanState.stateValue ? "closed" : "open" };
    case "plug":
      return { on: endpoint.state.onOff.onOff };
    case "temperature":
      return {
        celsius: endpoint.state.temperatureMeasurement.measuredValue / 100,
        batteryPercent: endpoint.state.powerSource.batPercentRemaining / 2,
      };
    default:
      throw new Error(`Unknown device: ${kind}`);
  }
}
