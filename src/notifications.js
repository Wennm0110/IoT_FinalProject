export class HttpProblem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readJson(request, limit = 64 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw new HttpProblem(413, "Request body is too large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpProblem(400, "Invalid JSON body");
  }
}

export async function acceptNotification(request, response) {
  const signal = (await readJson(request))?.["m2m:sgn"];
  if (!signal || typeof signal !== "object") throw new HttpProblem(400, "Missing oneM2M notification");
  const headers = { "X-M2M-RSC": "2000", "X-M2M-RVI": "4" };
  if (request.headers["x-m2m-ri"]) headers["X-M2M-RI"] = request.headers["x-m2m-ri"];
  response.writeHead(200, headers).end();
  return signal;
}

// A subscription deletion notification (sud) arrives when the CSE removed a subscription, e.g. because its
// expirationCounter (exc) ran out. The receiver should subscribe again.
export const isDeletionNotice = signal => signal?.sud === true;

// enc limits notifications to one event type; exc caps how many the subscription may send before the CSE removes it,
// so a runaway source cannot cause an endless notification storm. su receives the deletion notice so the subscriber
// can renew. Returns "created", "renewed" (exc reset) or "replaced" (an older subscription without su).
export async function subscribeNotifications(cse, parent, name, url, eventType, { exc = 10000 } = {}) {
  const key = "m2m:sub";
  const path = `${parent}/${name}`;
  const fields = { nu: [url], enc: { net: [eventType] }, nct: 1, exc, su: url };
  const current = await cse.find(path, key);
  if (current && current.su !== url) {
    // su is write-once in oneM2M, so a subscription made before it was set is recreated. The creator may delete it.
    await cse.request("DELETE", path);
  } else if (current) {
    await cse.update(path, key, { nu: [url], enc: { net: [eventType] }, nct: 1, exc });
    return "renewed";
  }
  const created = await cse.ensure(parent, 23, key, { rn: name, ...fields });
  if (!created.created) await cse.update(path, key, { exc });
  return current ? "replaced" : "created";
}
