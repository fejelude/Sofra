import { ButtonStyle, ComponentType, EmbedBuilder } from "discord.js";
import { studio, mono } from "./studios.js";

export function cleanLabel(text) {
  return text
    ?.replace(/^[\p{Extended_Pictographic}\uFE0F♡✦୨୧]+\s*|\s*[♡🎀✨୨୧]+$/gu, "")
    .replaceAll(" ♡ ", " · ");
}

// Style Sofra's labels, leaving moderation evidence, member text and URLs alone.
export function branded(id, embed) {
  if (!mono(id)) return embed;
  const data = embed.toJSON();
  data.color = studio(id).color;
  if (data.author) data.author.name = cleanLabel(data.author.name);
  if (data.footer) data.footer.text = cleanLabel(data.footer.text);
  if (data.title) data.title = cleanLabel(data.title);
  for (const field of data.fields ?? []) field.name = cleanLabel(field.name);
  return new EmbedBuilder(data);
}

export function components(id, rows) {
  if (!mono(id)) return rows;
  return rows.map((row) => {
    const data = row.toJSON?.() ?? structuredClone(row);
    for (const item of data.components) {
      if (item.type === ComponentType.Button && item.style !== ButtonStyle.Link) {
        if (item.label) delete item.emoji;
        item.style = ButtonStyle.Secondary;
      }
    }
    return data;
  });
}

export function present(interaction) {
  if (!mono(interaction.guildId)) return interaction;
  return new Proxy(interaction, {
    get(target, key) {
      const method = target[key];
      if (typeof method !== "function") return method;
      if (!["reply", "editReply", "followUp"].includes(key)) return method.bind(target);
      return (payload) => {
        if (typeof payload === "string") return method.call(target, cleanLabel(payload));
        const body = { ...payload };
        if (body.content) body.content = cleanLabel(body.content);
        if (body.components) body.components = components(target.guildId, body.components);
        if (body.embeds) body.embeds = body.embeds.map((e) => (e.toJSON ? branded(target.guildId, e) : e));
        return method.call(target, body);
      };
    },
  });
}
