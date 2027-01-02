import { Events, MessageFlags, PermissionFlagsBits as P } from "discord.js";
import { present } from "./brand.js";
import { validGuild, snowflake, mono } from "./studios.js";
import { claimEvent } from "./writer.js";

const privateReply = (content) => ({
  content,
  flags: MessageFlags.Ephemeral,
  allowedMentions: { parse: [] },
});

export class Gateway {
  constructor({ client, approved, store, settings, services, logger, personalGuildId }) {
    Object.assign(this, { client, approved, store, settings, services, logger, personalGuildId });
    this.active = new Set();
    this.verifying = new Set();
    this.pending = new Set();
    this.busy = new Set();
    this.stopped = false;
  }

  allows(guild, id = guild?.id) {
    return !this.stopped && this.active.has(id) && validGuild(this.client, this.approved, guild, id);
  }

  async verify(guild) {
    if (this.stopped || !guild || !this.approved.includes(guild.id) || this.verifying.has(guild.id)) return;
    this.active.delete(guild.id);
    this.verifying.add(guild.id);
    try {
      await Promise.all([
        guild.fetch(),
        guild.roles.fetch(),
        guild.channels.fetch(),
        guild.members.fetchMe({ force: true }),
      ]);
      if (!this.stopped && validGuild(this.client, this.approved, guild)) this.active.add(guild.id);
    } finally {
      this.verifying.delete(guild.id);
    }
  }

  // A failed GuildAvailable refresh otherwise leaves dispatch off until restart.
  recoverInactive() {
    for (const id of this.approved) {
      const guild = this.client.guilds.cache.get(id);
      if (guild?.available && !this.allows(guild) && !this.verifying.has(id)) {
        this.run(() => this.verify(guild));
      }
    }
  }

  run(task) {
    if (this.stopped) return;
    const promise = Promise.resolve()
      .then(task)
      .catch((error) => this.logger.error("GATEWAY_FAILURE", "", error));
    this.pending.add(promise);
    return promise.finally(() => this.pending.delete(promise));
  }

  async stop() {
    this.stopped = true;
    await Promise.allSettled([...this.pending]);
  }

  attach() {
    const on = (event, handler) => this.client.on(event, (...args) => this.run(() => handler(...args)));
    const { welcome, autorole, booster, levels, logs, tickets, moderation, automod, ai } = this.services;
    on(Events.InteractionCreate, (i) => this.interaction(i));
    on(Events.GuildCreate, (guild) => this.verify(guild));
    on(Events.GuildAvailable, (guild) => this.verify(guild));
    for (const event of [Events.GuildUnavailable, Events.GuildDelete])
      on(event, (guild) => {
        if (this.active.delete(guild.id)) ai.forget(guild.id);
      });
    on(Events.GuildMemberAdd, (member) => {
      if (
        !this.allows(member.guild) ||
        member.user.bot ||
        !member.joinedTimestamp ||
        !claimEvent(this.store.database, member.guild.id, "join:" + member.id + ":" + member.joinedTimestamp)
      )
        return;
      // Track both tasks until completion even when the other one rejects.
      this.run(() => welcome.handleMemberJoin(member));
      return autorole.observeJoin(member);
    });
    on(Events.GuildMemberRemove, (member) => {
      if (this.allows(member.guild)) autorole.forget(member);
    });
    // discord.js emits Available instead of Update when the prior member is
    // uncached, e.g. screening finishes after a restart.
    on(Events.GuildMemberAvailable, (member) => {
      if (this.allows(member.guild)) return autorole.resume(member);
    });
    on(Events.GuildMemberUpdate, async (old, member) => {
      const guild = member.guild;
      if (!this.allows(guild) || old.guild.id !== guild.id || old.id !== member.id || member.user.bot) return;
      await autorole.resume(member, false, old);
      if (
        Boolean(old.premiumSinceTimestamp) !== Boolean(member.premiumSinceTimestamp) &&
        claimEvent(
          this.store.database,
          guild.id,
          ["boost", member.id, old.premiumSinceTimestamp, member.premiumSinceTimestamp].join(":"),
        )
      )
        await booster.handleMemberUpdate(old, member);
    });
    on(Events.MessageCreate, (message) => this.message(message));
    on(Events.MessageUpdate, async (_, edit) => {
      if (!this.allows(edit.guild, edit.guildId)) return;
      const message = edit.partial ? await edit.fetch() : edit;
      if (
        !this.allows(message.guild, edit.guildId) ||
        message.channel?.guildId !== edit.guildId ||
        !message.editedTimestamp ||
        !claimEvent(this.store.database, edit.guildId, "edit:" + message.id + ":" + message.editedTimestamp)
      )
        return;
      await automod.handleMessage(message);
    });
    on(Events.GuildRoleDelete, (role) => {
      if (!this.allows(role.guild)) return;
      levels.handleRoleDelete(role);
      autorole.handleRoleDelete(role);
      booster.handleRoleDelete(role);
    });
    on(Events.ChannelUpdate, (_, channel) => {
      const guild = channel.guild;
      if (this.allows(guild, channel.guildId) &&
          this.store.getAiConfig(guild.id).channelId === channel.id &&
          !channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)) {
        ai.forget(guild.id);
      }
    });
    on(Events.ChannelDelete, (channel) => {
      if (!this.allows(channel.guild, channel.guildId)) return;
      booster.handleChannelDelete(channel);
      if (this.store.getAiConfig(channel.guildId).channelId === channel.id) ai.forget(channel.guildId);
      return Promise.all([moderation, logs, tickets].map((service) => service.handleChannelDelete(channel)));
    });
    on(Events.GuildAuditLogEntryCreate, (entry, guild) => {
      if (!this.allows(guild) || !claimEvent(this.store.database, guild.id, "audit:" + entry.id)) return;
      return logs.handleAuditLogEntry(entry, guild);
    });
  }

  async message(message) {
    const { guild, guildId: id, member, channel } = message;
    if (
      !this.allows(guild, id) ||
      !snowflake(id) ||
      channel?.guildId !== id ||
      message.author.bot ||
      message.webhookId ||
      message.system ||
      (member && (member.guild.id !== id || member.id !== message.author.id)) ||
      !claimEvent(this.store.database, id, "message:" + message.id)
    )
      return;
    const { automod, levels, ai, personal, autorole } = this.services;
    if (await automod.handleMessage(message)) return;
    if (member) await autorole.resume(member, true);
    await levels.handleMessage(message);
    if (this.store.getAiConfig(id).channelId === channel.id) {
      const canReply = () => {
        const current = guild.channels.cache.get(channel.id);
        return this.allows(guild, id) && current?.guildId === id &&
          current.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel) &&
          current.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.ReadMessageHistory]) &&
          !this.store.getTicketByChannel(id, channel.id) &&
          this.store.getModLogConfig(id).channelId !== channel.id;
      };
      if (!canReply()) return;
      if (await ai.handleMessage(message, canReply)) return;
    }
    if (!mono(id) && id === this.personalGuildId && this.settings.read(id, "commands").value.personal)
      await personal.handleMessage(message);
  }

  async interaction(raw) {
    const i = present(raw);
    if (!i.inGuild()) {
      if (i.isChatInputCommand() && i.commandName === "sofra")
        await i.reply(privateReply("Open /sofra inside a server to see commands and settings."));
      return;
    }
    const id = i.guildId;
    if (
      !this.allows(i.guild, id) ||
      !snowflake(id) ||
      i.channel?.guildId !== id ||
      !snowflake(i.id) ||
      !claimEvent(this.store.database, id, "interaction:" + i.id)
    )
      return;
    const name = i.isModalSubmit() && i.customId.startsWith("sofra_embed:") ? "embed" : i.commandName;
    const switches = this.settings.read(id, "commands").value;
    if (Object.hasOwn(switches, name) && !switches[name]) {
      await i.reply(privateReply("This command is paused in /sofra → Setup."));
      return;
    }
    const ticket = i.customId?.startsWith("ticket:");
    const locked = ticket || ["mod", "purge"].includes(name);
    const key =
      id +
      ":" +
      (ticket
        ? "ticket:" + i.channelId + (i.customId.startsWith("ticket:create:") ? ":" + i.user.id : "")
        : "moderation");
    if (locked && this.busy.has(key)) {
      await i.reply(privateReply("An action is already in progress. Check its result before retrying."));
      return;
    }
    if (locked) this.busy.add(key);
    try {
      const { setup, onboarding, levels, tickets, moderation, community } = this.services;
      for (const handler of [setup, onboarding, levels, tickets, moderation, community]) {
        if (await handler.handleInteraction(i)) return;
      }
      if (i.isRepliable()) await i.reply(privateReply("This command has moved. Open /sofra → Setup."));
    } catch (error) {
      this.logger.error("INTERACTION_FAILED", "", error, { guildId: id });
      const reply = privateReply(
        "Request interrupted. Check its result and /sofra → Health before retrying.",
      );
      if (i.deferred || i.replied) await i.followUp(reply).catch(() => {});
      else if (i.isRepliable()) await i.reply(reply).catch(() => {});
    } finally {
      if (locked) this.busy.delete(key);
    }
  }
}
