import { randomUUID } from "node:crypto";

async function poll(read, onSample, intervalMs, onError) {
  let pending;
  async function sample() {
    try {
      onSample(await read());
    } catch (error) {
      onError(error);
    }
  }
  await sample();
  const timer = setInterval(() => {
    if (!pending) pending = sample().finally(() => { pending = undefined; });
  }, intervalMs);
  return {
    async close() {
      clearInterval(timer);
      await pending;
    },
  };
}

export function pollDoor(controller, intervalMs, onEvent, onError) {
  let previous;
  let revision = 0;
  const run = randomUUID();
  return poll(() => controller.readDoor(), closed => {
    if (previous !== undefined && previous !== closed) {
      onEvent({
        resourceName: `poll-${run}-${++revision}`,
        deviceId: "door-01",
        matterNodeId: controller.doorNodeId,
        eventNumber: String(revision),
        source: "poll",
        closed,
        state: closed ? "closed" : "open",
        ipeReceivedAt: new Date().toISOString(),
      });
    }
    previous = closed;
  }, intervalMs, onError);
}

export function pollTemperature(controller, intervalMs, onChange, onError) {
  const current = {};
  return poll(() => controller.readTemperature(), sample => {
    const changed = {};
    for (const [field, value] of Object.entries(sample)) {
      if (current[field] !== value) changed[field] = value;
    }
    Object.assign(current, changed);
    if (Object.keys(changed).length) onChange(changed);
  }, intervalMs, onError);
}
