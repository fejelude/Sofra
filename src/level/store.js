import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_XP_MAX,
  DEFAULT_XP_MIN,
  MAX_TOTAL_XP,
} from "./math.js";

export const SCHEMA_VERSION = 10;
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;
const MAX_WARNING_HISTORY_PER_MEMBER = 25;

function defaultConfig(guildId) {
  return Object.freeze({
    guildId,
    enabled: false,
    notificationChannelId: null,
    xpMin: DEFAULT_XP_MIN,
    xpMax: DEFAULT_XP_MAX,
    cooldownSeconds: DEFAULT_COOLDOWN_SECONDS,
  });
}

function mapConfig(row, guildId) {
  if (!row) {
    return defaultConfig(guildId);
  }

  return Object.freeze({
    guildId,
    enabled: row.enabled === 1,
    notificationChannelId: row.notification_channel_id ?? null,
    xpMin: row.xp_min,
    xpMax: row.xp_max,
    cooldownSeconds: row.cooldown_seconds,
  });
}

function mapAutoRoleConfig(row, guildId) {
  return Object.freeze({
    guildId,
    enabled: row?.enabled === 1,
    roleId: row?.role_id ?? null,
  });
}

function mapAiConfig(row, guildId) {
  return Object.freeze({
    guildId,
    channelId: row?.channel_id ?? null,
  });
}

function mapModLogConfig(row, guildId) {
  return Object.freeze({
    guildId,
    enabled: row?.enabled === 1,
    channelId: row?.channel_id ?? null,
  });
}

function mapBoosterConfig(row, guildId) {
  return Object.freeze({
    guildId,
    enabled: row?.enabled === 1,
    roleId: row?.role_id ?? null,
    channelId: row?.channel_id ?? null,
  });
}

function mapTicketConfig(row, guildId, roleIds = []) {
  return Object.freeze({
    guildId,
    panelChannelId: row?.panel_channel_id ?? null,
    panelMessageId: row?.panel_message_id ?? null,
    categoryId: row?.category_id ?? null,
    staffRoleIds: Object.freeze([...roleIds]),
  });
}

function mapTicket(row) {
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    guildId: row.guild_id,
    channelId: row.channel_id ?? null,
    controlMessageId: row.control_message_id ?? null,
    creatorId: row.creator_id,
    type: row.type,
    status: row.status,
    claimedBy: row.claimed_by ?? null,
    createdAt: row.created_at,
    closedAt: row.closed_at ?? null,
    closedBy: row.closed_by ?? null,
  });
}

function validateSnowflake(value, label) {
  if (typeof value !== "string" || !SNOWFLAKE_PATTERN.test(value)) {
    throw new Error(`${label} must be a valid Discord ID.`);
  }
}

function validateInteger(value, minimum, maximum, label) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
}

export class LevelStore {
  constructor({ filePath, logger }) {
    this.filePath = filePath;
    this.logger = logger;
    this.database = null;
    this.statements = null;
    this.automodCache = new Map();
    this.health = Object.freeze({
      ok: false,
      message: "Level storage has not been initialized.",
    });
  }

  async init() {
    let openedDatabase = null;

    try {
      if (this.filePath !== ":memory:") {
        await mkdir(dirname(this.filePath), { recursive: true });
      }

      const { DatabaseSync, backup } = await import("node:sqlite");
      const database = new DatabaseSync(this.filePath, { timeout: 3_000 });
      openedDatabase = database;

      database.exec("PRAGMA foreign_keys = ON");
      database.exec("PRAGMA journal_mode = WAL");
      database.exec("PRAGMA synchronous = FULL");
      database.exec("PRAGMA busy_timeout = 3000");
      database.exec("PRAGMA wal_autocheckpoint = 100");
      database.exec("PRAGMA journal_size_limit = 1048576");
      database.exec("PRAGMA temp_store = MEMORY");

      const version = database.prepare("PRAGMA user_version").get().user_version;
      if (version > SCHEMA_VERSION) {
        throw new Error(
          `Level database schema ${version} is newer than supported schema ${SCHEMA_VERSION}.`,
        );
      }

      const existing = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      if (version < SCHEMA_VERSION && existing.length) {
        // A consistent pre-image includes committed WAL pages. Never guess ownership.
        if (this.filePath !== ":memory:") await backup(database, this.filePath + ".before-v10-" + Date.now() + ".sqlite");
        for (const { name } of existing) {
          if (name === "storage_identity") continue; // Singleton application binding, no guild records.
          if (!/^[a-z_]+$/.test(name) ||
              database.prepare("SELECT 1 FROM " + name + " WHERE typeof(guild_id)!='text' OR length(guild_id) NOT BETWEEN 17 AND 20 OR guild_id GLOB '*[^0-9]*' OR guild_id LIKE '0%' LIMIT 1").get()) {
            throw new Error("Ambiguous legacy storage. Review the backup before migrating.");
          }
        }
      }
      database.exec("BEGIN IMMEDIATE");
      const rebuild = ["tickets", "moderation_warnings"].filter(name =>
        version < SCHEMA_VERSION && existing.some(row => row.name === name));
      for (const name of rebuild) {
        database.exec("ALTER TABLE " + name + " RENAME TO legacy_" + name);
      }
      if (rebuild.includes("tickets")) database.exec("DROP INDEX IF EXISTS tickets_active_member_type_idx; DROP INDEX IF EXISTS tickets_channel_idx");
      if (rebuild.includes("moderation_warnings")) database.exec("DROP INDEX IF EXISTS moderation_warnings_member_idx");
      database.exec(`
        CREATE TABLE IF NOT EXISTS level_guild_config (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          notification_channel_id TEXT,
          xp_min INTEGER NOT NULL DEFAULT ${DEFAULT_XP_MIN} CHECK (xp_min BETWEEN 1 AND 100),
          xp_max INTEGER NOT NULL DEFAULT ${DEFAULT_XP_MAX} CHECK (xp_max BETWEEN 1 AND 100),
          cooldown_seconds INTEGER NOT NULL DEFAULT ${DEFAULT_COOLDOWN_SECONDS}
            CHECK (cooldown_seconds BETWEEN 15 AND 3600),
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS level_members (
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          xp INTEGER NOT NULL DEFAULT 0 CHECK (xp >= 0),
          awarded_messages INTEGER NOT NULL DEFAULT 0 CHECK (awarded_messages >= 0),
          last_awarded_at INTEGER NOT NULL DEFAULT 0,
          last_message_id TEXT,
          PRIMARY KEY (guild_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS level_members_rank_idx
          ON level_members (guild_id, xp DESC, user_id ASC);

        CREATE TABLE IF NOT EXISTS level_role_rewards (
          guild_id TEXT NOT NULL,
          role_id TEXT NOT NULL,
          required_level INTEGER NOT NULL CHECK (required_level BETWEEN 1 AND 1000),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, role_id)
        );

        CREATE INDEX IF NOT EXISTS level_role_rewards_level_idx
          ON level_role_rewards (guild_id, required_level ASC, role_id ASC);

        CREATE TABLE IF NOT EXISTS auto_role_config (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          role_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_chat_config (
          guild_id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS moderation_warning_totals (
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS moderation_warnings (
          id INTEGER NOT NULL,
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          moderator_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, id)
        );

        CREATE INDEX IF NOT EXISTS moderation_warnings_member_idx
          ON moderation_warnings (guild_id, user_id, created_at DESC, id DESC);

        CREATE TABLE IF NOT EXISTS channel_lockdowns (
          guild_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          previous_send_messages INTEGER CHECK (
            previous_send_messages IS NULL OR previous_send_messages IN (0, 1)
          ),
          previous_send_messages_in_threads INTEGER CHECK (
            previous_send_messages_in_threads IS NULL OR
            previous_send_messages_in_threads IN (0, 1)
          ),
          locked_by TEXT NOT NULL,
          locked_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, channel_id)
        );

        CREATE TABLE IF NOT EXISTS moderation_log_config (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          channel_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS booster_config (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          role_id TEXT,
          channel_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ticket_config (
          guild_id TEXT PRIMARY KEY,
          panel_channel_id TEXT,
          panel_message_id TEXT,
          category_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ticket_staff_roles (
          guild_id TEXT NOT NULL,
          role_id TEXT NOT NULL,
          PRIMARY KEY (guild_id, role_id)
        );
        CREATE TABLE IF NOT EXISTS ticket_options (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL,
          bug INTEGER NOT NULL,
          report INTEGER NOT NULL,
          other INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tickets (
          id INTEGER NOT NULL,
          guild_id TEXT NOT NULL,
          channel_id TEXT,
          control_message_id TEXT,
          creator_id TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('bug', 'report', 'other')),
          status TEXT NOT NULL CHECK (status IN ('pending', 'open', 'closed', 'deleted')),
          claimed_by TEXT,
          created_at INTEGER NOT NULL,
          closed_at INTEGER,
          closed_by TEXT,
          PRIMARY KEY (guild_id, id),
          UNIQUE (guild_id, channel_id)
        );

        CREATE UNIQUE INDEX IF NOT EXISTS tickets_active_member_type_idx
          ON tickets (guild_id, creator_id, type)
          WHERE status IN ('pending', 'open');

        CREATE INDEX IF NOT EXISTS tickets_channel_idx
          ON tickets (guild_id, channel_id);

        CREATE TABLE IF NOT EXISTS automod_config (
          guild_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
          mild_action TEXT NOT NULL DEFAULT 'allow' CHECK (mild_action IN ('allow','warn','delete')),
          links_enabled INTEGER NOT NULL DEFAULT 0 CHECK (links_enabled IN (0, 1)),
          invites_enabled INTEGER NOT NULL DEFAULT 1 CHECK (invites_enabled IN (0, 1)),
          warning_cooldown_seconds INTEGER NOT NULL DEFAULT 30,
          escalation_threshold INTEGER NOT NULL DEFAULT 4,
          timeout_minutes INTEGER NOT NULL DEFAULT 10,
          strikes_enabled INTEGER NOT NULL DEFAULT 1 CHECK (strikes_enabled IN (0, 1)),
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS automod_roles (
          guild_id TEXT NOT NULL, role_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('bypass','manager','link','invite')),
          PRIMARY KEY (guild_id, role_id, kind)
        );
        CREATE TABLE IF NOT EXISTS automod_safety (
          guild_id TEXT PRIMARY KEY,
          dry_run INTEGER NOT NULL DEFAULT 0,
          spam_enabled INTEGER NOT NULL DEFAULT 0,
          message_limit INTEGER NOT NULL DEFAULT 7,
          mention_limit INTEGER NOT NULL DEFAULT 6
        );
        CREATE TABLE IF NOT EXISTS automod_channels (
          guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('exempt','relaxed')),
          PRIMARY KEY (guild_id, channel_id)
        );
        CREATE TABLE IF NOT EXISTS automod_words (
          guild_id TEXT NOT NULL, word TEXT NOT NULL,
          tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 3),
          PRIMARY KEY (guild_id, word)
        );
        CREATE TABLE IF NOT EXISTS automod_category_settings (
          guild_id TEXT NOT NULL, category TEXT NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)), action TEXT NOT NULL,
          PRIMARY KEY (guild_id, category)
        );
        CREATE TABLE IF NOT EXISTS automod_rules (
          guild_id TEXT NOT NULL, term TEXT NOT NULL, category TEXT NOT NULL,
          severity INTEGER NOT NULL CHECK (severity BETWEEN 0 AND 4),
          action_override TEXT, normalized INTEGER NOT NULL DEFAULT 1 CHECK (normalized IN (0, 1)),
          PRIMARY KEY (guild_id, term)
        );
      `);

      for (const name of rebuild) {
        const columns = database.prepare("PRAGMA table_info(" + name + ")").all().map(row => row.name).join(",");
        const previous = database.prepare("PRAGMA table_info(legacy_" + name + ")").all();
        if (previous.length !== columns.split(",").length || previous.some(col => !columns.split(",").includes(col.name))) {
          throw new Error("Unexpected legacy columns.");
        }
        database.exec("INSERT INTO " + name + " (" + columns + ") SELECT " + columns + " FROM legacy_" + name);
        database.exec("DROP TABLE legacy_" + name);
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS storage_identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), application_id TEXT NOT NULL,
          instance_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS studio_config (
          guild_id TEXT NOT NULL, section TEXT NOT NULL, revision INTEGER NOT NULL,
          document TEXT NOT NULL, PRIMARY KEY (guild_id, section)
        );
        CREATE TABLE IF NOT EXISTS config_history (
          guild_id TEXT NOT NULL, section TEXT NOT NULL, revision INTEGER NOT NULL,
          actor_id TEXT NOT NULL, changed_at INTEGER NOT NULL, previous TEXT NOT NULL,
          PRIMARY KEY (guild_id, section, revision)
        );
        CREATE TABLE IF NOT EXISTS pending_roles (
          guild_id TEXT NOT NULL, user_id TEXT NOT NULL, joined_at INTEGER NOT NULL,
          role_id TEXT NOT NULL, PRIMARY KEY (guild_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS pending_roles_joined ON pending_roles(joined_at);
        CREATE TABLE IF NOT EXISTS receipts (
          guild_id TEXT NOT NULL, event TEXT NOT NULL, recorded INTEGER NOT NULL,
          PRIMARY KEY (guild_id, event)
        );
        CREATE INDEX IF NOT EXISTS receipts_recorded ON receipts(recorded);
        CREATE TABLE IF NOT EXISTS dashboard_base (
          guild_id TEXT NOT NULL, section TEXT NOT NULL, document TEXT NOT NULL,
          PRIMARY KEY (guild_id, section)
        );
      `);
      if (version < SCHEMA_VERSION) {
        database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }

      this.database = database;
      this.prepareStatements();
      database.exec("COMMIT");
      openedDatabase = null;
      this.health = Object.freeze({
        ok: true,
        message: "Level database is ready.",
      });
    } catch (error) {
      try {
        (openedDatabase ?? this.database)?.close();
      } catch {
        // The original initialization failure is more useful than a close failure.
      }

      this.database = null;
      this.statements = null;
      this.health = Object.freeze({
        ok: false,
        message: "Level storage is unavailable. Check the Wispbyte console.",
      });
      this.logger.error(
        "LEVEL_STORE_INIT_FAILED",
        "The level database could not be initialized; welcome features remain available.",
        error,
        { filePath: this.filePath },
      );
    }
  }

  prepareStatements() {
    this.statements = Object.freeze({
      getConfig: this.database.prepare(`
        SELECT enabled, notification_channel_id, xp_min, xp_max, cooldown_seconds
        FROM level_guild_config
        WHERE guild_id = ?
      `),
      setEnabled: this.database.prepare(`
        INSERT INTO level_guild_config (guild_id, enabled, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `),
      setChannel: this.database.prepare(`
        INSERT INTO level_guild_config (guild_id, notification_channel_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          notification_channel_id = excluded.notification_channel_id,
          updated_at = excluded.updated_at
      `),
      setSettings: this.database.prepare(`
        INSERT INTO level_guild_config (
          guild_id,
          xp_min,
          xp_max,
          cooldown_seconds,
          updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          xp_min = excluded.xp_min,
          xp_max = excluded.xp_max,
          cooldown_seconds = excluded.cooldown_seconds,
          updated_at = excluded.updated_at
      `),
      getMember: this.database.prepare(`
        SELECT xp, awarded_messages, last_awarded_at, last_message_id
        FROM level_members
        WHERE guild_id = ? AND user_id = ?
      `),
      saveMember: this.database.prepare(`
        INSERT INTO level_members (
          guild_id,
          user_id,
          xp,
          awarded_messages,
          last_awarded_at,
          last_message_id
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
          xp = excluded.xp,
          awarded_messages = excluded.awarded_messages,
          last_awarded_at = excluded.last_awarded_at,
          last_message_id = excluded.last_message_id
      `),
      leaderboard: this.database.prepare(`
        SELECT user_id, xp, awarded_messages
        FROM level_members
        WHERE guild_id = ? AND xp > 0
        ORDER BY xp DESC, user_id ASC
        LIMIT ? OFFSET ?
      `),
      rankedMemberCount: this.database.prepare(`
        SELECT COUNT(*) AS count
        FROM level_members
        WHERE guild_id = ? AND xp > 0
      `),
      rankForMember: this.database.prepare(`
        SELECT 1 + COUNT(*) AS rank
        FROM level_members
        WHERE guild_id = ?
          AND xp > 0
          AND (xp > ? OR (xp = ? AND user_id < ?))
      `),
      listRewards: this.database.prepare(`
        SELECT role_id, required_level
        FROM level_role_rewards
        WHERE guild_id = ?
        ORDER BY required_level ASC, role_id ASC
      `),
      upsertReward: this.database.prepare(`
        INSERT INTO level_role_rewards (guild_id, role_id, required_level, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(guild_id, role_id) DO UPDATE SET
          required_level = excluded.required_level
      `),
      removeReward: this.database.prepare(`
        DELETE FROM level_role_rewards
        WHERE guild_id = ? AND role_id = ?
      `),
      queueRole: this.database.prepare(`
        INSERT INTO pending_roles (guild_id, user_id, joined_at, role_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
          joined_at = excluded.joined_at, role_id = excluded.role_id
        WHERE excluded.joined_at > pending_roles.joined_at
      `),
      pendingRole: this.database.prepare(
        "SELECT joined_at, role_id FROM pending_roles WHERE guild_id=? AND user_id=?"
      ),
      finishRole: this.database.prepare(
        "DELETE FROM pending_roles WHERE guild_id=? AND user_id=? AND joined_at=? AND role_id=?"
      ),
      getAutoRole: this.database.prepare(`
        SELECT enabled, role_id
        FROM auto_role_config
        WHERE guild_id = ?
      `),
      getAiConfig: this.database.prepare(`
        SELECT channel_id FROM ai_chat_config WHERE guild_id = ?
      `),
      setAiChannel: this.database.prepare(`
        INSERT INTO ai_chat_config (guild_id, channel_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          channel_id = excluded.channel_id,
          updated_at = excluded.updated_at
      `),
      clearAiChannel: this.database.prepare(`
        DELETE FROM ai_chat_config WHERE guild_id = ?
      `),
      setAutoRole: this.database.prepare(`
        INSERT INTO auto_role_config (guild_id, role_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = 0,
          role_id = excluded.role_id,
          updated_at = excluded.updated_at
      `),
      setAutoRoleEnabled: this.database.prepare(`
        INSERT INTO auto_role_config (guild_id, enabled, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `),
      clearAutoRole: this.database.prepare(`
        INSERT INTO auto_role_config (guild_id, enabled, role_id, updated_at)
        VALUES (?, 0, NULL, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = 0,
          role_id = NULL,
          updated_at = excluded.updated_at
      `),
      incrementWarningTotal: this.database.prepare(`
        INSERT INTO moderation_warning_totals (
          guild_id,
          user_id,
          total,
          updated_at
        ) VALUES (?, ?, 1, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
          total = total + 1,
          updated_at = excluded.updated_at
        RETURNING total
      `),
      insertWarning: this.database.prepare(`
        INSERT INTO moderation_warnings (
          id, guild_id,
          user_id,
          moderator_id,
          reason,
          created_at
        ) SELECT COALESCE(MAX(id),0)+1, ?, ?, ?, ?, ? FROM moderation_warnings WHERE guild_id=?
      `),
      pruneWarningHistory: this.database.prepare(`
        DELETE FROM moderation_warnings
        WHERE guild_id = ? AND user_id = ? AND id NOT IN (
          SELECT id
          FROM moderation_warnings
          WHERE guild_id = ? AND user_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ${MAX_WARNING_HISTORY_PER_MEMBER}
        )
      `),
      getWarningTotal: this.database.prepare(`
        SELECT total
        FROM moderation_warning_totals
        WHERE guild_id = ? AND user_id = ?
      `),
      getRecentWarnings: this.database.prepare(`
        SELECT id, moderator_id, reason, created_at
        FROM moderation_warnings
        WHERE guild_id = ? AND user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `),
      getLockdown: this.database.prepare(`
        SELECT
          previous_send_messages,
          previous_send_messages_in_threads,
          locked_by,
          locked_at
        FROM channel_lockdowns
        WHERE guild_id = ? AND channel_id = ?
      `),
      saveLockdown: this.database.prepare(`
        INSERT INTO channel_lockdowns (
          guild_id,
          channel_id,
          previous_send_messages,
          previous_send_messages_in_threads,
          locked_by,
          locked_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, channel_id) DO NOTHING
      `),
      removeLockdown: this.database.prepare(`
        DELETE FROM channel_lockdowns
        WHERE guild_id = ? AND channel_id = ?
      `),
      getModLogConfig: this.database.prepare(`
        SELECT enabled, channel_id
        FROM moderation_log_config
        WHERE guild_id = ?
      `),
      setModLogChannel: this.database.prepare(`
        INSERT INTO moderation_log_config (guild_id, channel_id, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          channel_id = excluded.channel_id,
          updated_at = excluded.updated_at
      `),
      setModLogEnabled: this.database.prepare(`
        INSERT INTO moderation_log_config (guild_id, enabled, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `),
      clearModLogChannel: this.database.prepare(`
        INSERT INTO moderation_log_config (guild_id, enabled, channel_id, updated_at)
        VALUES (?, 0, NULL, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = 0,
          channel_id = NULL,
          updated_at = excluded.updated_at
      `),
      getBoosterConfig: this.database.prepare(`
        SELECT enabled, role_id, channel_id
        FROM booster_config
        WHERE guild_id = ?
      `),
      setBoosterConfig: this.database.prepare(`
        INSERT INTO booster_config (guild_id, enabled, role_id, channel_id, updated_at)
        VALUES (?, 0, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = 0,
          role_id = excluded.role_id,
          channel_id = excluded.channel_id,
          updated_at = excluded.updated_at
      `),
      setBoosterEnabled: this.database.prepare(`
        INSERT INTO booster_config (guild_id, enabled, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `),
      clearBoosterRole: this.database.prepare(`
        UPDATE booster_config SET enabled = 0, role_id = NULL, updated_at = ?
        WHERE guild_id = ?
      `),
      clearBoosterChannel: this.database.prepare(`
        UPDATE booster_config SET enabled = 0, channel_id = NULL, updated_at = ?
        WHERE guild_id = ?
      `),
      getTicketConfig: this.database.prepare(`
        SELECT panel_channel_id, panel_message_id, category_id
        FROM ticket_config
        WHERE guild_id = ?
      `),
      listTicketStaffRoles: this.database.prepare(`
        SELECT role_id
        FROM ticket_staff_roles
        WHERE guild_id = ?
        ORDER BY role_id ASC
      `),
      setTicketConfig: this.database.prepare(`
        INSERT INTO ticket_config (
          guild_id, panel_channel_id, panel_message_id, category_id, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET
          panel_channel_id = excluded.panel_channel_id,
          panel_message_id = excluded.panel_message_id,
          category_id = excluded.category_id,
          updated_at = excluded.updated_at
      `),
      clearTicketStaffRoles: this.database.prepare(`
        DELETE FROM ticket_staff_roles WHERE guild_id = ?
      `),
      addTicketStaffRole: this.database.prepare(`
        INSERT INTO ticket_staff_roles (guild_id, role_id)
        VALUES (?, ?)
      `),
      createTicket: this.database.prepare(`
        INSERT INTO tickets (id, guild_id, creator_id, type, status, created_at)
        SELECT COALESCE(MAX(id),0)+1, ?, ?, ?, 'pending', ? FROM tickets WHERE guild_id=?
        RETURNING *
      `),
      activateTicket: this.database.prepare(`
        UPDATE tickets
        SET channel_id = ?, status = 'open'
        WHERE id = ? AND guild_id = ? AND status = 'pending'
        RETURNING *
      `),
      setTicketControlMessage: this.database.prepare(`
        UPDATE tickets
        SET control_message_id = ?
        WHERE id = ? AND guild_id = ?
        RETURNING *
      `),
      getTicketByChannel: this.database.prepare(`
        SELECT * FROM tickets WHERE guild_id = ? AND channel_id = ?
      `),
      getActiveTicket: this.database.prepare(`
        SELECT * FROM tickets
        WHERE guild_id = ? AND creator_id = ? AND type = ?
          AND status IN ('pending', 'open')
        LIMIT 1
      `),
      claimTicket: this.database.prepare(`
        UPDATE tickets
        SET claimed_by = ?
        WHERE id = ? AND guild_id = ? AND claimed_by IS NULL AND status IN ('open', 'closed')
        RETURNING *
      `),
      closeTicket: this.database.prepare(`
        UPDATE tickets
        SET status = 'closed', closed_at = ?, closed_by = ?
        WHERE id = ? AND guild_id = ? AND status = 'open'
        RETURNING *
      `),
      reopenTicket: this.database.prepare(`
        UPDATE tickets
        SET status = 'open', closed_at = NULL, closed_by = NULL
        WHERE id = ? AND guild_id = ? AND status = 'closed'
          AND NOT EXISTS (
            SELECT 1 FROM tickets active
            WHERE active.guild_id = tickets.guild_id
              AND active.creator_id = tickets.creator_id
              AND active.type = tickets.type
              AND active.status IN ('pending', 'open')
          )
        RETURNING *
      `),
      deleteTicket: this.database.prepare(`
        UPDATE tickets
        SET status = 'deleted'
        WHERE id = ? AND guild_id = ? AND status != 'deleted'
        RETURNING *
      `),
    });
  }

  assertReady() {
    if (!this.database || !this.statements) {
      throw new Error("The level database is unavailable.");
    }
  }

  getHealth() {
    return this.health;
  }

  getConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return mapConfig(this.statements.getConfig.get(guildId), guildId);
  }

  setEnabled(guildId, enabled) {
    validateSnowflake(guildId, "Guild ID");
    if (typeof enabled !== "boolean") {
      throw new Error("Enabled state must be true or false.");
    }
    this.assertReady();
    this.statements.setEnabled.run(guildId, enabled ? 1 : 0, Date.now());
    return this.getConfig(guildId);
  }

  setNotificationChannel(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    if (channelId !== null) {
      validateSnowflake(channelId, "Channel ID");
    }
    this.assertReady();
    this.statements.setChannel.run(guildId, channelId, Date.now());
    return this.getConfig(guildId);
  }

  setSettings(guildId, { xpMin, xpMax, cooldownSeconds }) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(xpMin, 1, 100, "Minimum XP");
    validateInteger(xpMax, 1, 100, "Maximum XP");
    validateInteger(cooldownSeconds, 15, 3_600, "Cooldown");
    if (xpMin > xpMax) {
      throw new Error("Minimum XP cannot be greater than maximum XP.");
    }
    this.assertReady();
    this.statements.setSettings.run(
      guildId,
      xpMin,
      xpMax,
      cooldownSeconds,
      Date.now(),
    );
    return this.getConfig(guildId);
  }

  awardMessageXp({ guildId, userId, messageId, now, xp }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(userId, "User ID");
    validateSnowflake(messageId, "Message ID");
    validateInteger(now, 0, Number.MAX_SAFE_INTEGER, "Award timestamp");
    // Base awards are capped at 100; the fixed 1.5x Server Booster bonus can
    // legitimately raise one eligible award to 150 XP.
    validateInteger(xp, 1, 150, "XP award");
    this.assertReady();

    const config = this.getConfig(guildId);
    if (!config.enabled) {
      return Object.freeze({ awarded: false, reason: "disabled", config });
    }

    this.database.exec("BEGIN IMMEDIATE");

    try {
      const existing = this.statements.getMember.get(guildId, userId);
      if (existing?.last_message_id === messageId) {
        this.database.exec("ROLLBACK");
        return Object.freeze({ awarded: false, reason: "duplicate", config });
      }

      const lastAwardedAt = existing?.last_awarded_at ?? 0;
      const nextEligibleAt = lastAwardedAt + config.cooldownSeconds * 1_000;
      if (lastAwardedAt > 0 && now < nextEligibleAt) {
        this.database.exec("ROLLBACK");
        return Object.freeze({
          awarded: false,
          reason: "cooldown",
          nextEligibleAt,
          config,
        });
      }

      const previousXp = existing?.xp ?? 0;
      const newXp = Math.min(MAX_TOTAL_XP, previousXp + xp);
      const awardedXp = newXp - previousXp;
      const awardedMessages = (existing?.awarded_messages ?? 0) + 1;

      this.statements.saveMember.run(
        guildId,
        userId,
        newXp,
        awardedMessages,
        now,
        messageId,
      );
      this.database.exec("COMMIT");

      return Object.freeze({
        awarded: true,
        reason: "awarded",
        previousXp,
        newXp,
        awardedXp,
        awardedMessages,
        config,
      });
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec("ROLLBACK");
      }
      throw error;
    }
  }

  getMemberStats(guildId, userId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(userId, "User ID");
    this.assertReady();

    const member = this.statements.getMember.get(guildId, userId);
    if (!member || member.xp <= 0) {
      return Object.freeze({
        userId,
        xp: 0,
        awardedMessages: 0,
        rank: null,
      });
    }

    const rank = this.statements.rankForMember.get(
      guildId,
      member.xp,
      member.xp,
      userId,
    ).rank;

    return Object.freeze({
      userId,
      xp: member.xp,
      awardedMessages: member.awarded_messages,
      rank,
    });
  }

  getLeaderboard(guildId, { limit = 10, offset = 0 } = {}) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(limit, 1, 100, "Leaderboard limit");
    validateInteger(offset, 0, 100_000, "Leaderboard offset");
    this.assertReady();

    const rows = this.statements.leaderboard.all(guildId, limit, offset);
    const total = this.statements.rankedMemberCount.get(guildId).count;

    return Object.freeze({
      total,
      rows: Object.freeze(
        rows.map((row, index) =>
          Object.freeze({
            rank: offset + index + 1,
            userId: row.user_id,
            xp: row.xp,
            awardedMessages: row.awarded_messages,
          }),
        ),
      ),
    });
  }

  setRoleReward(guildId, roleId, requiredLevel) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(roleId, "Role ID");
    validateInteger(requiredLevel, 1, 1_000, "Required level");
    this.assertReady();
    this.statements.upsertReward.run(guildId, roleId, requiredLevel, Date.now());
    return this.listRoleRewards(guildId);
  }

  removeRoleReward(guildId, roleId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(roleId, "Role ID");
    this.assertReady();
    return this.statements.removeReward.run(guildId, roleId).changes > 0;
  }

  listRoleRewards(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return Object.freeze(
      this.statements.listRewards.all(guildId).map((row) =>
        Object.freeze({
          roleId: row.role_id,
          requiredLevel: row.required_level,
        }),
      ),
    );
  }

  getAutomodConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    const cached = this.automodCache.get(guildId);
    if (cached) return cached;
    const row = this.database.prepare("SELECT * FROM automod_config WHERE guild_id = ?").get(guildId);
    const safety = this.database.prepare("SELECT * FROM automod_safety WHERE guild_id = ?").get(guildId);
    const roles = this.database.prepare("SELECT role_id, kind FROM automod_roles WHERE guild_id = ?").all(guildId);
    const channels = this.database.prepare("SELECT channel_id, mode FROM automod_channels WHERE guild_id = ?").all(guildId);
    const legacyWords = this.database.prepare("SELECT word, tier FROM automod_words WHERE guild_id = ?").all(guildId);
    const rules = this.database.prepare("SELECT term, category, severity, action_override, normalized FROM automod_rules WHERE guild_id = ?").all(guildId);
    const categoryRows = this.database.prepare("SELECT category, enabled, action FROM automod_category_settings WHERE guild_id = ?").all(guildId);
    const value = Object.freeze({
      guildId, enabled: row?.enabled === 1, mildAction: row?.mild_action ?? "allow",
      dryRun: safety?.dry_run === 1, spamEnabled: safety?.spam_enabled === 1,
      messageLimit: safety?.message_limit ?? 7, mentionLimit: safety?.mention_limit ?? 6,
      linksEnabled: row?.links_enabled === 1, invitesEnabled: row ? row.invites_enabled === 1 : true,
      warningCooldownSeconds: row?.warning_cooldown_seconds ?? 30,
      escalationThreshold: row?.escalation_threshold ?? 4, timeoutMinutes: row?.timeout_minutes ?? 10,
      strikesEnabled: row ? row.strikes_enabled === 1 : true,
      roles: Object.freeze(roles.map((item) => Object.freeze({ roleId: item.role_id, kind: item.kind }))),
      channels: Object.freeze(channels.map((item) => Object.freeze({ channelId: item.channel_id, mode: item.mode }))),
      categories: Object.freeze(Object.fromEntries(categoryRows.map((item) => [item.category, Object.freeze({ enabled: item.enabled === 1, action: item.action })]))),
      words: Object.freeze([...legacyWords.map((item) => Object.freeze({ word: item.word, tier: item.tier })), ...rules.map((item) => Object.freeze({ word: item.term, term: item.term, category: item.category, severity: item.severity, actionOverride: item.action_override, normalized: item.normalized === 1 }))]),
    });
    this.automodCache.set(guildId,value);
    return value;
  }

  setAutomodConfig(guildId, changes) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady();
    const current = this.getAutomodConfig(guildId);
    const next = { ...current, ...changes };
    if (!["allow", "warn", "delete"].includes(next.mildAction)) throw new Error("Invalid mild action.");
    validateInteger(next.warningCooldownSeconds, 5, 600, "Warning cooldown");
    validateInteger(next.escalationThreshold, 2, 20, "Escalation threshold");
    validateInteger(next.timeoutMinutes, 0, 1440, "Timeout minutes");
    validateInteger(next.messageLimit, 3, 20, "Messages per ten seconds");
    validateInteger(next.mentionLimit, 3, 20, "Mentions per message");
    this.database.prepare(`INSERT INTO automod_safety VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET dry_run=excluded.dry_run, spam_enabled=excluded.spam_enabled,
      message_limit=excluded.message_limit, mention_limit=excluded.mention_limit`).run(
      guildId, next.dryRun ? 1 : 0, next.spamEnabled ? 1 : 0, next.messageLimit, next.mentionLimit);
    this.database.prepare(`INSERT INTO automod_config VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled, mild_action=excluded.mild_action,
      links_enabled=excluded.links_enabled, invites_enabled=excluded.invites_enabled,
      warning_cooldown_seconds=excluded.warning_cooldown_seconds, escalation_threshold=excluded.escalation_threshold,
      timeout_minutes=excluded.timeout_minutes, strikes_enabled=excluded.strikes_enabled, updated_at=excluded.updated_at`).run(
      guildId, next.enabled ? 1 : 0, next.mildAction, next.linksEnabled ? 1 : 0, next.invitesEnabled ? 1 : 0,
      next.warningCooldownSeconds, next.escalationThreshold, next.timeoutMinutes, next.strikesEnabled ? 1 : 0, Date.now());
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  setAutomodRole(guildId, roleId, kind, present = true) {
    validateSnowflake(guildId, "Guild ID"); validateSnowflake(roleId, "Role ID"); this.assertReady();
    if (!["bypass", "manager", "link", "invite"].includes(kind)) throw new Error("Invalid role kind.");
    const sql = present ? "INSERT OR IGNORE INTO automod_roles VALUES (?, ?, ?)" : "DELETE FROM automod_roles WHERE guild_id=? AND role_id=? AND kind=?";
    this.database.prepare(sql).run(guildId, roleId, kind); this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  setAutomodChannel(guildId, channelId, mode = null) {
    validateSnowflake(guildId, "Guild ID"); validateSnowflake(channelId, "Channel ID"); this.assertReady();
    if (mode === null) this.database.prepare("DELETE FROM automod_channels WHERE guild_id=? AND channel_id=?").run(guildId, channelId);
    else { if (!["exempt", "relaxed"].includes(mode)) throw new Error("Invalid channel mode."); this.database.prepare("INSERT OR REPLACE INTO automod_channels VALUES (?, ?, ?)").run(guildId, channelId, mode); }
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  setAutomodWord(guildId, word, tier = null) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady();
    const value = String(word).trim().toLocaleLowerCase("und");
    if (value.length < 2 || value.length > 50) throw new Error("Words must contain 2–50 characters.");
    if (tier === null) this.database.prepare("DELETE FROM automod_words WHERE guild_id=? AND word=?").run(guildId, value);
    else { validateInteger(tier, 0, 3, "Word tier"); this.database.prepare("INSERT OR REPLACE INTO automod_words VALUES (?, ?, ?)").run(guildId, value, tier); }
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  setAutomodCategory(guildId, category, { enabled, action }) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady();
    if (!/^[a-z_]{2,30}$/.test(category)) throw new Error("Invalid category.");
    if (typeof enabled !== "boolean" || !/^[a-z_]{3,30}$/.test(action)) throw new Error("Invalid category setting.");
    this.database.prepare("INSERT OR REPLACE INTO automod_category_settings VALUES (?, ?, ?, ?)").run(guildId, category, enabled ? 1 : 0, action);
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  applyAutomodCategories(guildId, settings) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady();
    const statement = this.database.prepare("INSERT OR REPLACE INTO automod_category_settings VALUES (?, ?, ?, ?)");
    this.database.exec("SAVEPOINT categories");
    try { for (const [category, value] of Object.entries(settings)) statement.run(guildId, category, value.enabled ? 1 : 0, value.action); this.database.exec("RELEASE categories"); }
    catch (error) { this.database.exec("ROLLBACK TO categories; RELEASE categories"); throw error; }
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  setAutomodRule(guildId, term, rule = null) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady(); const value = String(term).trim().toLocaleLowerCase("und");
    if (value.length < 2 || value.length > 100) throw new Error("Rules must contain 2–100 characters.");
    if (!rule) this.database.prepare("DELETE FROM automod_rules WHERE guild_id=? AND term=?").run(guildId, value);
    else { validateInteger(rule.severity, 0, 4, "Rule severity"); this.database.prepare("INSERT OR REPLACE INTO automod_rules VALUES (?, ?, ?, ?, ?, ?)").run(guildId, value, rule.category ?? "custom", rule.severity, rule.actionOverride ?? null, rule.normalized === false ? 0 : 1); }
    this.automodCache.delete(guildId); return this.getAutomodConfig(guildId);
  }

  getAutoRoleConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return mapAutoRoleConfig(this.statements.getAutoRole.get(guildId), guildId);
  }

  getAiConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return mapAiConfig(this.statements.getAiConfig.get(guildId), guildId);
  }

  setAiChannel(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "AI channel ID");
    this.assertReady();
    this.statements.setAiChannel.run(guildId, channelId, Date.now());
    return this.getAiConfig(guildId);
  }

  clearAiChannel(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    this.statements.clearAiChannel.run(guildId);
    return this.getAiConfig(guildId);
  }

  setAutoRole(guildId, roleId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(roleId, "Role ID");
    this.assertReady();
    this.statements.setAutoRole.run(guildId, roleId, Date.now());
    return this.getAutoRoleConfig(guildId);
  }

  setAutoRoleEnabled(guildId, enabled) {
    validateSnowflake(guildId, "Guild ID");
    if (typeof enabled !== "boolean") {
      throw new Error("Auto-role enabled state must be true or false.");
    }
    this.assertReady();
    this.statements.setAutoRoleEnabled.run(guildId, enabled ? 1 : 0, Date.now());
    return this.getAutoRoleConfig(guildId);
  }

  clearAutoRole(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    this.database.prepare("DELETE FROM pending_roles WHERE guild_id=?").run(guildId);
    this.statements.clearAutoRole.run(guildId, Date.now());
    return this.getAutoRoleConfig(guildId);
  }

  addWarning({ guildId, userId, moderatorId, reason, createdAt = Date.now() }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(userId, "User ID");
    validateSnowflake(moderatorId, "Moderator ID");
    validateInteger(createdAt, 0, Number.MAX_SAFE_INTEGER, "Warning timestamp");
    if (typeof reason !== "string" || reason.trim().length < 1 || reason.length > 500) {
      throw new Error("Warning reason must contain 1–500 characters.");
    }
    this.assertReady();

    this.database.exec("BEGIN IMMEDIATE");
    try {
      const normalizedReason = reason.trim();
      this.statements.insertWarning.run(
        guildId,
        userId,
        moderatorId,
        normalizedReason,
        createdAt,
        guildId,
      );
      const total = this.statements.incrementWarningTotal.get(
        guildId,
        userId,
        createdAt,
      ).total;
      this.statements.pruneWarningHistory.run(
        guildId,
        userId,
        guildId,
        userId,
      );
      this.database.exec("COMMIT");
      return Object.freeze({ total, reason: normalizedReason, createdAt });
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec("ROLLBACK");
      }
      throw error;
    }
  }

  getWarnings(guildId, userId, limit = 10) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(userId, "User ID");
    validateInteger(limit, 1, 25, "Warning history limit");
    this.assertReady();

    const total = this.statements.getWarningTotal.get(guildId, userId)?.total ?? 0;
    const history = this.statements.getRecentWarnings
      .all(guildId, userId, limit)
      .map((row) =>
        Object.freeze({
          id: row.id,
          moderatorId: row.moderator_id,
          reason: row.reason,
          createdAt: row.created_at,
        }),
      );
    return Object.freeze({ total, history: Object.freeze(history) });
  }

  getLockdown(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "Channel ID");
    this.assertReady();
    const row = this.statements.getLockdown.get(guildId, channelId);
    if (!row) {
      return null;
    }
    return Object.freeze({
      previousSendMessages:
        row.previous_send_messages === null
          ? null
          : row.previous_send_messages === 1,
      previousSendMessagesInThreads:
        row.previous_send_messages_in_threads === null
          ? null
          : row.previous_send_messages_in_threads === 1,
      lockedBy: row.locked_by,
      lockedAt: row.locked_at,
    });
  }

  saveLockdown({
    guildId,
    channelId,
    previousSendMessages,
    previousSendMessagesInThreads,
    lockedBy,
    lockedAt = Date.now(),
  }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "Channel ID");
    validateSnowflake(lockedBy, "Moderator ID");
    validateInteger(lockedAt, 0, Number.MAX_SAFE_INTEGER, "Lockdown timestamp");
    if (![true, false, null].includes(previousSendMessages)) {
      throw new Error("Previous Send Messages state must be true, false, or null.");
    }
    if (![true, false, null].includes(previousSendMessagesInThreads)) {
      throw new Error(
        "Previous Send Messages in Threads state must be true, false, or null.",
      );
    }
    this.assertReady();
    const value = previousSendMessages === null ? null : previousSendMessages ? 1 : 0;
    const threadValue =
      previousSendMessagesInThreads === null
        ? null
        : previousSendMessagesInThreads
          ? 1
          : 0;
    const result = this.statements.saveLockdown.run(
      guildId,
      channelId,
      value,
      threadValue,
      lockedBy,
      lockedAt,
    );
    return result.changes > 0;
  }

  removeLockdown(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "Channel ID");
    this.assertReady();
    return this.statements.removeLockdown.run(guildId, channelId).changes > 0;
  }

  getModLogConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return mapModLogConfig(this.statements.getModLogConfig.get(guildId), guildId);
  }

  setModLogChannel(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "Channel ID");
    this.assertReady();
    this.statements.setModLogChannel.run(guildId, channelId, Date.now());
    return this.getModLogConfig(guildId);
  }

  setModLogEnabled(guildId, enabled) {
    validateSnowflake(guildId, "Guild ID");
    if (typeof enabled !== "boolean") {
      throw new Error("Moderation-log enabled state must be true or false.");
    }
    this.assertReady();
    this.statements.setModLogEnabled.run(guildId, enabled ? 1 : 0, Date.now());
    return this.getModLogConfig(guildId);
  }

  clearModLogChannel(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    this.statements.clearModLogChannel.run(guildId, Date.now());
    return this.getModLogConfig(guildId);
  }

  getBoosterConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    return mapBoosterConfig(this.statements.getBoosterConfig.get(guildId), guildId);
  }

  setBoosterConfig(guildId, { roleId, channelId }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(roleId, "Booster role ID");
    validateSnowflake(channelId, "Booster channel ID");
    this.assertReady();
    this.statements.setBoosterConfig.run(guildId, roleId, channelId, Date.now());
    return this.getBoosterConfig(guildId);
  }

  setBoosterEnabled(guildId, enabled) {
    validateSnowflake(guildId, "Guild ID");
    if (typeof enabled !== "boolean") throw new Error("Enabled state must be true or false.");
    this.assertReady();
    this.statements.setBoosterEnabled.run(guildId, enabled ? 1 : 0, Date.now());
    return this.getBoosterConfig(guildId);
  }

  clearBoosterRole(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    this.statements.clearBoosterRole.run(Date.now(), guildId);
    return this.getBoosterConfig(guildId);
  }

  clearBoosterChannel(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    this.statements.clearBoosterChannel.run(Date.now(), guildId);
    return this.getBoosterConfig(guildId);
  }

  getTicketConfig(guildId) {
    validateSnowflake(guildId, "Guild ID");
    this.assertReady();
    const roles = this.statements.listTicketStaffRoles
      .all(guildId)
      .map((row) => row.role_id);
    const config = mapTicketConfig(this.statements.getTicketConfig.get(guildId), guildId, roles);
    const options = this.database.prepare("SELECT * FROM ticket_options WHERE guild_id = ?").get(guildId);
    return options ? Object.freeze({ ...config, enabled: options.enabled === 1, types: Object.freeze({ bug: options.bug === 1, report: options.report === 1, other: options.other === 1 }) }) : config;
  }

  setTicketOptions(guildId, { enabled, types = {} }) {
    validateSnowflake(guildId, "Guild ID"); this.assertReady();
    this.database.prepare(`INSERT INTO ticket_options VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled, bug=excluded.bug, report=excluded.report, other=excluded.other`).run(
      guildId, enabled === false ? 0 : 1, types.bug === false ? 0 : 1, types.report === false ? 0 : 1, types.other === false ? 0 : 1);
  }

  setTicketConfig({ guildId, panelChannelId, panelMessageId, categoryId, staffRoleIds }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(panelChannelId, "Panel channel ID");
    validateSnowflake(panelMessageId, "Panel message ID");
    validateSnowflake(categoryId, "Ticket category ID");
    if (!Array.isArray(staffRoleIds) || staffRoleIds.length < 1 || staffRoleIds.length > 5) {
      throw new Error("Ticket configuration requires 1–5 staff roles.");
    }
    const uniqueRoleIds = [...new Set(staffRoleIds)];
    for (const roleId of uniqueRoleIds) validateSnowflake(roleId, "Staff role ID");
    this.assertReady();

    this.database.exec("SAVEPOINT panel");
    try {
      this.statements.setTicketConfig.run(
        guildId,
        panelChannelId,
        panelMessageId,
        categoryId,
        Date.now(),
      );
      this.statements.clearTicketStaffRoles.run(guildId);
      for (const roleId of uniqueRoleIds) {
        this.statements.addTicketStaffRole.run(guildId, roleId);
      }
      this.database.exec("RELEASE panel");
      return this.getTicketConfig(guildId);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK TO panel; RELEASE panel");
      throw error;
    }
  }

  createTicket({ guildId, creatorId, type, createdAt = Date.now() }) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(creatorId, "Ticket creator ID");
    validateInteger(createdAt, 0, Number.MAX_SAFE_INTEGER, "Ticket timestamp");
    if (!["bug", "report", "other"].includes(type)) {
      throw new Error("Ticket type must be bug, report, or other.");
    }
    this.assertReady();
    const active = this.statements.getActiveTicket.get(guildId, creatorId, type);
    if (active) return Object.freeze({ created: false, ticket: mapTicket(active) });
    try {
      const row = this.statements.createTicket.get(guildId, creatorId, type, createdAt, guildId);
      return Object.freeze({ created: true, ticket: mapTicket(row) });
    } catch (error) {
      if (error?.errcode === 2067 || error?.code === "ERR_SQLITE_CONSTRAINT_UNIQUE") {
        return Object.freeze({
          created: false,
          ticket: mapTicket(
            this.statements.getActiveTicket.get(guildId, creatorId, type),
          ),
        });
      }
      throw error;
    }
  }

  activateTicket(guildId, ticketId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    validateSnowflake(channelId, "Ticket channel ID");
    this.assertReady();
    return mapTicket(this.statements.activateTicket.get(channelId, ticketId, guildId));
  }

  setTicketControlMessage(guildId, ticketId, messageId) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    validateSnowflake(messageId, "Ticket control message ID");
    this.assertReady();
    return mapTicket(
      this.statements.setTicketControlMessage.get(messageId, ticketId, guildId),
    );
  }

  getTicketByChannel(guildId, channelId) {
    validateSnowflake(guildId, "Guild ID");
    validateSnowflake(channelId, "Ticket channel ID");
    this.assertReady();
    return mapTicket(this.statements.getTicketByChannel.get(guildId, channelId));
  }

  claimTicket(guildId, ticketId, moderatorId) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    validateSnowflake(moderatorId, "Moderator ID");
    this.assertReady();
    return mapTicket(this.statements.claimTicket.get(moderatorId, ticketId, guildId));
  }

  closeTicket(guildId, ticketId, moderatorId, closedAt = Date.now()) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    validateSnowflake(moderatorId, "Moderator ID");
    validateInteger(closedAt, 0, Number.MAX_SAFE_INTEGER, "Closed timestamp");
    this.assertReady();
    return mapTicket(
      this.statements.closeTicket.get(closedAt, moderatorId, ticketId, guildId),
    );
  }

  reopenTicket(guildId, ticketId) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    this.assertReady();
    return mapTicket(this.statements.reopenTicket.get(ticketId, guildId));
  }

  deleteTicket(guildId, ticketId) {
    validateSnowflake(guildId, "Guild ID");
    validateInteger(ticketId, 1, Number.MAX_SAFE_INTEGER, "Ticket ID");
    this.assertReady();
    return mapTicket(this.statements.deleteTicket.get(ticketId, guildId));
  }

  close() {
    this.automodCache.clear();
    if (!this.database) {
      return;
    }

    this.database.close();
    this.database = null;
    this.statements = null;
    this.health = Object.freeze({ ok: false, message: "Level database is closed." });
  }
}
