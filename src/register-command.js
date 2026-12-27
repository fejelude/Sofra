import { Routes } from "discord.js";
import { studio, snowflake } from "./studios.js";
import { aiCommand } from "./ai/command.js";
import { communityCommands } from "./community/commands.js";
import { levelCommand } from "./level/command.js";
import { moderationCommands } from "./moderation/commands.js";
import { onboardingCommands } from "./onboarding.js";
import { ticketChannelCommand } from "./ticket/command.js";

export const commandsToRegister = Object.freeze([
  ...onboardingCommands,
  levelCommand,
  ...moderationCommands,
  ...communityCommands,
  aiCommand,
  ticketChannelCommand,
]);

// Startup never mutates global or guild commands. Even the explicit guild
// updater skips names already served globally and preserves unrelated commands.
export function registrationPlan(global, local) {
  const names = new Set(global.filter((item) => item.type === 1).map((item) => item.name));
  const guild = new Map(local.filter((item) => item.type === 1).map((item) => [item.name, item.id]));
  return commandsToRegister.map((builder) => ({
    name: builder.name,
    id: guild.get(builder.name),
    action: names.has(builder.name)
      ? guild.has(builder.name)
        ? "duplicate"
        : "global"
      : guild.has(builder.name)
        ? "update"
        : "create",
  }));
}

export async function registerGuild(rest, applicationId, id, apply = false) {
  if (!studio(id) || !snowflake(applicationId)) throw new Error("Unapproved registration scope.");
  const global = await rest.get(Routes.applicationCommands(applicationId));
  const local = await rest.get(Routes.applicationGuildCommands(applicationId, id));
  const plan = registrationPlan(global, local);
  if (apply) {
    if (plan.some((item) => item.action === "duplicate"))
      throw new Error("Resolve duplicates before registration.");
    for (const item of plan) {
      if (item.action === "global") continue;
      const body = commandsToRegister.find((builder) => builder.name === item.name).toJSON();
      delete body.dm_permission;
      if (item.id) await rest.patch(Routes.applicationGuildCommand(applicationId, id, item.id), { body });
      else await rest.post(Routes.applicationGuildCommands(applicationId, id), { body });
    }
  }
  return plan;
}
