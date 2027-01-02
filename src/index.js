import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { AutoRoleService } from "./autorole/service.js";
import { PENDING_ROLE_TTL } from "./autorole/role.js";
import { AutomodService } from "./automod/service.js";
import { SofraAiService } from "./ai/service.js";
import { BoosterService } from "./booster/service.js";
import { CommunityService } from "./community/service.js";
import { LevelService } from "./level/service.js";
import { LevelStore } from "./level/store.js";
import { logger } from "./logger.js";
import { ModLogService } from "./modlog/service.js";
import { ModerationService } from "./moderation/service.js";
import { Settings } from "./settings.js";
import { Setup } from "./setup.js";
import { Gateway } from "./gateway.js";
import { Writer } from "./writer.js";
import { readRuntimeConfig } from "./runtime-config.js";
import { SharedConfigSync } from "./shared-config.js";
import { SofhiaEasterEggService } from "./sofhia/service.js";
import { TicketService } from "./ticket/service.js";
import { WelcomeService } from "./welcome/service.js";
import { JsonWelcomeConfigStore } from "./welcome/store.js";
import { PresenceService } from "./presence.js";
import { OnboardingService } from "./onboarding.js";

const runtime = readRuntimeConfig();
const client = new Client({
  allowedMentions: { parse: [], repliedUser: false },
  partials: [Partials.Message],
  rest: { timeout: 10_000, retries: 0 },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
  ],
});
const localWelcomeStore = new JsonWelcomeConfigStore({
  filePath: runtime.storePath,
  logger,
});
const localLevelStore = new LevelStore({
  filePath: runtime.levelDatabasePath,
  logger,
});
const sharedConfig = new SharedConfigSync({
  ...runtime.sharedConfig,
  levelStore: localLevelStore,
  welcomeStore: localWelcomeStore,
  logger,
});
const writer = new Writer(runtime.levelDatabasePath, sharedConfig);
const settings = new Settings({
  shared: sharedConfig,
  legacy: localWelcomeStore,
  personalGuildId: runtime.personalGuildId,
});
const welcomeStore = sharedConfig.welcomeStore;
const levelStore = localLevelStore;
const presence = new PresenceService({ client, logger });
const onboarding = new OnboardingService({
  client,
  store: levelStore,
  sharedConfig,
  logger,
  websiteUrl: runtime.websiteUrl,
});
const welcomeService = new WelcomeService({ client, store: welcomeStore, logger });
const levelService = new LevelService({ client, store: levelStore, logger });
const autoRoleService = new AutoRoleService({
  client,
  store: levelStore,
  logger,
});
const boosterService = new BoosterService({ client, store: levelStore, logger });
const sofhiaEasterEggService = new SofhiaEasterEggService({ logger });
const modLogService = new ModLogService({
  client,
  store: levelStore,
  logger,
});
const moderationService = new ModerationService({
  client,
  store: levelStore,
  logger,
  modLogService,
});
const automodService = new AutomodService({ client, store: levelStore, logger, modLogService });
const communityService = new CommunityService({ client, logger });
const ticketService = new TicketService({
  client,
  store: levelStore,
  logger,
  modLogService,
});
const aiService = new SofraAiService({ ...runtime.ai, store: levelStore, logger });

const setup = new Setup({ client, settings, approved: runtime.approved, ai: aiService, logger });
const gateway = new Gateway({
  client,
  approved: runtime.approved,
  personalGuildId: runtime.personalGuildId,
  store: levelStore,
  settings,
  logger,
  services: {
    setup,
    onboarding,
    welcome: welcomeService,
    levels: levelService,
    autorole: autoRoleService,
    booster: boosterService,
    personal: sofhiaEasterEggService,
    logs: modLogService,
    moderation: moderationService,
    automod: automodService,
    community: communityService,
    tickets: ticketService,
    ai: aiService,
  },
});

presence.count = () => gateway.active.size;

let stopping;
let maintenance;
function shutdown(exitCode = 0) {
  return (stopping ??= (async () => {
    process.exitCode = exitCode;
    clearInterval(maintenance);
    presence.stop();
    await Promise.all([gateway.stop(), sharedConfig.stop()]);
    await client.destroy();
    levelStore.close();
    await writer.release();
  })().catch(() => {
    process.exitCode = 1;
    logger.error("SHUTDOWN_FAILED");
  }));
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
process.on("unhandledRejection", (error) => logger.error("UNHANDLED_REJECTION", "", error));
process.once("uncaughtException", (error) => {
  logger.error("UNCAUGHT_EXCEPTION", "", error);
  // Keep the remote fence on a crash. Never race a half-finished operation.
  process.exit(1);
});
client.on(Events.Error, (error) => logger.error("CLIENT_ERROR", "", error));
client.on(Events.ShardError, (error) => logger.error("SHARD_ERROR", "", error));

async function ready() {
  if (client.user.id !== runtime.applicationId) throw new Error("Unexpected application.");
  for (const id of runtime.approved) {
    const guild = client.guilds.cache.get(id);
    if (guild) await gateway.verify(guild);
  }
  if (stopping) return;
  gateway.attach();
  presence.start();
  maintenance = setInterval(async () => {
    try {
      aiService.pruneHistories();
      levelStore.database
        .prepare("DELETE FROM pending_roles WHERE joined_at < ?")
        .run(Date.now() - PENDING_ROLE_TTL);
      levelStore.database.prepare("DELETE FROM receipts WHERE recorded < ?").run(Date.now() - 86_400_000);
      await writer.verify();
      gateway.recoverInactive();
    } catch (error) {
      logger.error("WRITER_OR_STORE_UNAVAILABLE", "", error);
      await shutdown(1);
    }
  }, 30_000);
  maintenance.unref();
  logger.info("BOT_READY", "", { guildCount: gateway.active.size });
  await sharedConfig.start(() =>
    [...gateway.active].filter((id) => gateway.allows(client.guilds.cache.get(id))),
  );
}

try {
  await writer.acquire(runtime.applicationId);
  await localWelcomeStore.init();
  if (!localWelcomeStore.getHealth().ok) throw new Error("Legacy welcome storage requires review.");
  await levelStore.init();
  if (!levelStore.getHealth().ok) throw new Error("Storage unavailable.");
  await writer.bind(levelStore.database);
  client.once(
    Events.ClientReady,
    () =>
      void ready().catch((error) => {
        logger.error("GUILD_VERIFICATION_FAILED", "", error);
        return shutdown(1);
      }),
  );
  await client.login(runtime.token);
} catch (error) {
  await shutdown(1);
  throw error;
}
