import "./env.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import tls from "node:tls";
import { syncPolicyConfig } from "./sync-policy.js";

// The CSE uses a self-signed certificate (see `npm run cse:setup`); trust exactly that certificate in addition to the defaults.
let trustedCa;
function trustCa(file) {
  if (!file || trustedCa === file) return;
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), readFileSync(file, "utf8")]);
  trustedCa = file;
}

export class OneM2MError extends Error {
  constructor(method, path, httpStatus, rsc, detail) {
    super(`${method} ${path || "/"}: HTTP ${httpStatus}, oneM2M ${rsc ?? "unknown"}${detail ? ` (${detail})` : ""}`);
    this.httpStatus = httpStatus;
    this.rsc = rsc;
  }

  get missing() {
    return this.rsc === "4004" || this.httpStatus === 404;
  }

  get forbidden() {
    return this.rsc === "4103" || this.httpStatus === 403;
  }

  get unauthorized() {
    return this.httpStatus === 401;
  }

  get conflict() {
    return this.rsc === "4105" || this.rsc === "4117" || this.httpStatus === 409;
  }
}

export class OneM2M {
  // auth: { user, password } for the CSE's HTTP basic authentication, or undefined when the CSE does not require it.
  constructor(base, origin, auth, caFile = process.env.CSE_CA_FILE) {
    this.base = base.replace(/\/+$/, "");
    this.origin = origin;
    this.authorization = auth?.user && auth?.password ?
      `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString("base64")}` : undefined;
    if (this.base.startsWith("https:")) trustCa(caFile);
  }

  async request(method, path, body, resourceType) {
    const headers = {
      Accept: "application/json",
      "X-M2M-Origin": this.origin,
      "X-M2M-RI": randomUUID(),
      "X-M2M-RVI": "4",
    };
    if (this.authorization) headers.Authorization = this.authorization;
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

  // cr: null asks the CSE to record the originator as the creator, so every entry shows who wrote it.
  writeEntry(parent, rn, data) {
    return this.ensure(parent, 4, "m2m:cin", { rn, cnf: "application/json:0", con: JSON.stringify(data), cr: null });
  }
}

export const appClient = config => new OneM2M(config.cseBase, config.appOrigin, config.appAuth);
export const ipeClient = config => new OneM2M(config.cseBase, config.origin, config.ipeAuth);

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

// The care app is its own AE. It must not use the CSE admin originator: ACME skips every ACP check for the admin.
export async function registerApp(cse) {
  const name = cse.origin.slice(1);
  if (!/^C[a-z0-9][a-z0-9-]{0,39}$/.test(cse.origin)) {
    throw new Error("CSE_APP_ORIGIN must be 'C' followed by lowercase letters, digits or hyphens.");
  }
  const ae = await cse.ensure("", 2, "m2m:ae", { rn: name, api: "N.care-app", rr: false, srv: ["4"] });
  if (ae.resource.aei !== cse.origin) throw new Error(`/${name} is registered to a different AE originator.`);
  return ae.resource;
}

export function labConfig(env = process.env) {
  const cseBase = env.CSE_BASE ?? "http://127.0.0.1:8081/care-cse";
  const name = env.IPE_AE ?? "care-ipe";
  if (!requestIdIsValid(name)) throw new Error("IPE_AE must be a oneM2M resource name using lowercase letters, digits or hyphens.");
  const syncMode = env.IPE_SYNC_MODE ?? "subscribe";
  if (!["subscribe", "policy", "poll"].includes(syncMode)) throw new Error("IPE_SYNC_MODE must be subscribe, policy or poll.");
  const subscriptionExc = Number(env.CSE_SUB_EXC ?? 10000);
  if (!Number.isInteger(subscriptionExc) || subscriptionExc < 1) throw new Error("CSE_SUB_EXC must be a positive integer.");
  const credentials = role => env[`CSE_${role}_USER`] && env[`CSE_${role}_PASSWORD`] ?
    { user: env[`CSE_${role}_USER`], password: env[`CSE_${role}_PASSWORD`] } : undefined;
  return {
    name,
    cseBase,
    origin: env.IPE_ORIGIN ?? `C${name}`,
    appOrigin: env.CSE_APP_ORIGIN ?? "Ccare-app",
    // Kept in every ACP's selfPrivileges so an administrator can always repair the policies.
    adminOrigin: env.CSE_ADMIN_ORIGIN ?? "CcareAdmin",
    ipeAuth: credentials("IPE"),
    appAuth: credentials("APP"),
    subscriptionExc,
    auditPath: env.IPE_AUDIT_PATH ?? ".ipe-data/audit.jsonl",
    notifyHost: env.IPE_NOTIFY_HOST ?? "127.0.0.1",
    notifyPort: Number(env.IPE_NOTIFY_PORT ?? 3010),
    notifyUrl: env.IPE_NOTIFY_URL,
    outboxPath: env.IPE_OUTBOX_PATH ?? ".ipe-data/door-outbox.sqlite",
    syncMode,
    syncPolicy: syncPolicyConfig(env),
    pollIntervalMs: 10000,
  };
}
