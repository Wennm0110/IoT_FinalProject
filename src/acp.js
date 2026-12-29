// oneM2M access control (TS-0001 §9.6.2, TS-0004 accessControlOperations bitmask).
export const Permission = { CREATE: 1, RETRIEVE: 2, UPDATE: 4, DELETE: 8, NOTIFY: 16, DISCOVERY: 32, ALL: 63 };
const SUB = 23;
const CIN = 4;

// The IPE writes but never deletes: it gets everything except DELETE (55). It can still remove the subscriptions it
// created itself, because ACME lets the creator of a <subscription> manage it.
export const WRITER = Permission.ALL & ~Permission.DELETE;
// The care app is a reader and subscriber: RETRIEVE + DISCOVERY (34), plus CREATE limited by acod/chty.
// It gets no NOTIFY: notifications go to its own HTTP endpoint and need no privilege on these resources.
export const READER = Permission.RETRIEVE | Permission.DISCOVERY;

// Two policies, both maintained by the IPE:
//  - read:    device data and command results. The app may read and subscribe, nothing else.
//  - command: the requests container. The app may additionally create CINs there.
// selfPrivileges (pvs) name the IPE and the CSE administrator, so only they can change a policy and an administrator
// can always repair it.
export function carePolicies(ipeOrigin, appOrigin, adminOrigin) {
  const owner = () => ({ acor: [ipeOrigin], acop: WRITER });
  const appRead = () => ({ acor: [appOrigin], acop: READER });
  const appCreate = types => ({ acor: [appOrigin], acop: Permission.CREATE, acod: [{ chty: types }] });
  const selfPrivileges = () => ({ acr: [owner(), { acor: [adminOrigin], acop: Permission.ALL }] });
  return {
    read: {
      rn: "acp-care-read",
      pv: { acr: [owner(), appRead(), appCreate([SUB])] },
      pvs: selfPrivileges(),
    },
    command: {
      rn: "acp-care-command",
      pv: { acr: [owner(), appRead(), appCreate([CIN, SUB])] },
      pvs: selfPrivileges(),
    },
  };
}

const sameRules = (a, b) => JSON.stringify(a?.acr ?? []) === JSON.stringify(b?.acr ?? []);

// Create the ACPs under the IPE AE, or bring an existing one up to date (e.g. after the app origin changed).
// onChange(name) is told about every policy that was created or rewritten, for the audit log.
export async function ensurePolicies(cse, aePath, ipeOrigin, appOrigin, adminOrigin, onChange = () => {}) {
  const ids = {};
  for (const [key, policy] of Object.entries(carePolicies(ipeOrigin, appOrigin, adminOrigin))) {
    const { resource, created } = await cse.ensure(aePath, 1, "m2m:acp", policy);
    if (created) onChange(policy.rn, "created");
    else if (!sameRules(resource.pv, policy.pv) || !sameRules(resource.pvs, policy.pvs)) {
      await cse.update(`${aePath}/${policy.rn}`, "m2m:acp", { pv: policy.pv, pvs: policy.pvs });
      onChange(policy.rn, "updated");
    }
    ids[key] = resource.ri;
  }
  return ids;
}

const LIMITS = ["mni", "mbs", "mia"];

// Create a resource with acpi, or set acpi on one provisioned before access control existed.
// ACME requires acpi to be the only attribute in such an UPDATE, so container limits are updated separately.
export async function ensureWithAcp(cse, parent, resourceType, key, fields, acpi) {
  const result = await cse.ensure(parent, resourceType, key, { ...fields, acpi });
  if (result.created) return result;
  const path = `${parent}/${fields.rn}`;
  const current = result.resource.acpi ?? [];
  if (current.length !== acpi.length || current.some((id, index) => id !== acpi[index])) {
    await cse.update(path, key, { acpi });
  }
  const limits = Object.fromEntries(LIMITS.filter(name => fields[name] !== undefined && result.resource[name] !== fields[name])
    .map(name => [name, fields[name]]));
  if (Object.keys(limits).length) await cse.update(path, key, limits);
  return result;
}
