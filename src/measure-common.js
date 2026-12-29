import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export function summarize(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, mean: null, p95: null, max: null };
  return {
    n: sorted.length,
    mean: Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(1)),
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
    max: sorted.at(-1),
  };
}

export async function until(read, timeoutMs, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(stepMs);
  } while (Date.now() < deadline);
  return undefined;
}

export async function writeCsv(filename, columns, rows) {
  const cell = value => value === null || value === undefined ? "" : String(value);
  await writeFile(filename, `${[columns.join(","), ...rows.map(row => columns.map(column => cell(row[column])).join(","))].join("\n")}\n`);
  console.error(`CSV written to ${filename}`);
}

export async function contentCount(cse, path) {
  const container = await cse.get(`${path}?rcn=4`, "m2m:cnt");
  return (container["m2m:cin"] ?? []).length;
}
