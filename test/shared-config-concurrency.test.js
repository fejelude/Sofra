import test from "node:test";
import assert from "node:assert/strict";
import { SharedConfigSync } from "../src/shared-config.js";
const create = () =>
  new SharedConfigSync({
    url: "https://example.com",
    token: "test",
    logger: { warn() {}, info() {} },
    welcomeStore: {},
    levelStore: {},
  });
test("tasks serialize within a guild and a failed task cannot poison the queue", async () => {
  const sync = create();
  const order = [];
  const first = sync.enqueue("a", async () => {
    await Promise.resolve();
    order.push(1);
    throw new Error("test");
  });
  const second = sync.enqueue("a", async () => order.push(2));
  await assert.rejects(first);
  await second;
  assert.deepEqual(order, [1, 2]);
});
test("seeding uses HSETNX and does not claim a raced dashboard value was applied", async () => {
  const sync = create();
  sync.snapshotSection = () => ({ enabled: false });
  let command;
  sync.command = async (value) => {
    command = value;
    return 0;
  };
  await sync.seedSection("1540617362477162506", "welcome");
  assert.equal(command[0], "HSETNX");
  assert.equal(sync.status.size, 0);
});
test("a competing remote edit blocks replacement of that section", async () => {
  const sync = create();
  let raw = "older";
  sync.command = async ([op, script, count, key, name, expected, value]) => {
    assert.equal(op, "EVAL");
    assert.match(script, /hget/);
    assert.equal(key, "sofra:guild:1540617362477162506:config");
    if (expected !== raw) return 0;
    raw = value;
    return 1;
  };
  assert.equal(await sync.compareWrite("1540617362477162506", "welcome", "stale", {}), 0);
  assert.equal(raw, "older");
  assert.equal(await sync.compareWrite("1540617362477162506", "welcome", "older", {}), 1);
});
