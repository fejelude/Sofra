import { ChannelType as T, PermissionFlagsBits as P } from "discord.js";
import { ACTIONS, CATEGORIES } from "./automod/words.js";
import { defaultCategorySettings } from "./automod/detector.js";
import { validateCustomization } from "./welcome/store.js";
import { mono, privateChannel, safeGrant, SetupError, snowflake } from "./studios.js";

const send = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
const text = [T.GuildText, T.GuildAnnouncement];
const requireValue = (ok, message) => {
  if (!ok) throw new SetupError(message);
};
export const requirePermissions = (permissions, flags, who) => {
  const missing = flags
    .filter((flag) => !permissions?.has(flag))
    .map((flag) =>
      Object.keys(P)
        .find((key) => P[key] === flag)
        .replace(/[A-Z]/g, (c) => " " + c)
        .trim(),
    );
  requireValue(!missing.length, who + " needs " + missing.join(", ") + ".");
};

export function checkRole(context, id, store, grant = false) {
  const { guild, actor, bot, owner } = context;
  const role = guild.roles.cache.get(id);
  requireValue(
    snowflake(id) && role?.id === id && role.guild.id === guild.id && !role.managed && id !== guild.id,
    "Choose an existing, non-managed role from this server.",
  );
  if (!owner) {
    requirePermissions(actor.permissions, [P.ManageRoles], "Your role");
    requireValue(actor.roles.highest.comparePositionTo(role) > 0, "Choose a role below your highest role.");
  }
  if (grant) {
    requirePermissions(bot.permissions, [P.ManageRoles], "Sofra");
    requireValue(bot.roles.highest.comparePositionTo(role) > 0, "Move Sofra above the selected role.");
    requireValue(
      safeGrant(guild, role, store),
      "Use a participation role without staff access, private channels, moderation, webhook or mass mention permissions.",
    );
  } else {
    const assigned = [
      store.getAutoRoleConfig(guild.id).roleId,
      store.getBoosterConfig(guild.id).roleId,
      ...store.listRoleRewards(guild.id).map((r) => r.roleId),
    ];
    requireValue(!assigned.includes(id), "An automatic reward or member role cannot grant elevated access.");
  }
  return role;
}

export async function destination(context, id, types = text, needs = send, actorNeeds = [P.ViewChannel]) {
  requireValue(snowflake(id), "Select a destination first.");
  const { guild, bot, actor } = context;
  const channel = await guild.channels.fetch(id, { force: true }).catch(() => null);
  requireValue(
    channel?.id === id && channel.guildId === guild.id && types.includes(channel.type),
    "Choose an accessible channel of the right type in this server.",
  );
  requirePermissions(channel.permissionsFor(bot), needs, "Sofra in the destination");
  if (actor) requirePermissions(channel.permissionsFor(actor), actorNeeds, "Your role in the destination");
  return channel;
}

export async function ticketResources(context, value, store) {
  const { guild, bot } = context;
  requirePermissions(bot.permissions, [P.ManageChannels, P.ManageRoles], "Sofra");
  const category = await destination(
    context,
    value.categoryId,
    [T.GuildCategory],
    [...send, P.ManageChannels, P.ManageRoles, P.ReadMessageHistory, P.AttachFiles],
  );
  requireValue(
    Array.isArray(value.staffRoleIds) && value.staffRoleIds.length > 0 && value.staffRoleIds.length <= 5,
    "Choose one to five staff roles.",
  );
  for (const id of value.staffRoleIds) {
    const role = checkRole(context, id, store);
    requireValue(
      category.permissionsFor(role)?.has(P.ViewChannel),
      "Each staff role must have access to the private category.",
    );
  }
  requireValue(
    privateChannel(guild, category, value.staffRoleIds),
    "Use a private category. Deny View Channel to everyone and allow only the selected staff, owner and bot.",
  );
  return category;
}

function checkAutomod(v, context) {
  const numeric = {
    messageLimit: [3, 20],
    mentionLimit: [3, 20],
    warningCooldownSeconds: [5, 600],
    timeoutMinutes: [0, 1440],
    escalationThreshold: [2, 20],
  };
  for (const [field, [min, max]] of Object.entries(numeric)) {
    requireValue(
      Number.isInteger(v[field]) && v[field] >= min && v[field] <= max,
      field + " must be " + min + "–" + max + ".",
    );
  }
  requireValue(["allow", "warn", "delete"].includes(v.mildAction), "Invalid mild action.");
  const actions = new Set();
  for (const [key, rule] of Object.entries({ ...defaultCategorySettings(), ...v.categories })) {
    requireValue(
      Object.hasOwn(CATEGORIES, key) && ACTIONS.includes(rule.action) && typeof rule.enabled === "boolean",
      "Invalid content category or action.",
    );
    if (rule.enabled) actions.add(rule.action);
  }
  for (const rule of v.words) {
    const term = rule.term ?? rule.word;
    requireValue(
      typeof term === "string" &&
        term.trim().length >= 2 &&
        term.length <= 100 &&
        (Number.isInteger(rule.tier)
          ? rule.tier >= 0 && rule.tier <= 3
          : Number.isInteger(rule.severity) &&
            rule.severity >= 0 &&
            rule.severity <= 4 &&
            Object.hasOwn(CATEGORIES, rule.category) &&
            (!rule.actionOverride || ACTIONS.includes(rule.actionOverride))),
      "Invalid custom word or action.",
    );
    if (rule.actionOverride) actions.add(rule.actionOverride);
  }
  if (v.enabled && !v.dryRun) {
    const flags = [P.ManageMessages];
    if (v.timeoutMinutes) flags.push(P.ModerateMembers);
    if (actions.has("delete_kick")) flags.push(P.KickMembers);
    if (actions.has("delete_ban")) flags.push(P.BanMembers);
    requirePermissions(context.bot.permissions, flags, "Sofra");
    requirePermissions(context.actor.permissions, flags, "Your role");
  }
}

export async function validate(context, section, value, settings, { aiReady, publish = false } = {}) {
  const { guild, actor, owner } = context;
  const store = settings.store;
  const current = settings.read(guild.id, section).value;
  requireValue(value && (!value.guildId || guild.id === value.guildId), "Wrong server.");
  for (const [key, field] of Object.entries(current)) {
    if (typeof field === "boolean") requireValue(typeof value[key] === "boolean", "Invalid switch.");
  }
  // Stopping a broken feature must still be possible after a channel or role was deleted.
  if (
    current.enabled &&
    !value.enabled &&
    !publish &&
    JSON.stringify({ ...value, enabled: true }) === JSON.stringify(current)
  )
    return {};
  const results = {};
  if (section === "commands") {
    requireValue(
      !value.personal || (settings.personalGuildId === guild.id && !mono(guild.id)),
      "Personal reactions are unavailable here.",
    );
  }
  if (section === "welcome") {
    try {
      validateCustomization(value);
    } catch {
      throw new SetupError("Check your welcome text, hex color and HTTPS image address.");
    }
    if (value.imageUrl) {
      const url = new URL(value.imageUrl);
      requireValue(
        !url.username && !url.password && !url.search && !/webhooks|token|secret/i.test(url.pathname),
        "Use a public image URL without credentials or query parameters.",
      );
    }
  }
  if (section === "levels") {
    requireValue(
      [value.xpMin, value.xpMax, value.cooldownSeconds].every(Number.isInteger) &&
        value.xpMin >= 1 &&
        value.xpMin <= value.xpMax &&
        value.xpMax <= 100 &&
        value.cooldownSeconds >= 15 &&
        value.cooldownSeconds <= 3600,
      "Use 1–100 XP, minimum first, and a 15–3600 second cooldown.",
    );
    if (value.notificationChannelId) await destination(context, value.notificationChannelId);
    for (const r of value.roleRewards) {
      requireValue(
        Number.isInteger(r.requiredLevel) && r.requiredLevel >= 1 && r.requiredLevel <= 1000,
        "Use reward levels 1–1000.",
      );
      checkRole(context, r.roleId, store, true);
    }
  }
  if (["autorole", "booster"].includes(section) && (value.roleId || value.enabled))
    checkRole(context, value.roleId, store, true);
  if (["welcome", "booster", "modlog", "ai"].includes(section) && (value.channelId || value.enabled)) {
    const ai = section === "ai";
    const channel = await destination(
      context,
      value.channelId,
      text,
      ai ? [...send, P.ReadMessageHistory] : send,
      [P.ViewChannel, P.SendMessages],
    );
    if (section === "modlog") {
      requireValue(
        privateChannel(guild, channel),
        "Use private staff logs. Deny everyone View Channel and allow only moderators, the owner and bot.",
      );
    }
    if (ai) {
      requireValue(aiReady, "The operator must configure the AI provider first.");
      requireValue(
        !store.getTicketByChannel(guild.id, channel.id) &&
          store.getModLogConfig(guild.id).channelId !== channel.id &&
          channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel),
        "Choose a public, dedicated AI channel outside staff logs and tickets.",
      );
    }
  }
  if (section === "tickets") {
    requireValue(
      Array.isArray(value.staffRoleIds) &&
        value.staffRoleIds.length <= 5 &&
        new Set(value.staffRoleIds).size === value.staffRoleIds.length,
      "Use up to five distinct staff roles.",
    );
    requireValue(value.panelMessageId == null || snowflake(value.panelMessageId), "Invalid panel message.");
    requireValue(
      owner || actor.permissions.has([P.ManageChannels, P.ManageRoles]),
      "You need Manage Channels and Manage Roles.",
    );
    requireValue(
      ["bug", "report", "other"].every((t) => typeof value.types?.[t] === "boolean"),
      "Invalid ticket types.",
    );
    if (value.panelChannelId || publish || value.enabled)
      results.panel = await destination(context, value.panelChannelId, [T.GuildText], send, send);
    if (value.enabled || publish) {
      requireValue(Object.values(value.types).some(Boolean), "Select at least one ticket type.");
      await ticketResources(context, value, store);
      requireValue(
        publish || snowflake(value.panelMessageId),
        "Choose Publish panel to activate this destination.",
      );
      if (!publish) {
        const message = await results.panel.messages
          .fetch({ message: value.panelMessageId, force: true })
          .catch(() => null);
        requireValue(
          message?.author.id === context.bot.id &&
            message.channelId === value.panelChannelId &&
            message.components.some((row) =>
              row.components.some((c) => c.customId?.startsWith("ticket:create:")),
            ),
          "Cannot verify this panel. Check Read Message History or publish a replacement.",
        );
      }
    } else {
      if (value.categoryId)
        await destination(
          context,
          value.categoryId,
          [T.GuildCategory],
          [P.ViewChannel, P.ManageChannels, P.ManageRoles],
        );
      for (const id of value.staffRoleIds) checkRole(context, id, store);
    }
  }
  if (section === "automod") {
    checkAutomod(value, context);
    for (const rule of value.roles) {
      requireValue(["bypass", "link", "invite", "manager"].includes(rule.kind), "Unknown role rule.");
      checkRole(context, rule.roleId, store);
    }
    for (const rule of value.channels) {
      requireValue(["relaxed", "exempt"].includes(rule.mode), "Invalid channel override.");
      await destination(context, rule.channelId, [...text, T.GuildCategory], [P.ViewChannel]);
    }
    if (value.enabled && value.dryRun)
      requireValue(
        store.getModLogConfig(guild.id).enabled,
        "Enable private staff logs before log-only mode.",
      );
  }
  return results;
}
