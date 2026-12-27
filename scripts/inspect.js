import { PermissionsBitField as Bits, REST, Routes } from "discord.js";
import { readRuntimeConfig } from "../src/runtime-config.js";
import { registerGuild } from "../src/register-command.js";

// Read raw role/overwrite masks, never messages, webhook endpoints or environment
// values. An operator can compute a specific member's access with the same order.
export function effectivePermissions(guild, member, channel) {
  const ids = new Set([guild.id, ...member.roles]);
  const permissions = new Bits(guild.roles.filter((r) => ids.has(r.id)).map((r) => BigInt(r.permissions)));
  if (guild.owner_id === member.user.id || permissions.has("Administrator")) return new Bits(Bits.All);
  const rules = channel.permission_overwrites ?? [];
  for (const group of [
    rules.filter((r) => r.id === guild.id),
    rules.filter((r) => r.id !== guild.id && ids.has(r.id)),
    rules.filter((r) => r.id === member.user.id),
  ]) {
    for (const r of group) permissions.remove(BigInt(r.deny));
    for (const r of group) permissions.add(BigInt(r.allow));
  }
  return permissions;
}

export async function inspect(rest, app, id, apply = false) {
  const guild = await rest.get(Routes.guild(id));
  const me = await rest.get(Routes.guildMember(id, app));
  if (guild.id !== id || me.user.id !== app || !me.user.bot) throw new Error("Identity mismatch.");
  const channels = await rest.get(Routes.guildChannels(id));
  if (channels.some((c) => c.guild_id !== id)) throw new Error("Unexpected channel.");
  // Listing integrations requires Manage Server. Never request that grant solely to audit.
  const integrations = await rest.get(Routes.guildIntegrations(id)).then(
    (items) => items.map((i) => ({ id: i.id, type: i.type, application: i.application?.id })),
    () => "Unavailable",
  );
  const commands = await registerGuild(rest, app, id, apply);
  return {
    id,
    verification: guild.verification_level,
    mfa: guild.mfa_level,
    contentFilter: guild.explicit_content_filter,
    community: guild.features.includes("COMMUNITY"),
    integrations,
    commands,
    roles: guild.roles.map(({ id, position, managed, permissions }) => ({
      id,
      position,
      managed,
      permissions,
    })),
    botRoles: me.roles,
    channels: channels.map((c) => ({
      id: c.id,
      type: c.type,
      parent: c.parent_id,
      botMask: effectivePermissions(guild, me, c).bitfield.toString(),
      overwrites: c.permission_overwrites?.map(({ id, type, allow, deny }) => ({ id, type, allow, deny })),
    })),
  };
}

async function main() {
  const runtime = readRuntimeConfig();
  const [, , id, mode, ...extra] = process.argv;
  if (!runtime.approved.includes(id) || (mode && mode !== "--apply-guild-commands") || extra.length)
    throw new Error("Review the requested scope.");
  const rest = new REST({ version: "10", timeout: 10_000, retries: 0 }).setToken(runtime.token);
  const app = await rest.get(Routes.currentApplication());
  if (app.id !== runtime.applicationId) throw new Error("Unexpected app.");
  const result = await inspect(rest, app.id, id, mode === "--apply-guild-commands");
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main)
  main().catch(() => {
    console.error(
      "Inspection stopped. Check operator settings, installation, scopes and duplicate commands.",
    );
    process.exitCode = 1;
  });
