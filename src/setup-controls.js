import { ChannelType as T, escapeMarkdown } from "discord.js";
import { isDeepStrictEqual } from "node:util";
import { CATEGORIES, ACTIONS, PRESETS } from "./automod/words.js";
import { defaultCategorySettings, detectContent } from "./automod/detector.js";
import { mono, SetupError } from "./studios.js";
import { sections } from "./settings.js";

export const row = (...components) => ({ type: 1, components });
export const button = (s, action, label, style = 2) => ({
  type: 2,
  custom_id: s.prefix + action,
  label,
  style: mono(s.id) ? 2 : style,
});
export const menu = (s, action, placeholder, choices) =>
  row({
    type: 3,
    custom_id: s.prefix + action,
    placeholder,
    options: Object.entries(choices).map(([value, label]) => ({ value, label: label.slice(0, 100) })),
  });

const labels = {
  enabled: "Feature",
  channelId: "Channel",
  roleId: "Role",
  panelChannelId: "Panel channel",
  categoryId: "Private category",
  panelMessageId: "Panel message",
  staffRoleIds: "Staff roles",
  notificationChannelId: "Level announcements",
  randomMessages: "Built-in messages",
  types: "Ticket types",
  bug: "Bug reports",
  report: "Member reports",
  other: "Other questions",
  personal: "Personal reactions",
  linksEnabled: "Block links",
  invitesEnabled: "Block invites",
  strikesEnabled: "Record strikes",
  dryRun: "Log only",
  spamEnabled: "Spam checks",
  thumbnailMode: "Member thumbnail",
  roleRewards: "Role rewards",
  words: "Custom rules",
  roles: "Role rules",
  channels: "Channel rules",
  categories: "Content filters",
  mod: "/mod",
  poll: "/poll",
  meme: "/meme",
  purge: "/purge",
  info: "/info",
  embed: "/embed",
};
const forms = {
  copy: [
    "Welcome text",
    ["embedTitle", "Title", 256],
    ["messageTemplate", "Message with placeholders", 1800],
    ["embedDescription", "Optional description replaces message", 4000],
  ],
  design: [
    "Appearance",
    ["color", "Hex color, e.g. #f4a7c2", 7],
    ["imageUrl", "Optional public HTTPS image URL", 500],
  ],
  xp: [
    "Earning XP",
    ["xpMin", "Minimum XP (1–100)", 3],
    ["xpMax", "Maximum XP (1–100)", 3],
    ["cooldownSeconds", "Cooldown in seconds (15–3600)", 4],
  ],
  reward: ["Level reward", ["level", "Unlock at level 1–1000, or 0 to remove", 4]],
  limits: [
    "AutoMod limits",
    ["messageLimit", "Messages in ten seconds (3–20)", 2],
    ["mentionLimit", "Mentions per message (3–20)", 2],
    ["warningCooldownSeconds", "Warning cooldown in seconds (5–600)", 3],
    ["escalationThreshold", "Violations in five minutes (2–20)", 2],
    ["timeoutMinutes", "Timeout in minutes (0–1440, 0 disables)", 4],
  ],
  word: [
    "Custom filter",
    ["term", "Word or phrase to change", 100],
    ["severity", "1–4 severity, 0 to allow, blank to remove", 1],
    ["category", "Optional category, default custom", 30],
    ["actionOverride", "Optional action, e.g. delete_warn", 30],
  ],
  test: ["Private filter test", ["sample", "Sample text (never sent or saved)", 1000]],
};
const actions = {
  welcome: { copy: "Edit welcome text", design: "Color and image", thumb: "Switch member thumbnail" },
  autorole: { clear: "Remove role and disable" },
  booster: { clear: "Clear destinations and disable" },
  levels: {
    xp: "Edit XP and cooldown",
    reward: "Add or remove a role reward",
    clear: "Announce where XP was earned",
  },
  automod: {
    limits: "Edit thresholds and timeouts",
    mild: "Mild language action",
    preset: "Choose filter preset",
    filter: "Edit a content category",
    word: "Add, allow or remove a word",
    test: "Test a phrase privately",
    exempt: "Exempt channels",
    relaxed: "Relax channels",
    bypass: "Bypass roles",
    link: "Allow links for roles",
    invite: "Allow invites for roles",
    manager: "Legacy manager roles",
  },
  ai: { clear: "Disable AI and forget conversations" },
  tickets: { post: "Review and publish support panel" },
  modlog: { clear: "Remove destination and disable" },
};

export const hints = {
  welcome:
    "Select a channel and turn on Welcome. Use {user.mention}, {user.name} or {server.name}. Editing text switches off built-in messages.",
  autorole:
    "Choose a participation role. Members must finish screening. With verification on, Sofra waits for an eligible message. Roles can bypass Discord verification.",
  booster:
    "Select a custom role and thank-you channel. The role is removed when a boost ends. The XP bonus is independent.",
  levels:
    "Earn XP from eligible messages. Active boosters get 1.5×. Leave the channel empty for announcements in the activity channel.",
  automod:
    "Start with private staff logs and Log only. Channel and role selectors replace the selected rule’s list. Legacy manager roles do not unlock Setup.",
  tickets:
    "Select a panel channel, private category and staff. Choose Review and publish to post. Existing channels keep their overwrites. Administrators can always see them.",
  modlog: "Select a private staff channel. Manual moderation events also require View Audit Log.",
  ai: "Only choose a public, dedicated channel after notifying members. Messages go to Google Gemini. Sofra keeps recent context in memory for up to 10 minutes. Never share secrets.",
  commands: "Pause individual commands here. Discord permissions and role hierarchy still apply.",
};

export function actionList(s) {
  const result = { ...actions[s.section] };
  if (s.section === "welcome" && mono(s.id)) result.design = "Set welcome image";
  const toggles = { ...s.value, ...s.value.types };
  for (const [key, value] of Object.entries(toggles)) {
    if (typeof value === "boolean" && (key !== "personal" || s.personal))
      result[key] = (value ? "Turn off · " : "Turn on · ") + (labels[key] ?? key);
  }
  return result;
}

function fields(s, action) {
  const [title, ...items] = forms[action];
  return [title, items.filter(([key]) => key !== "color" || !mono(s.id))];
}

export function form(s, action) {
  if (!Object.hasOwn(forms, action) || !Object.hasOwn(actionList(s), action)) return null;
  const [title, items] = fields(s, action);
  return {
    title,
    custom_id: s.prefix + "submit:" + action,
    components: items.map(([key, label, max_length]) => ({
      type: 18,
      label,
      component: {
        type: 4,
        custom_id: key,
        max_length,
        style: max_length > 100 ? 2 : 1,
        required: ["limits", "xp", "reward", "test"].includes(action) || key === "term",
        value: String(s.value[key] ?? "").slice(0, max_length),
      },
    })),
  };
}

export function submitForm(s, action, interaction) {
  if (!form(s, action)) throw new SetupError("Reopen the editor.");
  const [, items] = fields(s, action);
  const patch = Object.fromEntries(
    items.map(([key]) => [key, interaction.fields.getTextInputValue(key).trim() || null]),
  );
  if (action === "test") {
    const r = detectContent(patch.sample, s.value.words, {
      categories: { ...defaultCategorySettings(), ...s.value.categories },
    });
    s.notice = r.matched
      ? "Content match · " + r.category + " · severity " + r.severity
      : "No language rule matched. Traffic and link checks run separately.";
    return;
  }
  if (action === "word") {
    const term = patch.term?.toLowerCase();
    if (
      !term ||
      term.length < 2 ||
      (patch.severity && !/^[0-4]$/.test(patch.severity)) ||
      (patch.actionOverride && !ACTIONS.includes(patch.actionOverride)) ||
      (patch.category && !Object.hasOwn(CATEGORIES, patch.category))
    )
      throw new SetupError("Check the phrase, severity, category or action.");
    s.value.words = s.value.words.filter((r) => (r.term ?? r.word).toLowerCase() !== term);
    if (patch.severity)
      s.value.words.push({
        term,
        word: term,
        severity: Number(patch.severity),
        category: patch.category || "custom",
        actionOverride: patch.actionOverride,
        normalized: true,
      });
    return;
  }
  if (["limits", "xp", "reward"].includes(action)) {
    for (const key in patch) {
      if (!/^\d+$/.test(patch[key])) throw new SetupError("Enter whole numbers.");
      patch[key] = Number(patch[key]);
    }
    if (action === "reward") {
      if (patch.level > 1000) throw new SetupError("Choose a level up to 1000.");
      s.level = patch.level;
      s.pick = "reward";
      return;
    }
  }
  if (action === "copy") patch.randomMessages = false;
  Object.assign(s.value, patch);
}

const options = (values) => Object.fromEntries(values.map((x) => [x, x.replaceAll("_", " ")]));
const roleKinds = ["link", "invite", "manager", "bypass"];
const modes = ["relaxed", "exempt"];
const normal = [T.GuildText, T.GuildAnnouncement];
const selectors = {
  welcome: ["channelId"],
  ai: ["channelId"],
  modlog: ["channelId"],
  levels: ["notificationChannelId"],
  autorole: ["roleId"],
  booster: ["roleId", "channelId"],
  tickets: ["panelChannelId", "categoryId", "staffRoleIds"],
};
export function controls(s) {
  const pick = s.pick;
  if (pick === "preset") return [menu(s, "choose", "Select a preset", options(Object.keys(PRESETS)))];
  if (pick === "mild") return [menu(s, "choose", "Mild language", options(["allow", "warn", "delete"]))];
  if (pick === "filter")
    return [
      menu(
        s,
        "choose",
        "Select a category",
        Object.fromEntries(Object.entries(CATEGORIES).map(([k, v]) => [k, v.label])),
      ),
    ];
  if (pick === "action")
    return [menu(s, "choose", "Action for " + s.category, options(["disable", ...ACTIONS]))];
  const keys = pick ? [pick] : (selectors[s.section] ?? []);
  const rows = keys.map((key) => {
    const role = roleKinds.includes(key) || ["reward", "staffRoleIds", "roleId"].includes(key);
    const multi = roleKinds.includes(key) || modes.includes(key);
    const channel_types =
      key === "categoryId"
        ? [T.GuildCategory]
        : key === "panelChannelId"
          ? [T.GuildText]
          : multi
            ? [...normal, T.GuildCategory]
            : normal;
    return row({
      type: role ? 6 : 8,
      custom_id: s.prefix + "select:" + key,
      placeholder:
        labels[key] ??
        (key === "reward" ? (s.level ? "Role for level " + s.level : "Role to remove") : actionList(s)[key]),
      min_values: multi ? 0 : 1,
      max_values: multi ? 25 : key === "staffRoleIds" ? 5 : 1,
      ...(!role && { channel_types }),
    });
  });
  if (!pick) rows.push(menu(s, "edit", "Change a setting", actionList(s)));
  return rows;
}

export function updateDraft(s, action, option, values) {
  const v = s.value;
  if (action === "edit") {
    if (!Object.hasOwn(actionList(s), option)) throw new SetupError("Unknown setting.");
    if (typeof v[option] === "boolean") v[option] = !v[option];
    else if (typeof v.types?.[option] === "boolean") v.types[option] = !v.types[option];
    else if (option === "post") {
      s.publish = true;
      v.enabled = true;
    } else if (option === "thumb") v.thumbnailMode = v.thumbnailMode === "none" ? "member" : "none";
    else if (option === "clear") {
      if ("enabled" in v && s.section !== "levels") v.enabled = false;
      for (const key of selectors[s.section]) v[key] = null;
    } else s.pick = option;
  } else if (action === "choose") {
    const pick = s.pick;
    s.pick = null;
    if (pick === "preset" && Object.hasOwn(PRESETS, option)) v.categories = defaultCategorySettings(option);
    else if (pick === "filter" && Object.hasOwn(CATEGORIES, option)) {
      s.category = option;
      s.pick = "action";
    } else if (pick === "action")
      v.categories[s.category] = {
        enabled: option !== "disable",
        action: option === "disable" ? "ignore" : option,
      };
    else if (pick === "mild") v.mildAction = option;
    else throw new SetupError("Choose a listed option.");
  } else if (action === "select") {
    if (!(s.pick ? [s.pick] : (selectors[s.section] ?? [])).includes(option))
      throw new SetupError("Invalid selection.");
    if (option === "reward") {
      v.roleRewards = v.roleRewards.filter((r) => r.roleId !== values[0]);
      if (s.level) v.roleRewards.push({ roleId: values[0], requiredLevel: s.level });
    } else if (roleKinds.includes(option)) {
      v.roles = [
        ...v.roles.filter((r) => r.kind !== option),
        ...values.map((roleId) => ({ roleId, kind: option })),
      ];
    } else if (modes.includes(option)) {
      v.channels = [
        ...v.channels.filter((r) => r.mode !== option && !values.includes(r.channelId)),
        ...values.map((channelId) => ({ channelId, mode: option })),
      ];
    } else {
      if (option === "panelChannelId" && values[0] !== v.panelChannelId) {
        v.panelMessageId = null;
        v.enabled = false;
      }
      v[option] = option === "staffRoleIds" ? values : values[0];
    }
    s.pick = null;
  } else throw new SetupError("Open Setup again.");
}

const name = (key) => labels[key] ?? key.replace(/[A-Z]/g, (c) => " " + c.toLowerCase());
function describe(key, value) {
  if (value == null) return "Unset";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (key === "imageUrl") return "Custom image";
  if (key === "staffRoleIds") return value.map((id) => "<@&" + id + ">").join(", ") || "None";
  if (/channelId|categoryId/i.test(key)) return "<#" + value + ">";
  if (key === "roleId") return "<@&" + value + ">";
  if (key === "types")
    return (
      Object.keys(value)
        .filter((t) => value[t])
        .map(name)
        .join(", ") || "None"
    );
  if (key === "roleRewards")
    return value.map((r) => r.requiredLevel + " → <@&" + r.roleId + ">").join(", ") || "None";
  if (key === "categories") return Object.keys(value).length + " overrides";
  if (Array.isArray(value)) return value.length + " entries";
  return escapeMarkdown(String(value)).slice(0, 160);
}

export function summary(value, before) {
  const lines = [];
  for (const [key, next] of Object.entries(value)) {
    if (key === "guildId" || (before && isDeepStrictEqual(before[key], next))) continue;
    const previous = before ? describe(key, before[key]) + " → " : "";
    lines.push("**" + name(key) + "**  " + previous + describe(key, next));
    if (["words", "roles", "channels", "categories"].includes(key)) {
      const list = (o) =>
        key === "categories"
          ? Object.entries(o).map(([k, v]) => k + " " + (v.enabled ? v.action : "off"))
          : o.map((r) =>
              r.roleId
                ? r.kind + " <@&" + r.roleId + ">"
                : r.channelId
                  ? r.mode + " <#" + r.channelId + ">"
                  : escapeMarkdown(r.term ?? r.word) +
                    " · " +
                    (r.severity ?? r.tier) +
                    " " +
                    (r.actionOverride ?? r.category ?? ""),
            );
      const was = before ? list(before[key]) : [];
      const now = list(next);
      const diff = [
        ...was.filter((a) => !now.includes(a)).map((a) => "− " + a),
        ...now.filter((a) => !was.includes(a)).map((a) => "+ " + a),
      ];
      lines.push(diff.join(", "));
    }
  }
  return lines.join("\n") || "No settings changed.";
}
