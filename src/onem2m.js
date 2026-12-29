import { randomUUID } from "node:crypto";

export class OneM2MError extends Error {
  constructor(method, path, httpStatus, rsc, detail) {
    super(`${method} ${path || "/"}: HTTP ${httpStatus}, oneM2M ${rsc ?? "unknown"}${detail ? ` (${detail})` : ""}`);
    this.httpStatus = httpStatus;
    this.rsc = rsc;
  }

  get missing() {
    return this.rsc === "4004" || this.httpStatus === 404;
  }

  get conflict() {
    return this.rsc === "4105" || this.rsc === "4117" || this.httpStatus === 409;
  }
}

export class OneM2M {
  constructor(base, origin) {
    this.base = base.replace(/\/+$/, "");
    this.origin = origin;
  }

  async request(method, path, body, resourceType) {
    const headers = {
      Accept: "application/json",
      "X-M2M-Origin": this.origin,
      "X-M2M-RI": randomUUID(),
      "X-M2M-RVI": "4",
    };
    if (body !== undefined) {
      headers["Content-Type"] = resourceType ? `application/json;ty=${resourceType}` : "application/json";
    }
    let response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(2500),
        redirect: "error",
      });
    } catch (error) {
      throw new Error(`${method} ${this.base}${path}: ${error.cause?.message ?? error.message}`, { cause: error });
    }
    const rsc = response.headers.get("x-m2m-rsc");
    const text = await response.text();
    if (!response.ok || !rsc?.startsWith("2")) {
      throw new OneM2MError(method, path, response.status, rsc, text.slice(0, 360));
    }
    return text ? JSON.parse(text) : undefined;
  }

  async get(path, key) {
    const document = await this.request("GET", path);
    const resource = document?.[key];
    if (!resource) throw new Error(`Expected ${key} at ${path}`);
    return resource;
  }

  async find(path, key) {
    try {
      return await this.get(path, key);
    } catch (error) {
      if (error instanceof OneM2MError && error.missing) return undefined;
      throw error;
    }
  }

  async ensure(parent, resourceType, key, fields) {
    try {
      const document = await this.request("POST", parent, { [key]: fields }, resourceType);
      return { resource: document[key], created: true };
    } catch (error) {
      if (!(error instanceof OneM2MError && error.conflict)) throw error;
      const resource = await this.get(`${parent}/${fields.rn}`, key);
      if (fields.cnd !== undefined && resource.cnd !== fields.cnd) {
        throw new Error(`Unexpected container definition at ${parent}/${fields.rn}: ${resource.cnd}`);
      }
      return { resource, created: false };
    }
  }

  async update(path, key, fields) {
    await this.request("PUT", path, { [key]: fields });
  }

  writeEntry(parent, rn, data) {
    return this.ensure(parent, 4, "m2m:cin", { rn, cnf: "application/json:0", con: JSON.stringify(data) });
  }
}

export function carePaths(aeName) {
  const ae = `/${aeName}`;
  return {
    ae,
    door: `${ae}/door-01`,
    events: `${ae}/door-01/door-events`,
    plug: `${ae}/plug-01`,
    requests: `${ae}/plug-01/requests`,
    status: `${ae}/plug-01/command-status`,
    results: `${ae}/plug-01/command-results`,
    temperature: `${ae}/temp-01`,
  };
}

export function requestIdIsValid(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value);
}

export async function submitOff(cse, paths, requestId) {
  if (!requestIdIsValid(requestId)) throw new Error("Request ID must have 1–40 lowercase letters, digits or hyphens.");
  return cse.writeEntry(paths.requests, `off-${requestId}`, { requestId, action: "off" });
}

export function labConfig(env = process.env) {
  const cseBase = env.CSE_BASE ?? "http://127.0.0.1:8081/care-cse";
  const name = env.IPE_AE ?? "care-ipe";
  if (!requestIdIsValid(name)) throw new Error("IPE_AE must be a oneM2M resource name using lowercase letters, digits or hyphens.");
  const syncMode = env.IPE_SYNC_MODE ?? "subscribe";
  if (!["subscribe", "poll"].includes(syncMode)) throw new Error("IPE_SYNC_MODE must be subscribe or poll.");
  return {
    name,
    cseBase,
    origin: env.IPE_ORIGIN ?? `C${name}`,
    appOrigin: env.CSE_APP_ORIGIN ?? "CAdmin",
    notifyHost: env.IPE_NOTIFY_HOST ?? "127.0.0.1",
    notifyPort: Number(env.IPE_NOTIFY_PORT ?? 3010),
    notifyUrl: env.IPE_NOTIFY_URL,
    outboxPath: env.IPE_OUTBOX_PATH ?? ".ipe-data/door-outbox.sqlite",
    syncMode,
    pollIntervalMs: 10000,
  };
}
