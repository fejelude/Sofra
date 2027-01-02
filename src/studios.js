import { PermissionFlagsBits as P } from "discord.js";

// Membership in this registry never enables a guild on its own.
export const studios = Object.freeze({
  "1540617362477162506": Object.freeze({ name: "itsmefeje Studios", color: 0xf4a7c2, mono: false }),
  "1586599042194870355": Object.freeze({
    name: "TwinShift Studios",
    color: 0x808080,
    mono: true,
    // A role can exempt a member from Low verification. Do not extend this
    // exception to another installation or to a stricter future setting.
    grantOnLowVerification: true,
  }),
});

export const snowflake = (id) => typeof id === "string" && /^[1-9]\d{16,19}$/.test(id);
export const studio = (id) => (snowflake(id) ? studios[id] : undefined);
export const mono = (id) => studio(id)?.mono === true;

export function approvedIds(raw) {
  const ids = [...new Set((raw ?? "").split(",").map((id) => id.trim()))];
  if (!ids.every(studio)) throw new Error("Set SOFRA_APPROVED_GUILDS to reviewed registry IDs.");
  return Object.freeze(ids);
}

export function validGuild(client, ids, guild, id = guild?.id) {
  return Boolean(
    studio(id) &&
    ids.includes(id) &&
    guild?.id === id &&
    guild.available === true &&
    client.guilds.cache.get(id) === guild &&
    guild.members.me?.id === client.user?.id &&
    guild.members.me?.guild?.id === id &&
    guild.ownerId,
  );
}

export class SetupError extends Error {}

export async function authority(guild, userId) {
  if (!guild || !snowflake(userId)) throw new SetupError("Open setup inside the server.");
  // Force REST reads, including role definitions. Buttons outlive role assignments.
  const [fresh, , actor, bot] = await Promise.all([
    guild.fetch(),
    guild.roles.fetch(),
    guild.members.fetch({ user: userId, force: true }),
    guild.members.fetchMe({ force: true }),
  ]);
  if (
    fresh.id !== guild.id ||
    actor.id !== userId ||
    actor.guild.id !== guild.id ||
    bot.guild.id !== guild.id ||
    bot.id !== guild.client.user.id ||
    actor.pending ||
    (userId !== fresh.ownerId && !actor.permissions.has(P.ManageGuild))
  ) {
    throw new SetupError("You need current Manage Server access here.");
  }
  return { guild, actor, bot, owner: userId === fresh.ownerId };
}

export function privateChannel(guild, channel, staffIds, requester) {
  if (channel?.guildId !== guild.id || !channel.permissionOverwrites?.cache) return false;
  const rules = channel.permissionOverwrites.cache;
  if (!rules.get(guild.id)?.deny.has(P.ViewChannel, false)) return false;
  for (const rule of rules.values()) {
    if (!rule.allow.has(P.ViewChannel, false)) continue;
    if ([guild.members.me?.id, guild.ownerId, requester].includes(rule.id)) continue;
    if (guild.roles.cache?.get(rule.id)?.tags?.botId === guild.members.me?.id) continue;
    const role = guild.roles.cache.get(rule.id);
    if (
      !role ||
      role.id === guild.id ||
      role.guild.id !== guild.id ||
      !(staffIds
        ? staffIds.includes(role.id)
        : role.permissions.any([P.ManageGuild, P.ModerateMembers, P.KickMembers, P.BanMembers]))
    )
      return false;
  }
  return true;
}

const restricted = [
  P.Administrator,
  P.ManageGuild,
  P.ManageRoles,
  P.ManageChannels,
  P.ManageMessages,
  P.ManageWebhooks,
  P.MentionEveryone,
  P.KickMembers,
  P.BanMembers,
  P.ModerateMembers,
  P.ViewAuditLog,
  P.ManageThreads,
  P.ManageEvents,
  P.ManageNicknames,
  P.ManageGuildExpressions,
  P.MuteMembers,
  P.MoveMembers,
  P.DeafenMembers,
].filter(Boolean);

export function safeGrant(guild, role, store) {
  if (
    !role ||
    role.guild?.id !== guild.id ||
    role.managed ||
    role.id === guild.id ||
    !role.permissions ||
    role.permissions.any(restricted)
  )
    return false;
  // A harmless-looking role can still grant a private channel or privileged overwrite.
  for (const channel of guild.channels.cache.values()) {
    const rules = channel.permissionOverwrites?.cache;
    const allow = rules?.get(role.id)?.allow;
    if (
      allow &&
      (allow.any(restricted, false) ||
        (allow.has(P.ViewChannel, false) &&
          !channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)))
    )
      return false;
  }
  return (
    !store?.getTicketConfig(guild.id).staffRoleIds.includes(role.id) &&
    !store?.getAutomodConfig(guild.id).roles.some((r) => r.roleId === role.id)
  );
}

export function screened(member) {
  // Rules screening and account verification are separate Discord checks.
  return member.pending === false && !member.user.bot && member.joinedTimestamp > 0;
}
