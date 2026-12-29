// A′: per-device sync strategy. Each device's Matter subscription interval follows its power source.
//
// Matter subscription semantics: the device sends a report no sooner than min_interval after the previous one
// (changes in between are coalesced into the next report), and at least every max_interval even without changes
// (keep-alive). Urgent events bypass min_interval, so the door's StateChange is never delayed or coalesced away.

// PowerSource cluster (0x002F) FeatureMap: bit 0 = Wired, bit 1 = Battery. A node without the cluster is mains powered.
const powerSourceFeatureMap = "1/47/65532";
const BATTERY_FEATURE = 0b10;

export function powerSourceOf(attributes = {}) {
  const features = attributes[powerSourceFeatureMap];
  return Number.isInteger(features) && (features & BATTERY_FEATURE) ? "battery" : "mains";
}

function seconds(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error(`${name} must be 0–65535 seconds`);
  return value;
}

export function syncPolicyConfig(env = process.env) {
  const policy = {
    mains: { minInterval: seconds(env, "IPE_MAINS_MIN_INTERVAL", 0), maxInterval: seconds(env, "IPE_MAINS_MAX_INTERVAL", 60) },
    battery: { minInterval: seconds(env, "IPE_BATTERY_MIN_INTERVAL", 30), maxInterval: seconds(env, "IPE_BATTERY_MAX_INTERVAL", 300) },
  };
  for (const [power, { minInterval, maxInterval }] of Object.entries(policy)) {
    if (maxInterval < minInterval) throw new Error(`${power} max interval must not be below its min interval`);
  }
  return policy;
}

// What to subscribe to for each role. The door also records every StateChange event (urgent).
export function subscriptionFor(role, attributes, policy) {
  const power = powerSourceOf(attributes);
  const { minInterval, maxInterval } = policy[power];
  if (role === "door") {
    return { power, minInterval, maxInterval, attribute_paths: ["1/69/0"], event_paths: [{ path: "1/69/0", is_urgent: true }] };
  }
  if (role === "temperature") {
    return { power, minInterval, maxInterval, attribute_paths: ["1/1026/0", "1/47/12"] };
  }
  throw new Error(`No sync policy for ${role}`);
}

// Counts Matter interactions with each device: what the IPE reads (poll) or receives (subscription reports).
export function syncCounters() {
  const started = Date.now();
  const devices = {};
  const entry = role => (devices[role] ??= { reads: 0, reports: 0 });
  return {
    read: role => { entry(role).reads++; },
    report: role => { entry(role).reports++; },
    snapshot: () => ({ since: new Date(started).toISOString(), devices: structuredClone(devices) }),
  };
}
