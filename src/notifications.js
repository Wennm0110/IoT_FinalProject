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

export async function subscribeNotifications(cse, parent, name, url, eventType) {
  const key = "m2m:sub";
  const path = `${parent}/${name}`;
  const fields = { nu: [url], enc: { net: [eventType] }, nct: 1 };
  const current = (await cse.find(path, key)) ?? (await cse.ensure(parent, 23, key, { rn: name, ...fields })).resource;
  if (current.nu?.length !== 1 || current.nu[0] !== url || current.enc?.net?.length !== 1 ||
      current.enc.net[0] !== eventType || current.nct !== 1) {
    await cse.update(path, key, fields);
  }
}
