import { isDeepStrictEqual } from "node:util";
import { copyConfig, validateCustomization } from "./welcome/store.js";
import { mono, studio, snowflake, SetupError } from "./studios.js";

export const sections = Object.freeze({
  welcome: "Welcome",
  autorole: "Auto-role",
  levels: "Levels & rewards",
  booster: "Boosters",
  modlog: "Staff logs",
  tickets: "Tickets",
  automod: "AutoMod",
  ai: "AI chat",
  commands: "Commands & reactions",
});

export class Settings {
  constructor({ shared, legacy, personalGuildId }) {
    this.shared = shared;
    this.store = shared.levelStore;
    this.legacy = legacy;
    this.personalGuildId = personalGuildId;
    shared.welcomeStore = {
      getGuildConfig: (id) => this.read(id, "welcome").value,
      getHealth: () => this.store.getHealth(),
    };
  }

  get db() {
    return this.store.database;
  }

  read(id, section) {
    if (!studio(id) || !Object.hasOwn(sections, section)) throw new SetupError("Unknown server or feature.");
    const row = this.db
      .prepare("SELECT revision, document FROM studio_config WHERE guild_id=? AND section=?")
      .get(id, section);
    let value;
    if (section === "welcome") {
      value = row ? JSON.parse(row.document) : this.legacy.getGuildConfig(id);
    } else if (section === "commands") {
      value = row
        ? JSON.parse(row.document)
        : {
            mod: true,
            purge: true,
            embed: true,
            poll: true,
            meme: true,
            info: true,
            personal: !mono(id) && this.personalGuildId === id,
          };
    } else if (section === "ai") {
      value = this.store.getAiConfig(id);
    } else {
      value = this.shared.snapshotSection(id, section);
      if (section === "tickets")
        value = {
          enabled: Boolean(value.panelMessageId),
          types: { bug: true, report: true, other: true },
          ...value,
        };
    }
    return { revision: row?.revision ?? 0, value: structuredClone(value) };
  }

  history(id, section) {
    return this.db
      .prepare(
        `SELECT * FROM config_history WHERE guild_id=? AND section=?
      ORDER BY revision DESC LIMIT 10`,
      )
      .all(id, section);
  }

  save(id, section, expected, next, actorId, log = null) {
    if (!snowflake(actorId) || (next.guildId != null && next.guildId !== id))
      throw new SetupError("Server or member could not be verified.");
    this.db.exec("SAVEPOINT config_write");
    try {
      const current = this.read(id, section);
      if (!isDeepStrictEqual(current, expected))
        throw new SetupError("Settings changed. Reopen Setup and review the latest version.");
      const revision = current.revision + 1;
      this.apply(id, section, next);
      this.db
        .prepare("INSERT INTO config_history VALUES (?,?,?,?,?,?)")
        .run(id, section, revision, actorId, Date.now(), JSON.stringify(current.value));
      this.db
        .prepare("DELETE FROM config_history WHERE guild_id=? AND section=? AND revision<=?")
        .run(id, section, revision - 25);
      this.db
        .prepare("INSERT OR REPLACE INTO studio_config VALUES (?,?,?,?)")
        .run(id, section, revision, JSON.stringify(next));
      if (log) this.save(id, "modlog", log.before, log.value, actorId);
      const saved = this.read(id, section);
      this.db.exec("RELEASE config_write");
      return saved;
    } catch (error) {
      this.db.exec("ROLLBACK TO config_write; RELEASE config_write");
      this.store.automodCache.delete(id);
      throw error;
    }
  }

  apply(id, section, value) {
    const s = this.store;
    switch (section) {
      case "commands":
        break;
      case "welcome":
        validateCustomization(value);
        Object.assign(value, copyConfig(value));
        break;
      case "ai":
        if (value.channelId) s.setAiChannel(id, value.channelId);
        else s.clearAiChannel(id);
        break;
      case "levels":
        this.shared.applyLevels(id, value);
        break;
      case "automod":
        this.db.prepare("DELETE FROM automod_category_settings WHERE guild_id=?").run(id);
        this.store.automodCache.delete(id);
        this.shared.applyAutomod(id, value);
        break;
      case "autorole":
        this.db
          .prepare("DELETE FROM pending_roles WHERE guild_id=? AND (role_id IS NOT ? OR ?=0)")
          .run(id, value.roleId, Number(value.enabled));
        this.shared.applyAutoRole(id, value);
        break;
      case "modlog":
        this.shared.applyModLog(id, value);
        break;
      case "booster":
        this.db
          .prepare(
            `INSERT OR REPLACE INTO booster_config
          (guild_id, enabled, role_id, channel_id, updated_at) VALUES (?,?,?,?,?)`,
          )
          .run(id, Number(value.enabled), value.roleId, value.channelId, Date.now());
        break;
      case "tickets":
        // Drafts can be incomplete. Only a confirmed publication installs a panel ID.
        this.db
          .prepare("INSERT OR REPLACE INTO ticket_config VALUES (?,?,?,?,?)")
          .run(id, value.panelChannelId, value.panelMessageId, value.categoryId, Date.now());
        this.db.prepare("DELETE FROM ticket_staff_roles WHERE guild_id=?").run(id);
        for (const role of value.staffRoleIds)
          this.db.prepare("INSERT INTO ticket_staff_roles VALUES (?,?)").run(id, role);
        s.setTicketOptions(id, value);
        break;
      default:
        throw new SetupError("Unknown feature.");
    }
  }
}
