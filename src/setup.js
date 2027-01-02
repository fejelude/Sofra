import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { PermissionFlagsBits as P, MessageFlags } from "discord.js";
import { authority, SetupError, studio, validGuild } from "./studios.js";
import { sections } from "./settings.js";
import { SECTION_NAMES } from "./shared-config.js";
import { buildTicketPanel } from "./ticket/service.js";
import { welcomePreview } from "./welcome/service.js";
import {
  button,
  controls,
  form,
  hints,
  menu,
  row,
  submitForm,
  summary,
  updateDraft,
} from "./setup-controls.js";
import { validate } from "./validate.js";
import { assignmentTiming } from "./autorole/role.js";

const prefix = "studio:";
const expired = "This control expired or belongs to another session. Open /sofra → Setup again.";
const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };

export class Setup {
  constructor({ settings, client, approved, ai, logger, now = Date.now }) {
    Object.assign(this, { settings, client, approved, ai, logger, now });
    this.sessions = new Map();
  }

  handles(i) {
    return (
      i.customId?.startsWith(prefix) ||
      i.customId === "sofra:onboarding:setup" ||
      (i.isChatInputCommand() &&
        (["ai", "ticket"].includes(i.commandName) ||
          (i.commandName === "sofra" && i.options.getString("view") === "setup")))
    );
  }

  remember(s) {
    for (const [key, session] of this.sessions) if (session.expires <= this.now()) this.sessions.delete(key);
    while (this.sessions.size >= 150) this.sessions.delete(this.sessions.keys().next().value);
    const key = randomUUID();
    this.sessions.set(key, s);
    s.prefix = prefix + key + ":";
  }

  async context(id, actorId) {
    const guild = this.client.guilds.cache.get(id);
    if (!validGuild(this.client, this.approved, guild, id))
      throw new SetupError("This server is unavailable.");
    return authority(guild, actorId).catch(() => {
      throw new SetupError("Sofra could not verify your current Manage Server permission.");
    });
  }

  async handleInteraction(i) {
    if (!this.handles(i)) return false;
    const id = i.guildId,
      user = i.user.id;
    const [, key, action, field] = i.customId?.startsWith(prefix) ? i.customId.split(":") : [];
    const s = key ? this.sessions.get(key) : { id, user, expires: this.now() + 600_000 };
    if (!s || id !== s.id || s.user !== user || s.expires <= this.now()) {
      await i.reply({ ...ephemeral, content: expired });
      return true;
    }

    // Consume a revision of the private controls before awaiting any requests.
    if (key) this.sessions.delete(key);
    const choice = i.values?.[0];
    const modal = action === "edit" && Object.hasOwn(sections, s.section) && form(s, choice);
    let authorized = false;
    try {
      if (!modal) {
        if (i.isMessageComponent() || (i.isModalSubmit() && i.isFromMessage())) await i.deferUpdate();
        else await i.deferReply({ flags: MessageFlags.Ephemeral });
      }
      const context = await this.context(id, user);
      authorized = true;
      if (modal) {
        this.sessions.set(key, s);
        await i.showModal(modal);
        return true;
      }
      this.remember(s);
      s.notice = null;
      if (!key) await this.begin(i, s, context);
      else await this.step(s, action, field, choice, i, context);
      await i.editReply(await this.view(s, context));
    } catch (error) {
      const content =
        error instanceof SetupError
          ? error.message
          : "Could not complete this step. Check permissions and storage, then reopen Setup.";
      if (!(error instanceof SetupError)) this.logger.error("SETUP_FAILED", "", error, { guildId: id });
      if (
        authorized &&
        i.deferred &&
        error instanceof SetupError &&
        s.section &&
        action !== "confirm" &&
        action !== "keep"
      ) {
        s.review = false;
        s.publish = false;
        s.notice = content;
        await i.editReply(this.editor(s, { guild: i.guild }));
      } else if (i.deferred) await i.editReply({ content, components: [], embeds: [] });
      else if (!i.replied) await i.reply({ ...ephemeral, content });
    }
    return true;
  }

  select(s, section) {
    const before = this.settings.read(s.id, section);
    Object.assign(s, {
      section,
      before,
      value: structuredClone(before.value),
      review: false,
      publish: false,
      history: false,
      pick: null,
      log: null,
      remote: null,
      page: 0,
    });
  }

  async begin(i, s, context) {
    s.personal = this.settings.personalGuildId === s.id && !studio(s.id).mono;
    s.owner = context.owner;
    if (i.commandName === "ai") {
      this.select(s, "ai");
      const action = i.options.getString("action");
      if (action === "disable" || action === "channel") {
        s.value.channelId = action === "disable" ? null : i.options.getChannel("channel", true).id;
        await this.preview(s, context);
      }
    } else if (i.commandName === "ticket") {
      this.select(s, "tickets");
      Object.assign(s.value, {
        panelChannelId: i.options.getChannel("panel-channel", true).id,
        categoryId: i.options.getChannel("ticket-category", true).id,
        staffRoleIds: [
          ...new Set(
            ["staff-role", "staff-role-2", "staff-role-3", "staff-role-4", "staff-role-5"]
              .map((key) => i.options.getRole(key)?.id)
              .filter(Boolean),
          ),
        ],
        enabled: true,
        panelMessageId: null,
      });
      const logs = i.options.getChannel("staff-logs");
      if (logs)
        s.log = {
          before: this.settings.read(s.id, "modlog"),
          value: { guildId: s.id, enabled: true, channelId: logs.id },
        };
      s.publish = true;
      await this.preview(s, context);
    }
  }

  async step(s, action, field, choice, i, context) {
    s.owner = context.owner;
    if (action === "servers") {
      s.section = null;
      s.server = null;
    } else if (action === "server") {
      await this.context(choice, s.user);
      s.server = choice;
    } else if (action === "section") {
      this.select(s, choice);
    } else if (action === "check") {
      await this.preview(s, context);
    } else if (action === "back") {
      Object.assign(s, { review: false, publish: false, pick: null, history: false, remote: null, page: 0 });
    } else if (action === "cancel") {
      this.select(s, s.section);
      s.notice = "Draft discarded. Saved settings are unchanged.";
    } else if (action === "history") {
      s.history = true;
    } else if (action === "restore") {
      const item = this.settings.history(s.id, s.section).find((r) => String(r.revision) === choice);
      if (!item) throw new SetupError(expired);
      s.value = JSON.parse(item.previous);
      s.log = null;
      s.history = false;
      await this.preview(s, context);
    } else if (action === "dashboard") {
      if (!context.owner || !SECTION_NAMES.includes(s.section))
        throw new SetupError("Only the server owner can resolve dashboard differences.");
      const raw = (await this.settings.shared.readRemoteDocument(s.id))[s.section];
      const incoming = raw ? JSON.parse(raw) : null;
      if (!incoming || (incoming.guildId && incoming.guildId !== s.id))
        throw new SetupError("No verified dashboard section is available.");
      if (isDeepStrictEqual(incoming, s.before.value)) throw new SetupError("The settings already match.");
      s.log = null;
      const value = structuredClone(s.before.value);
      for (const k of Object.keys(value)) if (Object.hasOwn(incoming, k)) value[k] = incoming[k];
      s.remote = { raw };
      s.value = value;
      await this.preview(s, context);
    } else if (action === "next" || action === "previous") {
      s.page += action === "next" ? 1 : -1;
    } else if (action === "confirm" || action === "keep") {
      if (!s.review || (action === "keep" && !s.remote)) throw new SetupError(expired);
      await this.settings.shared.enqueue(s.id, () => this.commit(s, action));
      this.select(s, s.section);
      s.notice =
        action === "keep"
          ? "Discord settings copied to the dashboard."
          : "Saved · revision " + s.before.revision;
    } else {
      if (s.review) throw new SetupError(expired);
      if (action === "submit") submitForm(s, field, i);
      else updateDraft(s, action, field ?? choice, i.values);
      if (s.publish) await this.preview(s, context);
    }
  }

  async check(s, context) {
    if (s.log) await validate(context, "modlog", s.log.value, this.settings);
    return validate(context, s.section, s.value, this.settings, {
      aiReady: this.ai.enabled,
      publish: s.publish,
    });
  }

  async preview(s, context) {
    await this.check(s, context);
    s.review = true;
    s.page = 0;
  }

  async commit(s, action) {
    const context = await this.context(s.id, s.user);
    const { panel } = await this.check(s, context);
    const { shared } = this.settings;
    const stale = () =>
      !isDeepStrictEqual(s.before, this.settings.read(s.id, s.section)) ||
      (s.log && !isDeepStrictEqual(s.log.before, this.settings.read(s.id, "modlog")));
    if (stale())
      throw new SetupError(
        "Another admin changed this section. Discard the draft and review the new settings.",
      );
    if (s.remote) {
      if (!context.owner) throw new SetupError("Only the owner can resolve differences.");
      if (action === "keep") {
        if (!(await shared.compareWrite(s.id, s.section, s.remote.raw, s.before.value)))
          throw new SetupError("The dashboard changed. Refresh before replacing it.");
        return;
      }
      if ((await shared.readRemoteDocument(s.id))[s.section] !== s.remote.raw)
        throw new SetupError("Dashboard changed. Review again.");
    }
    let sent;
    if (s.publish) {
      sent = await panel.send(buildTicketPanel(s.value));
      s.value.panelMessageId = sent.id;
    }
    try {
      // No await between the final revision check and local commits.
      if (stale()) throw new SetupError("Settings changed. Reopen Setup.");
      this.settings.save(s.id, s.section, s.before, s.value, s.user, s.log);
      if (s.section === "ai") this.ai.forget(s.id);
    } catch (error) {
      // Uncommitted panels are inert. Never delete an earlier working panel.
      if (sent)
        await sent
          .delete()
          .catch(() => this.logger.warn("PANEL_REVIEW_REQUIRED", "", { guildId: s.id, messageId: sent.id }));
      throw error;
    }
  }

  frame(s, title, description, components, extra = []) {
    const brand = studio(s.id);
    return {
      content: null,
      allowedMentions: { parse: [] },
      embeds: [
        {
          color: brand.color,
          title: title + (brand.mono ? "" : " ♡"),
          description: description.slice(0, 3900),
          footer: { text: brand.name + " · Private setup · 10 min" },
        },
        ...extra,
      ],
      components,
    };
  }

  async view(s, context) {
    if (s.section) return this.editor(s, context);
    if (s.server && s.server !== s.id)
      return this.frame(
        s,
        studio(s.server).name,
        "Open that server and run /sofra → Setup there. Discord’s channel and role selectors are local to each server.",
        [row(button(s, "servers", "Back"))],
      );
    const choices = {};
    await Promise.all(
      this.approved.map(async (id) => {
        try {
          if (id !== s.id) await this.context(id, s.user);
          choices[id] = studio(id).name + (id === s.id ? " · current" : "");
        } catch {
          /* Do not reveal a server the actor cannot administer. */
        }
      }),
    );
    const status = Object.entries(sections).map(([key, label]) => {
      const v = this.settings.read(s.id, key).value;
      return (
        label +
        "  ·  " +
        (key === "commands" ? "Individual switches" : (v.enabled ?? v.channelId) ? "On" : "Off")
      );
    });
    if (this.settings.shared.enabled)
      status.push("\n**Website** · " + (this.settings.shared.status.get(s.id) ?? "Awaiting check"));
    if (context.bot.permissions.has(P.Administrator))
      status.push("\n**Review access** · Sofra has Administrator. Channel restrictions cannot limit it.");
    return this.frame(
      s,
      "Set up Sofra",
      "Choose a feature. You’ll review changes before saving.\n\n" + status.join("\n"),
      [menu(s, "server", "Select a server", choices), menu(s, "section", "Configure this server", sections)],
    );
  }

  editor(s, context) {
    const back = button(s, "back", "Back");
    const discard = button(s, "cancel", "Discard");
    const title = sections[s.section] + " · v" + s.before.revision;
    if (s.history) {
      const entries = this.settings.history(s.id, s.section);
      const options = Object.fromEntries(entries.map((e) => [e.revision, "Restore before v" + e.revision]));
      return this.frame(
        s,
        title,
        entries
          .map(
            (e) =>
              "v" + e.revision + " · <@" + e.actor_id + "> · <t:" + Math.floor(e.changed_at / 1000) + ":R>",
          )
          .join("\n") || "No changes recorded.",
        [...(entries.length ? [menu(s, "restore", "Preview earlier settings", options)] : []), row(back)],
      );
    }
    const notice = s.notice ? "**" + s.notice + "**\n\n" : "";
    const timing = s.section === "autorole" ? "\n" + assignmentTiming(context.guild) : "";
    const hint = hints[s.section] + timing + "\n\n";
    if (!s.review) {
      const buttons = [
        button(s, "check", "Preview", 1),
        button(s, "history", "History"),
        discard,
        button(s, "servers", "All features"),
      ];
      if (s.owner && this.settings.shared.enabled && SECTION_NAMES.includes(s.section))
        buttons.push(button(s, "dashboard", "Compare website"));
      return this.frame(
        s,
        title,
        notice +
          hint +
          summary(s.value) +
          (isDeepStrictEqual(s.value, s.before.value) ? "" : "\n\n**Unsaved draft**"),
        [...controls(s), row(...(s.pick ? [back, discard] : buttons))],
      );
    }
    const preview = [];
    if (s.publish) preview.push(...buildTicketPanel(s.value).embeds);
    if (s.section === "welcome" && context)
      preview.push(welcomePreview(context.actor, this.client.user, s.value));
    const diff =
      summary(s.value, s.before.value) +
      (s.log ? "\nEnable staff logs in <#" + s.log.value.channelId + ">." : "");
    const size = preview.length ? 900 : 2800;
    const pages = Math.ceil(diff.length / size);
    s.page = Math.min(pages - 1, Math.max(0, s.page));
    const confirm = button(
      s,
      "confirm",
      s.publish ? "Publish panel & save" : s.remote ? "Import website" : "Confirm changes",
      1,
    );
    const actions = [back, discard];
    if (s.page === pages - 1) actions.unshift(confirm);
    if (s.remote && s.page === pages - 1) actions.push(button(s, "keep", "Replace website with Discord"));
    const nav = pages > 1 ? [row(button(s, "previous", "Previous"), button(s, "next", "Next"))] : [];
    return this.frame(
      s,
      "Review · " + title,
      hint +
        (s.publish ? "**Post a new public panel in <#" + s.value.panelChannelId + ">**\n" : "") +
        (s.remote
          ? "Current Discord settings → website settings. Import saves the right side to Discord. Replace overwrites this website section.\n"
          : "") +
        diff.slice(s.page * size, (s.page + 1) * size) +
        (pages > 1 ? "\nPage " + (s.page + 1) + "/" + pages : ""),
      [...nav, row(...actions)],
      preview,
    );
  }
}
