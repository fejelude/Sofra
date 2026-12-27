import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SetupError, studio } from "./studios.js";

export const SECTION_NAMES = Object.freeze([
  "welcome",
  "levels",
  "automod",
  "autorole",
  "booster",
  "modlog",
  "tickets",
]);

function parseHgetall(result) {
  if (!result) return {};
  if (!Array.isArray(result)) return result;
  const object = {};
  for (let index = 0; index < result.length; index += 2) {
    object[result[index]] = result[index + 1];
  }
  return object;
}

function safeInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) ? number : fallback;
}

export class SharedConfigSync {
  constructor({ url, token, pollMs = 4_000, levelStore, welcomeStore, logger }) {
    this.url = String(url ?? "")
      .trim()
      .replace(/\/$/, "");
    this.token = String(token ?? "").trim();
    this.pollMs = Math.min(60_000, Math.max(2_000, safeInteger(pollMs, 4_000)));
    this.levelStore = levelStore;
    this.welcomeStore = welcomeStore;
    this.logger = logger;
    this.enabled = Boolean(this.url && this.token);
    this.timer = null;
    this.queues = new Map();
    this.status = new Map();
    this.polling = false;
  }

  enqueue(guildId, task) {
    const previous = this.queues.get(guildId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(guildId, next);
    void next
      .finally(() => {
        if (this.queues.get(guildId) === next) this.queues.delete(guildId);
      })
      .catch(() => undefined);
    return next;
  }

  async start(ids) {
    if (!this.enabled) return;
    const poll = async () => {
      if (this.polling || this.stopped) return;
      this.polling = true;
      try {
        for (const id of ids()) {
          try {
            await this.enqueue(id, () => this.refresh(id));
          } catch {
            this.status.set(id, "Offline. Discord settings are saved locally.");
          }
        }
      } finally {
        this.polling = false;
      }
    };
    this.timer = setInterval(poll, this.pollMs);
    this.timer.unref();
    await poll();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    return Promise.allSettled([...this.queues.values()]);
  }

  // The companion can issue unconditional HSETs. Never execute a remote
  // configuration silently. Divergence requires an owner decision in Discord.
  async refresh(id) {
    const remote = await this.readRemoteDocument(id);
    const applied = {};
    const conflicts = [];
    for (const section of SECTION_NAMES) {
      const local = this.snapshotSection(id, section);
      let raw = remote[section];
      const db = this.levelStore.database;
      const previous = db
        .prepare("SELECT document FROM dashboard_base WHERE guild_id=? AND section=?")
        .get(id, section);
      if (raw == null && !previous) {
        if (await this.seedSection(id, section, local)) raw = JSON.stringify(local);
      } else if (previous && previous.document === raw && !isDeepStrictEqual(JSON.parse(raw), local)) {
        if (await this.compareWrite(id, section, raw, local)) raw = JSON.stringify(local);
      }
      if (!raw || !isDeepStrictEqual(JSON.parse(raw), local)) {
        applied[section] = null;
        conflicts.push(section);
        continue;
      }
      if (previous?.document !== raw)
        db.prepare("INSERT OR REPLACE INTO dashboard_base VALUES (?,?,?)").run(id, section, raw);
      applied[section] = createHash("sha256").update(raw).digest("hex");
    }
    this.status.set(
      id,
      conflicts.length ? "Review in Setup: " + conflicts.join(", ") : "Matched at last check",
    );
    if (!this.stopped)
      await this.command([
        "SET",
        "sofra:guild:" + id + ":runtime",
        JSON.stringify({ lastSyncedAt: Date.now(), applied }),
        "EX",
        "180",
      ]);
  }

  async seedSection(id, section, local = this.snapshotSection(id, section)) {
    if (!studio(id) || !SECTION_NAMES.includes(section)) throw new SetupError("Unknown destination.");
    return this.command(["HSETNX", "sofra:guild:" + id + ":config", section, JSON.stringify(local)]);
  }

  async compareWrite(id, section, raw, local) {
    if (!studio(id) || !SECTION_NAMES.includes(section)) throw new SetupError("Unknown destination.");
    if (raw == null) return this.seedSection(id, section, local);
    return this.command([
      "EVAL",
      "if redis.call('hget',KEYS[1],ARGV[1])~=ARGV[2] then return 0 end " +
        "redis.call('hset',KEYS[1],ARGV[1],ARGV[3],'updatedAt',ARGV[4]) return 1",
      "1",
      "sofra:guild:" + id + ":config",
      section,
      raw,
      JSON.stringify(local),
      String(Date.now()),
    ]);
  }

  snapshotSection(guildId, section) {
    if (section === "welcome") {
      return this.welcomeStore.getGuildConfig(guildId);
    }
    if (section === "levels") {
      return {
        ...this.levelStore.getConfig(guildId),
        roleRewards: this.levelStore.listRoleRewards(guildId),
        boosterMultiplier: 1.5,
      };
    }
    if (section === "automod") {
      return this.levelStore.getAutomodConfig(guildId);
    }
    if (section === "autorole") {
      return this.levelStore.getAutoRoleConfig(guildId);
    }
    if (section === "booster") {
      return this.levelStore.getBoosterConfig(guildId);
    }
    if (section === "modlog") {
      return this.levelStore.getModLogConfig(guildId);
    }
    if (section === "tickets") {
      return this.levelStore.getTicketConfig(guildId);
    }
    throw new Error(`Unsupported shared configuration section: ${section}`);
  }

  applyLevels(guildId, remote) {
    const current = this.levelStore.getConfig(guildId);
    this.levelStore.setSettings(guildId, {
      xpMin: safeInteger(remote.xpMin, current.xpMin),
      xpMax: safeInteger(remote.xpMax, current.xpMax),
      cooldownSeconds: safeInteger(remote.cooldownSeconds, current.cooldownSeconds),
    });
    this.levelStore.setNotificationChannel(guildId, remote.notificationChannelId ?? null);
    this.levelStore.setEnabled(guildId, remote.enabled === true);

    const desiredRewards = new Map(
      (Array.isArray(remote.roleRewards) ? remote.roleRewards : [])
        .filter((reward) => reward?.roleId)
        .map((reward) => [reward.roleId, safeInteger(reward.requiredLevel, 1)]),
    );
    for (const reward of this.levelStore.listRoleRewards(guildId)) {
      if (!desiredRewards.has(reward.roleId)) {
        this.levelStore.removeRoleReward(guildId, reward.roleId);
      }
    }
    for (const [roleId, requiredLevel] of desiredRewards) {
      this.levelStore.setRoleReward(guildId, roleId, requiredLevel);
    }
  }

  applyAutomod(guildId, remote) {
    this.levelStore.setAutomodConfig(guildId, {
      enabled: remote.enabled === true,
      dryRun: remote.dryRun === true,
      spamEnabled: remote.spamEnabled === true,
      messageLimit: safeInteger(remote.messageLimit, 7),
      mentionLimit: safeInteger(remote.mentionLimit, 6),
      mildAction: remote.mildAction ?? "allow",
      linksEnabled: remote.linksEnabled === true,
      invitesEnabled: remote.invitesEnabled !== false,
      warningCooldownSeconds: safeInteger(remote.warningCooldownSeconds, 30),
      escalationThreshold: safeInteger(remote.escalationThreshold, 4),
      timeoutMinutes: safeInteger(remote.timeoutMinutes, 10),
      strikesEnabled: remote.strikesEnabled !== false,
    });

    const current = this.levelStore.getAutomodConfig(guildId);
    const desiredRoles = new Set(
      (Array.isArray(remote.roles) ? remote.roles : [])
        .filter((item) => item?.roleId && item?.kind)
        .map((item) => `${item.roleId}:${item.kind}`),
    );
    for (const item of current.roles) {
      const key = `${item.roleId}:${item.kind}`;
      if (!desiredRoles.has(key)) {
        this.levelStore.setAutomodRole(guildId, item.roleId, item.kind, false);
      }
    }
    for (const key of desiredRoles) {
      const [roleId, kind] = key.split(":");
      this.levelStore.setAutomodRole(guildId, roleId, kind, true);
    }

    const desiredChannels = new Map(
      (Array.isArray(remote.channels) ? remote.channels : [])
        .filter((item) => item?.channelId && item?.mode)
        .map((item) => [item.channelId, item.mode]),
    );
    for (const item of current.channels) {
      if (!desiredChannels.has(item.channelId)) {
        this.levelStore.setAutomodChannel(guildId, item.channelId, null);
      }
    }
    for (const [channelId, mode] of desiredChannels) {
      this.levelStore.setAutomodChannel(guildId, channelId, mode);
    }

    if (remote.categories && typeof remote.categories === "object") {
      this.levelStore.applyAutomodCategories(guildId, remote.categories);
    }

    if (Array.isArray(remote.words)) {
      this.reconcileAutomodWords(guildId, current.words, remote.words);
    }
  }

  reconcileAutomodWords(guildId, currentWords, remoteWords) {
    const currentLegacy = new Map();
    const currentRules = new Map();
    for (const item of currentWords ?? []) {
      if (Number.isInteger(item?.tier)) currentLegacy.set(item.word, item);
      else if (item?.term || item?.word) currentRules.set(item.term ?? item.word, item);
    }

    const desiredLegacy = new Map();
    const desiredRules = new Map();
    for (const item of remoteWords) {
      if (Number.isInteger(item?.tier)) desiredLegacy.set(item.word, item);
      else if (item?.term || item?.word) desiredRules.set(item.term ?? item.word, item);
    }

    for (const word of currentLegacy.keys()) {
      if (!desiredLegacy.has(word)) this.levelStore.setAutomodWord(guildId, word, null);
    }
    for (const [word, item] of desiredLegacy) {
      this.levelStore.setAutomodWord(guildId, word, item.tier);
    }
    for (const term of currentRules.keys()) {
      if (!desiredRules.has(term)) this.levelStore.setAutomodRule(guildId, term, null);
    }
    for (const [term, item] of desiredRules) {
      this.levelStore.setAutomodRule(guildId, term, {
        category: item.category ?? "custom",
        severity: safeInteger(item.severity, 2),
        actionOverride: item.actionOverride ?? null,
        normalized: item.normalized !== false,
      });
    }
  }

  applyAutoRole(guildId, remote) {
    if (remote.roleId) this.levelStore.setAutoRole(guildId, remote.roleId);
    else this.levelStore.clearAutoRole(guildId);
    this.levelStore.setAutoRoleEnabled(guildId, remote.enabled === true && Boolean(remote.roleId));
  }

  applyModLog(guildId, remote) {
    if (remote.channelId) this.levelStore.setModLogChannel(guildId, remote.channelId);
    else this.levelStore.clearModLogChannel(guildId);
    this.levelStore.setModLogEnabled(guildId, remote.enabled === true && Boolean(remote.channelId));
  }

  async readRemoteDocument(guildId) {
    if (!studio(guildId)) throw new SetupError("Unknown server.");
    const result = await this.command(["HGETALL", `sofra:guild:${guildId}:config`]);
    return parseHgetall(result);
  }

  async command(args) {
    if (!this.enabled) throw new Error("Shared configuration is disabled.");
    const response = await fetch(this.url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8_000),
    });

    if (!response.ok) {
      throw new Error(`Upstash REST request failed with HTTP ${response.status}.`);
    }
    const payload = await response.json();
    if (payload.error) throw new Error("Shared store rejected the command.");
    return payload.result;
  }
}
