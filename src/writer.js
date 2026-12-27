import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { snowflake } from "./studios.js";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Hold a separate OS-backed SQLite write lock for the process lifetime.
// On different disks, also require a permanent per-application Redis claim.
// No TTL or automatic takeover: a partitioned host must never become a standby.
export class Writer {
  constructor(path, shared) {
    this.path = path;
    this.shared = shared;
    this.nonce = randomUUID();
  }

  async acquire(applicationId) {
    if (!snowflake(applicationId)) throw new Error("Invalid application identity.");
    this.applicationId = applicationId;
    this.host = new DatabaseSync(join(tmpdir(), "sofra-" + applicationId + ".writer"));
    this.host.exec("BEGIN EXCLUSIVE");
    await mkdir(dirname(this.path), { recursive: true });
    this.lock = new DatabaseSync(this.path + ".writer");
    this.lock.exec("BEGIN EXCLUSIVE");
    if (!this.shared.enabled) return;
    const key = "sofra:writer:" + applicationId;
    if ((await this.shared.command(["SET", key, this.nonce, "NX"])) !== "OK") {
      throw new Error("Another process owns this application.");
    }
    this.key = key;
  }

  async bind(db) {
    db.prepare("INSERT OR IGNORE INTO storage_identity VALUES (1,?,?)").run(this.applicationId, randomUUID());
    const record = db.prepare("SELECT * FROM storage_identity WHERE singleton=1").get();
    if (record.application_id !== this.applicationId)
      throw new Error("Database belongs to another application.");
    if (!this.key) return;
    const key = "sofra:database:" + this.applicationId;
    await this.shared.command(["SET", key, record.instance_id, "NX"]);
    if ((await this.shared.command(["GET", key])) !== record.instance_id)
      throw new Error("Restore the authoritative database before starting this host.");
  }

  async verify() {
    if (this.key && (await this.shared.command(["GET", this.key])) !== this.nonce)
      throw new Error("Writer ownership lost.");
  }

  async release() {
    try {
      if (this.key)
        await this.shared.command([
          "EVAL",
          "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
          "1",
          this.key,
          this.nonce,
        ]);
    } finally {
      this.host?.close();
      this.lock?.close();
      this.lock = null;
    }
  }
}

export function claimEvent(db, guildId, event, now = Date.now()) {
  // Reserve before the first external effect. Never retry an ambiguous delivery.
  const { changes } = db.prepare("INSERT OR IGNORE INTO receipts VALUES (?,?,?)").run(guildId, event, now);
  return changes === 1;
}
