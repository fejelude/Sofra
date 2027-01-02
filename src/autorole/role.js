import { GuildVerificationLevel, PermissionFlagsBits } from "discord.js";
import { studio } from "../studios.js";

export const PENDING_ROLE_TTL = 7 * 86_400_000;

export function grantsOnJoin(guild) {
  return guild.verificationLevel === GuildVerificationLevel.None ||
    (guild.verificationLevel === GuildVerificationLevel.Low && studio(guild.id)?.grantOnLowVerification === true);
}

export function assignmentTiming(guild) {
  if (!grantsOnJoin(guild)) return "After rules screening and the first eligible message Sofra can read.";
  return "On join, once any rules screening clears." +
    (guild.verificationLevel === GuildVerificationLevel.Low
      ? " This role can exempt members from Low verification."
      : "");
}

async function resolveBotMember(guild, clientUserId) {
  return guild.members.me ?? guild.members.fetch(clientUserId);
}

export async function fetchConfiguredRole(guild, roleId) {
  if (!roleId) {
    return null;
  }

  try {
    return guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId));
  } catch {
    return null;
  }
}

export async function inspectAutoRole({
  guild,
  role,
  clientUserId,
  actorId = null,
}) {
  const inspection = {
    role: role ?? null,
    exists: Boolean(role),
    sameGuild: false,
    assignableType: false,
    manageRoles: false,
    botAboveRole: false,
    actorAboveRole: actorId === null,
    valid: false,
    reason: "The configured role is missing or was deleted.",
  };

  if (!role) {
    return inspection;
  }

  if (role.guild?.id !== guild.id) {
    return { ...inspection, reason: "Choose a role from this server." };
  }
  inspection.sameGuild = true;

  if (role.id === guild.id) {
    return { ...inspection, reason: "The @everyone role cannot be assigned." };
  }

  if (role.managed) {
    return {
      ...inspection,
      reason: "Discord-managed and integration roles cannot be assigned by Sofra.",
    };
  }
  inspection.assignableType = true;

  let botMember;
  try {
    botMember = await resolveBotMember(guild, clientUserId);
  } catch {
    return {
      ...inspection,
      reason: "Sofra could not resolve her server membership to check permissions.",
    };
  }

  inspection.manageRoles = botMember.permissions.has(PermissionFlagsBits.ManageRoles);
  if (!inspection.manageRoles) {
    return { ...inspection, reason: "Sofra needs the Manage Roles permission." };
  }

  inspection.botAboveRole = botMember.roles.highest.comparePositionTo(role) > 0;
  if (!inspection.botAboveRole) {
    return {
      ...inspection,
      reason: "Move Sofra’s highest role above the configured auto-role.",
    };
  }

  if (actorId !== null) {
    let actorMember;
    try {
      actorMember = await guild.members.fetch(actorId);
    } catch {
      return {
        ...inspection,
        reason: "Sofra could not verify your role hierarchy.",
      };
    }

    inspection.actorAboveRole =
      actorMember.id === guild.ownerId ||
      actorMember.roles.highest.comparePositionTo(role) > 0;
    if (!inspection.actorAboveRole) {
      return {
        ...inspection,
        reason: "You cannot configure a role equal to or above your highest role.",
      };
    }
  }

  return {
    ...inspection,
    valid: true,
    reason: "The auto-role is ready to be assigned.",
  };
}
