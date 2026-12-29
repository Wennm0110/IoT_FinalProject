import { requestIdIsValid } from "./onem2m.js";

const priority = { queued: 0, pending: 1, confirmed: 2, failed: 2 };

function timeOf(value) {
  if (typeof value !== "string") return 0;
  const basic = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:[.,](\d+))?Z?$/);
  const iso = basic ? `${basic[1]}-${basic[2]}-${basic[3]}T${basic[4]}:${basic[5]}:${basic[6]}.${basic[7] ?? "0"}Z` : value;
  return Date.parse(iso) || 0;
}

function parseEntry(cin) {
  try {
    return JSON.parse(cin?.con);
  } catch {
    return undefined;
  }
}

export function dashboardState() {
  const doors = new Map();
  const commands = new Map();
  let temperature;
  let lastSync = 0;

  function received() {
    lastSync = Date.now();
    return true;
  }

  function door(cin) {
    const entry = parseEntry(cin);
    if (typeof entry?.closed !== "boolean" || !/^\d+$/.test(entry.eventNumber)) return false;
    const id = cin.ri ?? cin.rn;
    if (!id || doors.has(id)) return false;
    const storedAt = timeOf(cin.ct);
    const deviceAt = Number.isFinite(entry.matterEpochMs) && entry.matterEpochMs > 0 ? entry.matterEpochMs : undefined;
    const ipeAt = timeOf(entry.ipeReceivedAt) || undefined;
    doors.set(id, {
      id,
      closed: entry.closed,
      at: deviceAt || ipeAt || storedAt,
      deviceAt,
      ipeAt,
      storedAt,
      nodeId: entry.matterNodeId,
      eventNumber: entry.eventNumber,
      source: entry.source ?? "subscribe",
    });
    return received();
  }

  function command({ requestId, phase, reason, at, requestedAt }) {
    if (!requestIdIsValid(requestId) || !Object.hasOwn(priority, phase)) return false;
    const previous = commands.get(requestId);
    const advances = !previous || priority[phase] > priority[previous.phase] ||
      (priority[phase] === priority[previous.phase] && at > previous.at);
    if (!advances && (!requestedAt || previous.requestedAt)) return false;
    const status = advances ? { requestId, phase, reason, at } : previous;
    commands.set(requestId, { ...status, requestedAt: previous?.requestedAt || requestedAt });
    return received();
  }

  function request(cin) {
    const entry = parseEntry(cin);
    if (entry?.action !== "off") return false;
    const at = timeOf(cin.ct);
    return command({ requestId: entry.requestId, phase: "queued", at, requestedAt: at });
  }

  function commandResult(cin) {
    const entry = parseEntry(cin);
    if (!entry) return false;
    return command({ requestId: entry.requestId, phase: entry.phase, reason: entry.reason,
      at: timeOf(entry.updatedAt) || timeOf(cin.ct) });
  }

  function commandStatus(resource) {
    return command({ requestId: resource.rid, phase: resource.phase, reason: resource.reason,
      at: timeOf(resource.upd) || timeOf(resource.lt) });
  }

  function reading(resource) {
    const at = timeOf(resource.upd) || timeOf(resource.lt);
    if (temperature && at <= temperature.at) return false;
    temperature = {
      celsius: Number.isFinite(resource.tmp) ? resource.tmp : null,
      battery: Number.isFinite(resource.bpct) ? resource.bpct : null,
      at,
    };
    return received();
  }

  function snapshot(ready) {
    const events = [...doors.values()].sort((left, right) => right.at - left.at || right.storedAt - left.storedAt ||
      Number(BigInt(right.eventNumber) - BigInt(left.eventNumber)));
    const history = [...commands.values()].sort((left, right) =>
      (right.requestedAt || right.at) - (left.requestedAt || left.at));
    for (const event of events.slice(200)) doors.delete(event.id);
    for (const entry of history.slice(200)) commands.delete(entry.requestId);
    return { ready, lastSync, doorEvents: events.slice(0, 20), commands: history.slice(0, 20), temperature };
  }

  return { door, request, commandResult, commandStatus, reading, snapshot };
}
