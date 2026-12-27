import test from "node:test";
import assert from "node:assert/strict";
import { commandsToRegister, registerGuild, registrationPlan } from "../src/register-command.js";

test("Sofra exposes only ten top-level Discord commands", () => {
  assert.deepEqual(
    commandsToRegister.map((command) => command.name),
    ["sofra", "level", "purge", "mod", "info", "embed", "poll", "meme", "ai", "ticket"],
  );
});

test("global overlap is reported without registration or deletion", async () => {
  const id = "1540617362477162506";
  const rest = { get: async () => [{ name: "sofra", type: 1, id: "a" }] };
  const plan = await registerGuild(rest, id, id);
  assert.equal(plan[0].action, "duplicate");
  await assert.rejects(registerGuild(rest, id, id, true), /duplicate/);
  await assert.rejects(registerGuild(rest, id, "11111111111111111"), /scope/);
});

test("explicit guild updates preserve unrelated commands and skip globals", async () => {
  const id = "1540617362477162506";
  const global = [{ name: "ai", type: 1 }];
  const local = [
    { name: "external", type: 1 },
    { name: "info", id, type: 1 },
  ];
  const plan = registrationPlan(global, local);
  assert.equal(plan.find((x) => x.name === "ai").action, "global");
  const changes = [];
  await registerGuild(
    {
      get: async (path) => (path.includes("guilds") ? local : global),
      post: async (_, { body }) => changes.push("+" + body.name),
      patch: async (_, { body }) => changes.push("=" + body.name),
    },
    id,
    id,
    true,
  );
  assert.equal(changes.length, 9);
  assert.ok(changes.includes("=info"));
  assert.ok(!changes.includes("+ai"));
});

import { effectivePermissions, inspect } from "../scripts/inspect.js";
import { PermissionFlagsBits as P, Routes } from "discord.js";

test("inventory is GET only and computes role then member overwrites without exposing arbitrary fields", async () => {
  const id = "1540617362477162506",
    app = "123456789012345678",
    role = "444444444444444444";
  const guild = {
    id,
    features: [],
    roles: [
      { id, permissions: String(P.ViewChannel) },
      { id: role, permissions: "0" },
    ],
  };
  const me = { user: { id: app, bot: true }, roles: [role] };
  const c = {
    id: "333333333333333333",
    guild_id: id,
    permission_overwrites: [
      { id, allow: "0", deny: String(P.ViewChannel) },
      { id: role, allow: String(P.ViewChannel), deny: "0" },
      { id: app, allow: "0", deny: String(P.ViewChannel) },
    ],
  };
  const data = new Map([
    [Routes.guild(id), guild],
    [Routes.guildMember(id, app), me],
    [Routes.guildChannels(id), [c]],
    [Routes.guildIntegrations(id), [{ private: "hidden" }]],
  ]);
  const result = await inspect({ get: async (route) => data.get(route) ?? [] }, app, id);
  assert.equal(result.channels[0].botMask, "0");
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
  c.permission_overwrites.pop();
  assert.equal(effectivePermissions(guild, me, c).has(P.ViewChannel), true);
  guild.roles[1].permissions = String(P.Administrator);
  assert.equal(effectivePermissions(guild, me, c).has(P.ManageRoles), true);
});
