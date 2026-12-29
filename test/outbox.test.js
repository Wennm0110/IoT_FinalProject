import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openDoorOutbox } from "../src/door-outbox.js";

async function until(predicate) {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "Outbox made no progress");
    await delay(20);
  }
}

test("an unacknowledged write survives an offline restart and is reconciled once", async t => {
  const directory = await mkdtemp(join(tmpdir(), "care-outbox-test-"));
  const filename = join(directory, "events.sqlite");
  const events = new Map();
  const writes = [];
  let cseOnline = true;
  let outbox;
  t.after(async () => {
    await outbox?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const options = {
    destination: "care-ipe",
    prepare: async () => {
      if (!cseOnline) throw new Error("CSE unavailable");
    },
    deliver: async (name, event) => {
      if (!cseOnline) throw new Error("CSE unavailable");
      writes.push(name);
      if (events.has(name)) {
        assert.deepEqual(events.get(name), event);
        return false;
      }
      events.set(name, event);
      if (writes.length === 1) {
        cseOnline = false;
        throw new Error("CSE stored the event and its response was lost");
      }
      return true;
    },
    log: () => {},
  };

  outbox = openDoorOutbox(filename, options);
  await outbox.start();
  outbox.enqueue("ev-open", { closed: false, matterEpochMs: 1000 });
  outbox.enqueue("ev-close", { closed: true, matterEpochMs: 1150 });
  await until(() => !outbox.available);
  assert.equal(outbox.snapshot().pending, 2);
  await outbox.close();

  outbox = openDoorOutbox(filename, options);
  await outbox.start();
  assert.equal(outbox.snapshot().pending, 2);
  outbox.enqueue("ev-open", { closed: false, matterEpochMs: 1000 });
  assert.equal(outbox.snapshot().received, 2);
  cseOnline = true;
  await until(() => outbox.snapshot().pending === 0);
  assert.equal(outbox.snapshot().recovered, 2);
  assert.deepEqual(writes, ["ev-open", "ev-open", "ev-close"]);
  assert.deepEqual([...events.values()], [
    { closed: false, matterEpochMs: 1000 }, { closed: true, matterEpochMs: 1150 },
  ]);
});
