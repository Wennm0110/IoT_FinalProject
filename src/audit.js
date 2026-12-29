// Append-only audit trail: one JSON object per line (who, when, what), so key operations can be traced afterwards.
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export function auditLog(path, component) {
  if (!path) return { record: () => {}, flush: async () => {} };
  let chain = mkdir(dirname(path), { recursive: true }).catch(() => {});
  return {
    record(action, detail = {}) {
      const line = `${JSON.stringify({ at: new Date().toISOString(), component, action, ...detail })}\n`;
      chain = chain.then(() => appendFile(path, line)).catch(error => console.error(`audit log: ${error.message}`));
    },
    flush: () => chain,
  };
}
