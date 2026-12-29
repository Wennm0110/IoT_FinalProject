import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDoorOutbox(filename, { destination, prepare, deliver, log }) {
  if (filename !== ":memory:") mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 2500;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS door_outbox (
      sequence INTEGER PRIMARY KEY,
      destination TEXT NOT NULL,
      resource_name TEXT NOT NULL,
      payload TEXT,
      deferred INTEGER NOT NULL,
      delivered_at INTEGER,
      UNIQUE (destination, resource_name)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS door_outbox_waiting ON door_outbox (destination, sequence)
      WHERE delivered_at IS NULL;
  `);

  const insert = db.prepare(`
    INSERT INTO door_outbox (destination, resource_name, payload, deferred) VALUES (?, ?, ?, ?)
    ON CONFLICT (destination, resource_name) DO NOTHING
  `);
  const next = db.prepare(`
    SELECT sequence, resource_name AS resourceName, payload FROM door_outbox
    WHERE destination = ? AND delivered_at IS NULL ORDER BY sequence LIMIT 1
  `);
  const defer = db.prepare(`
    UPDATE door_outbox SET deferred = 1 WHERE destination = ? AND delivered_at IS NULL AND deferred = 0
  `);
  const acknowledge = db.prepare(`
    UPDATE door_outbox SET delivered_at = ?, payload = NULL WHERE sequence = ? AND delivered_at IS NULL
  `);
  const counts = db.prepare(`
    SELECT COUNT(*) AS received,
      COUNT(*) FILTER (WHERE delivered_at IS NULL) AS pending,
      COUNT(*) FILTER (WHERE delivered_at IS NOT NULL AND deferred = 1) AS recovered
    FROM door_outbox WHERE destination = ?
  `);

  const listeners = new Set();
  let started = false;
  let closed = false;
  let available = false;
  let paused = false;
  let storageError = false;
  let failures = 0;
  let timer;
  let task;

  // Pending rows from the previous process will count as recovery when delivered.
  defer.run(destination);

  function publish() {
    for (const listener of listeners) listener();
  }

  function deferPending() {
    try {
      defer.run(destination);
    } catch (error) {
      storageError = true;
      log("outbox-storage-error", { error: error.message });
    }
  }

  function schedule(milliseconds) {
    if (!started || closed || (paused && available) || timer || task) return;
    timer = setTimeout(() => {
      timer = undefined;
      launch();
    }, milliseconds);
    timer.unref();
  }

  async function run(initial) {
    let row;
    try {
      if (!available) {
        await prepare();
        available = true;
        publish();
      }
      if (!initial) {
        while (!closed && !paused && (row = next.get(destination))) {
          const event = JSON.parse(row.payload);
          const created = await deliver(row.resourceName, event);
          const acknowledgedAt = Date.now();
          if (acknowledge.run(acknowledgedAt, row.sequence).changes && created) {
            log("door-event", { ...event, resourceName: row.resourceName, cseAckAt: new Date(acknowledgedAt).toISOString() });
          }
          publish();
        }
      }
      failures = 0;
    } catch (error) {
      available = false;
      failures += 1;
      deferPending();
      log("ipe-error", { queue: "door", resourceName: row?.resourceName, error: error.message });
      publish();
    }
  }

  function launch(initial = false) {
    task = run(initial).finally(() => {
      task = undefined;
      if (closed) return;
      if (!available) schedule(250 * 2 ** Math.min(failures - 1, 3));
      else if (!paused && next.get(destination)) schedule(0);
    });
    return task;
  }

  return {
    get available() { return available; },
    snapshot: () => ({ ...counts.get(destination), available, paused, storageError }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      started = true;
      return launch(true);
    },
    enqueue(resourceName, event) {
      if (closed) return;
      let added;
      try {
        added = insert.run(destination, resourceName, JSON.stringify(event), paused || failures > 0 ? 1 : 0).changes;
      } catch (error) {
        storageError = true;
        log("outbox-storage-error", { resourceName, error: error.message });
        publish();
        return;
      }
      if (added || storageError) {
        storageError = false;
        publish();
      }
      schedule(0);
    },
    async setPaused(value) {
      if (closed || paused === value) return;
      paused = value;
      if (!paused || available) {
        clearTimeout(timer);
        timer = undefined;
      }
      publish();
      if (paused) {
        await task;
        if (paused && !closed) deferPending();
      } else {
        schedule(0);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      await task;
      listeners.clear();
      db.close();
    },
  };
}
