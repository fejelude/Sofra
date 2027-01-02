import { AutoRoleService } from "../src/autorole/service.js";
import { OnboardingService } from "../src/onboarding.js";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import test from "node:test";
import assert from "node:assert/strict";
import { ChannelType as T, PermissionFlagsBits as P, PermissionsBitField as Bits } from "discord.js";
import { LevelStore } from "../src/level/store.js";
import { Settings, sections } from "../src/settings.js";
import { SharedConfigSync } from "../src/shared-config.js";
import { Setup } from "../src/setup.js";
import { Gateway } from "../src/gateway.js";
import { copyConfig } from "../src/welcome/store.js";
import { validate, ticketResources, checkRole } from "../src/validate.js";
import { studios, approvedIds, privateChannel, safeGrant } from "../src/studios.js";
import { buildTicketPanel, TicketService } from "../src/ticket/service.js";
import { buildRankEmbed } from "../src/level/embeds.js";
import { buildBoosterThankYouEmbeds } from "../src/booster/service.js";
import { safeContext } from "../src/logger.js";

const [A, B] = Object.keys(studios);
const user = "123456789012345678",
  botId = "222222222222222222";
const outsider = "999999999999999999",
  other = "888888888888888888";
const image = () => "https://example.com/icon.png";
const all = () => new Bits(Bits.All);
const rule = (id, deny = false) => ({
  id,
  allow: new Bits(deny ? 0n : P.ViewChannel),
  deny: new Bits(deny ? P.ViewChannel : 0n),
});

async function fixture(t) {
  const logger = { info() {}, warn() {}, error() {} };
  const store = new LevelStore({ filePath: ":memory:", logger });
  await store.init();
  t.after(() => store.close());
  const client = { user: { id: botId, displayAvatarURL: image }, guilds: { cache: new Map() } };
  const shared = new SharedConfigSync({ levelStore: store, logger });
  const settings = new Settings({ shared, legacy: { getGuildConfig: () => copyConfig() } });
  const ai = { enabled: true, forget() {} };
  const approved = [A, B];
  const setup = new Setup({ settings, logger, client, approved, ai });
  const gateway = new Gateway({ store, settings, logger, client, approved, services: { setup } });
  const makeGuild = (id) => {
    const guild = {
      id,
      client,
      ownerId: user,
      name: studios[id]?.name,
      available: true,
      iconURL: image,
      memberCount: 1,
      fetch: async () => guild,
    };
    const actor = {
      id: user,
      user: { id: user, username: "Member" },
      guild,
      permissions: all(),
      pending: false,
      displayAvatarURL: image,
      roles: { highest: { comparePositionTo: () => 1 }, cache: new Map() },
    };
    const bot = { ...actor, id: botId, roles: { highest: { comparePositionTo: () => 1 } } };
    guild.members = {
      me: bot,
      fetchMe: async () => bot,
      fetch: async ({ user: id, force }) => {
        assert.equal(force, true);
        if (id !== actor.id) throw new Error("Unknown member");
        return actor;
      },
    };
    const role = { guild, id: id.slice(0, -1) + "7", permissions: new Bits(), managed: false };
    guild.roles = {
      everyone: { id },
      cache: new Map([[role.id, role]]),
      fetch: async () => guild.roles.cache,
    };
    const sent = [];
    const channel = {
      guildId: id,
      id: id.slice(0, -1) + "8",
      type: T.GuildText,
      permissionsFor: all,
      send: async (data) => {
        sent.push(data);
        return { id: "222222222222222223" };
      },
    };
    const category = {
      ...channel,
      id: id.slice(0, -1) + "9",
      type: T.GuildCategory,
      permissionOverwrites: {
        cache: new Map([
          [id, rule(id, true)],
          [role.id, rule(role.id)],
        ]),
      },
    };
    const cache = new Map([
      [channel.id, channel],
      [category.id, category],
    ]);
    guild.channels = { cache, fetch: async (key) => cache.get(key) };
    client.guilds.cache.set(id, guild);
    gateway.active.add(id);
    return { guild, actor, owner: true, bot, role, channel, category, sent };
  };
  const a = makeGuild(A),
    b = makeGuild(B);
  let serial = 100000000000000000n;
  const run = async (context, customId, values, change = {}) => {
    const { guild, channel, actor } = context;
    const replies = [];
    const i = {
      id: String(serial++),
      guild,
      channel,
      guildId: guild.id,
      channelId: channel.id,
      user: actor.user,
      commandName: customId ? undefined : "sofra",
      customId,
      values,
      inGuild: () => true,
      isChatInputCommand: () => !customId,
      isModalSubmit: () => false,
      isMessageComponent: () => Boolean(customId),
      options: { getString: () => "setup" },
      deferReply: async (payload) => {
        assert.equal(payload.flags, 64);
        i.deferred = true;
      },
      deferUpdate: async () => {
        i.deferred = true;
      },
      showModal: async (body) => replies.push(body),
      reply: async (body) => replies.push(body),
      editReply: async (body) => replies.push(body),
      followUp: async (body) => replies.push(body),
      ...change,
    };
    await gateway.interaction(i);
    const body = replies.at(-1);
    if (body?.embeds?.length) {
      assert.ok(body.components.length <= 5);
      assert.equal(body.embeds[0].color, studios[guild.id].color);
      assert.deepEqual(body.allowedMentions.parse, []);
      for (const c of body.components.flatMap((r) => r.components)) {
        assert.ok(c.custom_id.length <= 100);
        if (c.options) assert.ok(c.options.length > 0 && c.options.length <= 25);
      }
    }
    return body;
  };
  return { a, b, run, gateway, settings, store, setup, shared, makeGuild };
}

function control(body, suffix) {
  const item = body?.components?.flatMap((r) => r.components).find((c) => c.custom_id.endsWith(":" + suffix));
  assert.ok(item, "missing " + suffix + " on " + JSON.stringify(body));
  return item.custom_id;
}

test("server picker rechecks membership, shows only manageable guilds, and redirects remote selection", async (t) => {
  const { run, a, b } = await fixture(t);
  let home = await run(a);
  assert.equal(home.components[0].components[0].options.length, 2);
  const target = await run(a, control(home, "server"), [B]);
  assert.match(target.embeds[0].description, /Open that server/);
  b.guild.ownerId = other;
  b.actor.permissions = new Bits();
  home = await run(a);
  assert.deepEqual(
    home.components[0].components[0].options.map((x) => x.value),
    [A],
  );
  const refused = await run(a, control(home, "server"), [B]);
  assert.match(refused.content, /Manage Server/);
});

test("all nine editors render on both brands and use Discord component limits", async (t) => {
  const { a, b, run } = await fixture(t);
  for (const ctx of [a, b])
    for (const section of Object.keys(sections)) {
      const editor = await run(ctx, control(await run(ctx), "section"), [section]);
      assert.match(editor.embeds[0].title, /v0/);
      assert.ok(control(editor, "check"));
      if (ctx === b) assert.doesNotMatch(JSON.stringify(editor), /♡|🎀|itsmefeje/);
    }
});

test("welcome drafts, private preview, commit, one-use controls and rollback are guild-local", async (t) => {
  const { a, b, run, settings } = await fixture(t);
  const open = control(await run(b), "section");
  assert.match((await run(a, open, ["welcome"])).content, /expired/);
  let view = await run(b, open, ["welcome"]);
  view = await run(b, control(view, "select:channelId"), [b.channel.id]);
  view = await run(b, control(view, "edit"), ["enabled"]);
  view = await run(b, control(view, "check"));
  assert.equal(view.embeds[1].toJSON().color, 0x808080);
  assert.equal(settings.read(B, "welcome").value.enabled, false);
  const apply = control(view, "confirm");
  view = await run(b, apply);
  assert.match(view.embeds[0].description, /Saved/);
  assert.match((await run(b, apply)).content, /expired/);
  assert.equal(settings.read(B, "welcome").value.channelId, b.channel.id);
  assert.equal(settings.read(A, "welcome").value.channelId, null);
  view = await run(b, control(view, "history"));
  view = await run(b, control(view, "restore"), ["1"]);
  await run(b, control(view, "confirm"));
  assert.equal(settings.read(B, "welcome").value.enabled, false);
  assert.equal(settings.history(B, "welcome").length, 2);
  assert.equal(b.sent.length, 0);
});

test("demotion, forged actor and stale drafts cannot save", async (t) => {
  const { a, run, settings } = await fixture(t);
  const start = control(await run(a), "section");
  assert.match((await run(a, start, ["levels"], { user: { id: other } })).content, /expired/);
  let v = await run(a, start, ["levels"]);
  v = await run(a, control(v, "edit"), ["enabled"]);
  v = await run(a, control(v, "check"));
  a.guild.ownerId = other;
  a.actor.permissions = new Bits();
  const denied = await run(a, control(v, "confirm"));
  assert.match(denied.content, /Manage Server/);
  assert.equal(settings.read(A, "levels").value.enabled, false);
  const first = settings.read(A, "levels");
  settings.save(A, "levels", first, { ...first.value, enabled: true }, other);
  assert.throws(() => settings.save(A, "levels", first, first.value, user), /changed/);
});

test("native XP modal and role picker stage exact values before confirmation", async (t) => {
  const { a, run, settings } = await fixture(t);
  let v = await run(a, control(await run(a), "section"), ["levels"]);
  async function modal(action, fields) {
    const dialog = await run(a, control(v, "edit"), [action]);
    assert.ok(dialog.components.every((c) => c.type === 18 && c.component.type === 4));
    v = await run(a, dialog.custom_id, [], {
      isModalSubmit: () => true,
      isMessageComponent: () => false,
      isFromMessage: () => true,
      fields: { getTextInputValue: (key) => fields[key] },
    });
  }
  await modal("xp", { xpMin: "21", xpMax: "32", cooldownSeconds: "90" });
  await modal("reward", { level: "8" });
  v = await run(a, control(v, "select:reward"), [a.role.id]);
  v = await run(a, control(v, "check"));
  await run(a, control(v, "confirm"));
  const saved = settings.read(A, "levels").value;
  assert.equal(saved.xpMin, 21);
  assert.deepEqual(saved.roleRewards, [{ roleId: a.role.id, requiredLevel: 8 }]);
});

test("resource validation rejects other guilds, privileged grants, high roles and missing permissions", async (t) => {
  const { a, b, settings, store } = await fixture(t);
  a.guild.channels.cache.set(b.channel.id, b.channel);
  await assert.rejects(
    validate(a, "welcome", { ...copyConfig(), channelId: b.channel.id }, settings),
    /this server/,
  );
  a.channel.permissionsFor = () => new Bits();
  await assert.rejects(
    validate(a, "welcome", { ...copyConfig(), channelId: a.channel.id }, settings),
    /View Channel/,
  );
  a.guild.channels.cache.clear();
  assert.equal(safeGrant(a.guild, a.role, store), true);
  for (const perm of [P.ManageWebhooks, P.MentionEveryone, P.Administrator, P.ManageRoles]) {
    a.role.permissions = new Bits(perm);
    assert.throws(() => checkRole(a, a.role.id, store, true), /participation/);
  }
  a.role.permissions = new Bits();
  a.bot.roles.highest.comparePositionTo = () => 0;
  assert.throws(() => checkRole(a, a.role.id, store, true), /above/);
  a.owner = false;
  a.actor.roles.highest.comparePositionTo = () => -1;
  assert.throws(() => checkRole(a, a.role.id, store, true), /below/);
});

test("ticket preview never posts, publication requires confirmation and stale panels cannot reserve", async (t) => {
  const { b, run, store } = await fixture(t);
  const v = await run(b, undefined, undefined, {
    commandName: "ticket",
    options: {
      getChannel: (k) => (k === "panel-channel" ? b.channel : k === "ticket-category" ? b.category : null),
      getRole: (k) => (k === "staff-role" ? b.role : null),
    },
  });
  assert.equal(b.sent.length, 0);
  assert.match(v.embeds[0].description, /Post a new/);
  await run(b, control(v, "confirm"));
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].embeds[0].toJSON().color, 0x808080);
  const config = store.getTicketConfig(B);
  assert.equal(config.enabled, true);
  assert.equal(config.panelChannelId, b.channel.id);
  let response;
  await new TicketService({ store }).create(
    {
      guild: b.guild,
      message: { id: other },
      editReply: async (r) => {
        response = r;
      },
    },
    "bug",
  );
  assert.match(response, /replaced/);
  assert.equal(store.database.prepare("SELECT COUNT(*) AS n FROM tickets").get().n, 0);
});

test("ticket privacy fails on extra grants, an everyone allow or a missing staff role", async (t) => {
  const { a, store } = await fixture(t);
  const v = { categoryId: a.category.id, staffRoleIds: [a.role.id] };
  await ticketResources(a, v, store);
  const rules = a.category.permissionOverwrites.cache;
  rules.set(other, rule(other));
  assert.equal(privateChannel(a.guild, a.category, v.staffRoleIds), false);
  rules.delete(other);
  rules.set(A, rule(A));
  await assert.rejects(ticketResources(a, v, store), /private/);
  await assert.rejects(ticketResources(a, { ...v, staffRoleIds: [other] }, store), /existing/);
});

test("no processing for unknown guilds, unverified guilds, foreign channels, duplicated interactions or DM actions", async (t) => {
  const { a, b, run, makeGuild, gateway } = await fixture(t);
  const c = makeGuild(outsider);
  assert.equal(await run(c), undefined);
  assert.equal(await run(a, undefined, undefined, { channel: b.channel }), undefined);
  assert.equal(await run(a, undefined, undefined, { inGuild: () => false, commandName: "mod" }), undefined);
  const dm = await run(a, undefined, undefined, { inGuild: () => false });
  assert.match(dm.content, /inside a server/);
  assert.ok(await run(a, undefined, undefined, { id: other }));
  assert.equal(await run(a, undefined, undefined, { id: other }), undefined);
  gateway.active.delete(A);
  assert.equal(await run(a), undefined);
  assert.throws(() => approvedIds(outsider));
  assert.throws(() => approvedIds(""));
});

test("a failed availability check stays closed until a successful refresh of that approved guild", async (t) => {
  const { a, b, gateway, makeGuild } = await fixture(t);
  const unknown = makeGuild(outsider);
  gateway.active.delete(outsider);
  let attempts = 0;
  a.guild.fetch = async () => {
    if (++attempts === 1) throw new Error("temporary timeout");
    return a.guild;
  };
  await assert.rejects(gateway.verify(a.guild), /timeout/);
  assert.equal(gateway.allows(a.guild), false);
  assert.equal(gateway.allows(b.guild), true);
  gateway.recoverInactive();
  await Promise.all([...gateway.pending]);
  assert.equal(gateway.allows(a.guild), true);
  assert.equal(gateway.allows(unknown.guild), false);
  assert.equal(attempts, 2);
});

test("branding covers panels, boosts and XP and logging drops arbitrary context", async (t) => {
  const { a, b } = await fixture(t);
  for (const ctx of [a, b]) {
    const { guild, actor } = ctx;
    const embeds = [
      buildTicketPanel({ guildId: guild.id }).embeds[0],
      buildBoosterThankYouEmbeds({ member: actor, message: "Thanks" })[0],
      buildRankEmbed({
        guild,
        clientUser: guild.client.user,
        user: { username: "name", displayAvatarURL: image },
        stats: { xp: 30, rank: 1, awardedMessages: 1 },
      }),
    ];
    for (const e of embeds) assert.equal(e.toJSON().color, studios[guild.id].color);
  }
  assert.deepEqual(
    safeContext({ guildId: A, message: "private", error: Error("sensitive"), token: "value", status: 400 }),
    { guildId: A, status: 400 },
  );
});

test("ticket creation installs explicit private overrides, and a failed reply cannot undo an open ticket", async (t) => {
  const { a, store } = await fixture(t);
  store.setTicketConfig({
    guildId: A,
    panelChannelId: a.channel.id,
    panelMessageId: other,
    categoryId: a.category.id,
    staffRoleIds: [a.role.id],
  });
  const service = new TicketService({
    store,
    client: a.guild.client,
    modLogService: { logTicketEvent: async () => true },
  });
  let creates = 0,
    deleted = 0;
  a.guild.channels.create = async (options) => {
    creates++;
    assert.equal(options.parent, a.category.id);
    assert.deepEqual(
      options.permissionOverwrites.map((o) => o.id),
      [A, user, a.role.id, botId],
    );
    assert.deepEqual(options.permissionOverwrites[0].deny, [P.ViewChannel]);
    const cache = new Map(
      options.permissionOverwrites.map((o) => [
        o.id,
        { id: o.id, allow: new Bits(o.allow), deny: new Bits(o.deny) },
      ]),
    );
    return {
      ...a.channel,
      id: outsider,
      parentId: a.category.id,
      permissionOverwrites: { cache },
      delete: async () => {
        deleted++;
      },
    };
  };
  const i = {
    guild: a.guild,
    channelId: a.channel.id,
    message: { id: other, author: { id: botId } },
    user: { id: user },
    editReply: async () => {
      throw Error("reply expired");
    },
  };
  await assert.rejects(service.create(i, "bug"), /expired/);
  assert.equal(store.getTicketByChannel(A, outsider).status, "open");
  await service.create({ ...i, editReply: async (message) => assert.match(message, /already/) }, "bug");
  assert.equal(creates, 1);
  assert.equal(deleted, 0);
});

test("cancelling deletion invalidates the matching ticket confirmation", async (t) => {
  const { a, store } = await fixture(t);
  const ticket = { guildId: A, id: 1, status: "open", creatorId: user };
  store.getTicketByChannel = () => ticket;
  store.getTicketConfig = () => ({ staffRoleIds: [a.role.id] });
  const service = new TicketService({ store });
  service.delete = async () => assert.fail("Cancelled ticket was deleted");
  let reply;
  const i = {
    user: a.actor.user, guild: a.guild, channelId: a.category.id, inGuild: () => true,
    deferReply: async () => {}, editReply: async (value) => { reply = value; },
  };
  await service.confirmDelete(i, ticket);
  const [confirm, cancel] = reply.components[0].toJSON().components;
  await service.handleButton({ ...i, customId: cancel.custom_id });
  assert.match(reply, /cancelled/);
  await service.handleButton({ ...i, customId: confirm.custom_id });
  assert.match(reply, /expired/);
});

test("AI shortcut validates provider and channel and saves only after a private review", async (t) => {
  const { a, run, settings, setup } = await fixture(t);
  const options = { commandName: "ai", options: { getString: () => "channel", getChannel: () => a.channel } };
  setup.ai.enabled = false;
  const blocked = await run(a, undefined, undefined, options);
  assert.match(blocked.embeds[0].description, /operator/);
  setup.ai.enabled = true;
  const v = await run(a, undefined, undefined, options);
  assert.match(v.embeds[0].description, /Gemini/);
  assert.equal(settings.read(A, "ai").value.channelId, null);
  await run(a, control(v, "confirm"));
  assert.equal(settings.read(A, "ai").value.channelId, a.channel.id);
});

test("privileged or staff-only roles become ineligible even after earlier setup", async (t) => {
  const { a, store } = await fixture(t);
  a.category.permissionsFor = () => new Bits();
  assert.equal(safeGrant(a.guild, a.role, store), false);
  a.guild.channels.cache.clear();
  store.setAutomodRole(A, a.role.id, "bypass");
  assert.equal(safeGrant(a.guild, a.role, store), false);
});

test("bound modal times out and malformed settings do not overwrite another feature", async (t) => {
  const { a, run, setup, settings } = await fixture(t);
  const view = await run(a, control(await run(a), "section"), ["levels"]);
  const dialog = await run(a, control(view, "edit"), ["xp"]);
  setup.now = () => Date.now() + 700000;
  const stale = await run(a, dialog.custom_id, [], { isModalSubmit: () => true });
  assert.match(stale.content, /expired/);
  assert.equal(settings.read(A, "levels").revision, 0);
});

test("only observed eligible joins receive a deferred role, once and only in that guild", async (t) => {
  const { a, b, store } = await fixture(t);
  const service = new AutoRoleService({
    client: a.guild.client,
    store,
    logger: { info() {}, warn() {}, error() {} },
  });
  const grants = [];
  for (const ctx of [a, b]) {
    store.setAutoRole(ctx.guild.id, ctx.role.id);
    store.setAutoRoleEnabled(ctx.guild.id, true);
    ctx.actor.joinedTimestamp = Date.now();
    ctx.guild.verificationLevel = 1;
    ctx.guild.channels.cache.clear();
    ctx.actor.roles.add = async (role) => grants.push(role.id);
  }
  await service.resume(a.actor, true);
  assert.deepEqual(grants, []);
  a.actor.pending = true;
  await service.observeJoin(a.actor);
  await service.resume(a.actor, true);
  a.actor.pending = false;
  await service.resume(a.actor);
  await service.resume(b.actor, true);
  assert.deepEqual(grants, []);
  await service.resume(a.actor, true);
  await service.resume(a.actor, true);
  assert.deepEqual(grants, [a.role.id]);
});

async function roleGateway(t) {
  const { a, b, gateway, store, run } = await fixture(t);
  const events = new EventEmitter();
  const client = gateway.client;
  client.on = events.on.bind(events);
  const logger = gateway.logger;
  const autorole = new AutoRoleService({ client, store, logger });
  const health = new OnboardingService({ client, store, logger });
  const grants = [];
  for (const ctx of [a, b]) {
    ctx.guild.verificationLevel = 1;
    ctx.actor.joinedTimestamp = Date.now();
    ctx.guild.channels.cache.clear();
    ctx.actor.roles.add = async (role) => grants.push(role.id);
    store.setAutoRole(ctx.guild.id, ctx.role.id);
    store.setAutoRoleEnabled(ctx.guild.id, true);
  }
  Object.assign(gateway.services, {
    autorole,
    welcome: { async handleMemberJoin() { throw new Error("Welcome unavailable"); } },
    levels: { async handleMessage() {} },
    automod: { async handleMessage() { return false; } },
  });
  gateway.attach();
  const emit = async (event, ...args) => {
    events.emit(event, ...args);
    await Promise.all([...gateway.pending]);
  };
  return { a, b, gateway, store, run, emit, grants, health, autorole };
}

test("TwinShift at Low grants immediately even if welcome fails, without changing the other studio", async (t) => {
  const { a, b, emit, grants, health, run } = await roleGateway(t);
  await emit(Events.GuildMemberAdd, a.actor);
  await emit(Events.GuildMemberAdd, b.actor);
  await emit(Events.GuildMemberAdd, b.actor);
  assert.deepEqual(grants, [b.role.id]);
  assert.match(await health.autoRoleHealth(b.guild), /On join.*Low verification.*\nPending joins: 0/);
  assert.match(await health.autoRoleHealth(a.guild), /first eligible message.*\nPending joins: 1/);
  const editor = await run(b, control(await run(b), "section"), ["autorole"]);
  assert.match(editor.embeds[0].description, /On join/);
  await emit(Events.MessageCreate, {
    guild: a.guild, guildId: A, member: a.actor, channel: a.channel, id: other, author: a.actor.user,
  });
  assert.deepEqual(grants, [b.role.id, a.role.id]);
});

test("TwinShift waits for screening, resumes uncached members and respects stronger verification", async (t) => {
  const { b, emit, grants, autorole } = await roleGateway(t);
  const member = b.actor;
  member.pending = true;
  await emit(Events.GuildMemberAdd, member);
  await autorole.resume(member, true);
  assert.deepEqual(grants, []);
  member.pending = false;
  await emit(Events.GuildMemberUpdate, { ...member, pending: true }, member);
  assert.deepEqual(grants, [b.role.id]);
  member.joinedTimestamp++;
  member.pending = true;
  await emit(Events.GuildMemberAdd, member);
  member.pending = false;
  await emit(Events.GuildMemberAvailable, member);
  assert.equal(grants.length, 2);
  member.joinedTimestamp++;
  b.guild.verificationLevel = 2;
  await emit(Events.GuildMemberAdd, member);
  assert.equal(grants.length, 2);
  await autorole.resume(member, true);
  assert.equal(grants.length, 3);
});

test("pending joins expire at use and cannot undo manual grants or a newer rejoin", async (t) => {
  const { a, b, emit, grants, autorole } = await roleGateway(t);
  await emit(Events.GuildMemberAdd, a.actor);
  a.actor.roles.cache.set(a.role.id, a.role);
  await emit(Events.GuildMemberUpdate, a.actor, a.actor);
  a.actor.roles.cache.clear();
  await autorole.resume(a.actor, true);
  b.actor.joinedTimestamp -= 8 * 86400000;
  await emit(Events.GuildMemberAdd, b.actor);
  assert.deepEqual(grants, []);
  const old = { ...a.actor };
  a.actor.joinedTimestamp++;
  await emit(Events.GuildMemberAdd, a.actor);
  await emit(Events.GuildMemberRemove, old);
  await autorole.observeJoin(old);
  await autorole.resume(a.actor, true);
  assert.deepEqual(grants, [a.role.id]);
});

test("leaving during permission checks, a role promotion and a private overwrite all prevent grants", async (t) => {
  const { b, emit, grants, autorole, health } = await roleGateway(t);
  const joining = autorole.observeJoin(b.actor);
  autorole.forget(b.actor);
  await joining;
  b.actor.joinedTimestamp++;
  b.bot.roles.highest.comparePositionTo = () => 0;
  await emit(Events.GuildMemberAdd, b.actor);
  assert.match(await health.autoRoleHealth(b.guild), /above/);
  b.bot.roles.highest.comparePositionTo = () => 1;
  b.category.permissionsFor = () => new Bits();
  b.guild.channels.cache.set(b.category.id, b.category);
  await autorole.resume(b.actor, true);
  assert.match(await health.autoRoleHealth(b.guild), /Blocked/);
  assert.deepEqual(grants, []);
});

test("AutoMod and all non-publishing settings round trip through saved per-guild sections", async (t) => {
  const { a, settings } = await fixture(t);
  for (const [section, changes] of Object.entries({
    automod: {
      dryRun: true,
      roles: [{ kind: "invite", roleId: a.role.id }],
      channels: [{ mode: "exempt", channelId: a.channel.id }],
      words: [
        {
          term: "example",
          word: "example",
          severity: 2,
          category: "custom",
          normalized: true,
          actionOverride: null,
        },
      ],
      categories: { custom: { enabled: true, action: "warn" } },
    },
    modlog: { channelId: a.channel.id, enabled: true },
    booster: { channelId: a.channel.id, roleId: a.role.id, enabled: true },
    autorole: { roleId: a.role.id, enabled: true },
    commands: { poll: false },
  })) {
    const before = settings.read(A, section);
    const other = settings.read(B, section);
    const next = { ...before.value, ...changes };
    const after = settings.save(A, section, before, next, user);
    assert.deepEqual(after.value, next);
    assert.deepEqual(settings.read(B, section), other);
    const previous = JSON.parse(settings.history(A, section)[0].previous);
    assert.deepEqual(settings.save(A, section, after, previous, user).value, before.value);
  }
});
