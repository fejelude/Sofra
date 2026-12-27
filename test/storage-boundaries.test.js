import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LevelStore } from "../src/level/store.js";
import { SharedConfigSync } from "../src/shared-config.js";
import { Settings } from "../src/settings.js";
import { Writer, claimEvent } from "../src/writer.js";
import { studios } from "../src/studios.js";
import { copyConfig } from "../src/welcome/store.js";

const [A, B] = Object.keys(studios);
const id = "123456789012345678",
  channelId = "223456789012345678";
const logger = { info() {}, warn() {}, error() {} };

async function disk(t) {
  const dir = await mkdtemp(join(tmpdir(), "sofra-storage-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { dir, path: join(dir, "levels.sqlite") };
}

async function create(path = ":memory:") {
  const store = new LevelStore({ filePath: path, logger });
  await store.init();
  assert.equal(store.getHealth().ok, true);
  return store;
}
const config = (store) =>
  new Settings({
    shared: new SharedConfigSync({ levelStore: store }),
    legacy: { getGuildConfig: () => copyConfig() },
  });

test("v9 upgrade preserves local IDs, warning and ticket data with a restorable backup and independent numbering", async (t) => {
  const { dir, path } = await disk(t);
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA user_version=9;
    CREATE TABLE moderation_warnings (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL, moderator_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
      channel_id TEXT UNIQUE, control_message_id TEXT, creator_id TEXT NOT NULL, type TEXT NOT NULL,
      status TEXT NOT NULL, claimed_by TEXT, created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT);
    CREATE UNIQUE INDEX tickets_active_member_type_idx ON tickets(guild_id, creator_id, type) WHERE status IN ('open','pending');
    CREATE INDEX tickets_channel_idx ON tickets(guild_id,channel_id);
    CREATE INDEX moderation_warnings_member_idx ON moderation_warnings(guild_id,user_id,created_at DESC,id DESC);`);
  old.prepare("INSERT INTO moderation_warnings VALUES (82,?,?,?,'preserved',5)").run(A, id, id);
  old
    .prepare("INSERT INTO tickets VALUES (51,?,?,NULL,?,'bug','open',NULL,5,NULL,NULL)")
    .run(A, channelId, id);
  old.close();
  const store = await create(path);
  assert.equal(store.getTicketByChannel(A, channelId).id, 51);
  assert.equal(store.getWarnings(A, id).history[0].reason, "preserved");
  const ticket = store.createTicket({ guildId: B, creatorId: id, type: "bug" }).ticket;
  assert.equal(ticket.id, 1);
  assert.ok(store.activateTicket(B, ticket.id, channelId));
  assert.equal(store.getTicketByChannel(A, channelId).id, 51);
  assert.equal(store.createTicket({ guildId: A, creatorId: id, type: "other" }).ticket.id, 52);
  store.close();
  const again = await create(path);
  assert.equal(again.getTicketByChannel(B, channelId).id, 1);
  assert.equal(again.database.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  again.close();
  const backups = (await readdir(dir)).filter((f) => f.includes("before-v10") && f.endsWith(".sqlite"));
  assert.equal(backups.length, 1);
  const original = new DatabaseSync(join(dir, backups[0]), { readOnly: true });
  assert.equal(original.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(original.prepare("SELECT count(*) AS n FROM tickets").get().n, 1);
  original.close();
  const restored = await create(join(dir, backups[0]));
  assert.equal(restored.getTicketByChannel(A, channelId).id, 51);
  assert.equal(restored.getWarnings(A, id).history[0].reason, "preserved");
  restored.close();
});

test("ambiguous legacy records block migration without reassignment or schema bump", async (t) => {
  const { path } = await disk(t);
  const old = new DatabaseSync(path);
  old.exec("PRAGMA user_version=9; CREATE TABLE tickets (guild_id TEXT); INSERT INTO tickets VALUES(NULL)");
  old.close();
  const store = new LevelStore({ filePath: path, logger });
  await store.init();
  assert.equal(store.getHealth().ok, false);
  const db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(db.prepare("SELECT guild_id FROM tickets").get().guild_id, null);
  db.close();
});

test("identical users and events, independent XP, warnings, rewards and audit revisions after restart", async (t) => {
  const { path } = await disk(t);
  let store = await create(path);
  const settings = config(store);
  for (const guildId of [A, B]) {
    const before = settings.read(guildId, "levels");
    settings.save(
      guildId,
      "levels",
      before,
      {
        ...before.value,
        enabled: true,
        roleRewards: [{ roleId: channelId, requiredLevel: guildId === A ? 5 : 2 }],
      },
      id,
    );
    assert.equal(claimEvent(store.database, guildId, "interaction:" + id), true);
    store.addWarning({ guildId, userId: id, moderatorId: id, reason: guildId, createdAt: 2 });
    store.awardMessageXp({ guildId, userId: id, messageId: id, now: 1000, xp: guildId === A ? 15 : 25 });
  }
  store.close();
  store = await create(path);
  for (const guild of [A, B]) {
    assert.equal(claimEvent(store.database, guild, "interaction:" + id), false);
    assert.equal(store.getMemberStats(guild, id).xp, guild === A ? 15 : 25);
    assert.equal(store.getWarnings(guild, id).history[0].reason, guild);
    assert.equal(store.getWarnings(guild, id).history[0].id, 1);
    assert.equal(store.listRoleRewards(guild)[0].requiredLevel, guild === A ? 5 : 2);
    assert.equal(config(store).read(guild, "levels").revision, 1);
  }
  assert.throws(() => store.getConfig(Number(A)));
  store.close();
});

test("failed multi-table save rolls back both config and history", async (t) => {
  const store = await create();
  t.after(() => store.close());
  const settings = config(store);
  const before = settings.read(A, "levels");
  assert.throws(() =>
    settings.save(
      A,
      "levels",
      before,
      { ...before.value, enabled: true, roleRewards: [{ roleId: channelId, requiredLevel: -1 }] },
      id,
    ),
  );
  assert.deepEqual(settings.read(A, "levels"), before);
  assert.equal(settings.history(A, "levels").length, 0);
});

test("writer rejects a second process, detects lost ownership and refuses a different disk on handover", async (t) => {
  const { path } = await disk(t);
  const redis = new Map();
  const shared = {
    enabled: true,
    async command([op, k, v]) {
      if (op === "SET" && !redis.has(k)) {
        redis.set(k, v);
        return "OK";
      }
      if (op === "GET") return redis.get(k);
      return null;
    },
  };
  const writer = new Writer(path, shared);
  const localRival = new Writer(path + ".other", shared);
  const db = await create(),
    wrong = await create();
  try {
    await writer.acquire(id);
    await writer.bind(db.database);
    await assert.rejects(localRival.acquire(id), /locked/);
    redis.set(writer.key, "different writer");
    await assert.rejects(writer.verify(), /ownership/);
    await assert.rejects(writer.bind(wrong.database), /authoritative/);
  } finally {
    await localRival.release();
    await writer.release();
    db.close();
    wrong.close();
  }
  const remoteRival = new Writer(path, shared);
  await assert.rejects(remoteRival.acquire(id), /owns/);
  await remoteRival.release();
  assert.equal(redis.get("sofra:writer:" + id), "different writer");
});

test("remote changes stay staged, and a newer local save during a mirror write is retried on restart", async (t) => {
  const { path } = await disk(t);
  let store = await create(path);
  const remote = {};
  let duringWrite;
  function sync() {
    const settings = config(store);
    const shared = settings.shared;
    shared.readRemoteDocument = async () => ({ ...remote });
    shared.command = async ([op, ...args]) => {
      if (op === "HSETNX") {
        remote[args[1]] = args[2];
        return 1;
      }
      if (op === "EVAL") {
        if (remote[args[3]] !== args[4]) return 0;
        remote[args[3]] = args[5];
        duringWrite?.();
        return 1;
      }
    };
    return { settings, shared };
  }
  let { settings, shared } = sync();
  await shared.refresh(A);
  remote.automod = JSON.stringify({ ...JSON.parse(remote.automod), enabled: true });
  const change = (xpMin) => {
    const current = settings.read(A, "levels");
    settings.save(A, "levels", current, { ...current.value, xpMin }, id);
  };
  change(18);
  duringWrite = () => {
    duringWrite = null;
    change(19);
  };
  await shared.refresh(A);
  assert.equal(JSON.parse(remote.levels).xpMin, 18);
  store.close();
  store = await create(path);
  ({ settings, shared } = sync());
  await shared.refresh(A);
  assert.equal(JSON.parse(remote.levels).xpMin, 19);
  assert.equal(store.getAutomodConfig(A).enabled, false);
  assert.match(shared.status.get(A), /automod/);
  store.close();
});
