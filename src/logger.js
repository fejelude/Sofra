// Never serialize exceptions, provider bodies, file paths, URLs or arbitrary context.
const fields =
  /^(guildId|memberId|channelId|roleId|messageId|userId|shardId|guildCount|code|status|geminiHttpStatus|pollMs|healthy|manageRoles|botAboveRole)$/;
export function safeContext(context = {}) {
  return Object.fromEntries(
    Object.entries(context).filter(
      ([key, value]) => fields.test(key) && (typeof value === "boolean" || /^\d{1,20}$/.test(String(value))),
    ),
  );
}

function write(level, event, context) {
  const name = /^[A-Z_0-9]{1,80}$/.test(event) ? event : "SOFRA_EVENT";
  console[level](
    JSON.stringify({ time: new Date().toISOString(), level, event: name, ...safeContext(context) }),
  );
}

export const logger = Object.freeze({
  info(event, _message, context) {
    write("info", event, context);
  },
  warn(event, _message, context) {
    write("warn", event, context);
  },
  error(event, _message, error, context) {
    write("error", event, { ...context, code: error?.code, status: error?.status });
  },
});
