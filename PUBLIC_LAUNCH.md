# Sofra operator guide

**This change is for review.** Merging code does not grant permission to deploy, install the bot, change roles, register commands or send messages. Check for external hosting auto-deploy hooks before merging. Existing public command and config history is described in the [audit](docs/audit.md).

## Host and access

Use a persistent disk with Node 24.15+ and `npm ci --ignore-scripts --omit=dev`. Start with `node index.js` only in an approved rollout. Use a secret manager or a private, ignored environment file. Keep diagnostics, database copies and inventory output out of Git and chat. No website or manual per-feature config files are required.

| Operator setting | Purpose |
| --- | --- |
| `DISCORD_TOKEN` | Existing bot authentication. Never expose it in command lines, telemetry or documentation. |
| `SOFRA_APPLICATION_ID` | Verified Discord application ID. The bot identity must agree. |
| `SOFRA_APPROVED_GUILDS` | Comma-separated subset of the two registry IDs, as strings. Missing or unknown IDs prevent startup. `DISCORD_GUILD_ID` no longer controls registration. |
| `SOFRA_STORAGE_MODE` | Explicitly select `single-host` for one isolated machine or `coordinated` for shared Upstash. Never mix modes or Redis deployments for a single bot. |
| `LEVEL_DATABASE_PATH`, `WELCOME_CONFIG_PATH` | Defaults are `data/levels.sqlite` and `data/welcome-config.json`. Verify paths and mount identity before every deployment. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Required together for coordinated operation. Use the existing HTTPS origin, non-evicting durable storage and restricted operator access. |
| `SOFRA_CONFIG_POLL_MS` | Optional polling interval from 2,000 through 60,000 ms. Default 4,000 ms. Review cost and quotas. |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Optional AI provider and model override. Default `gemini-3.6-flash`. Verify access, consent, budget and billing before enabling. |
| `SOFRA_WEBSITE_URL` | Optional verified public HTTPS origin. Leave blank during maintenance. |
| `SOFRA_PERSONAL_GUILD_ID` | Optional original studio opt-in for name reactions. Leave blank by default. |

Guild registry IDs are `1540617362477162506` for itsmefeje Studios and `1586599042194870355` for TwinShift Studios. Never substitute a role ID for the application ID. The guild list is an operator boundary. Ordinary settings, previews and rollback live in Discord.

### Audit before changing anything

For an already installed app, provision read-only review access and run `npm run inspect -- GUILD_ID` from a protected terminal. Replace the placeholder with one verified ID. The default path makes GET requests only. It verifies app and bot identity and returns role IDs, channel types and parents, raw overwrites, a calculated bot mask, available integration IDs, safety fields and a command plan. No webhooks are fetched. Access to integration metadata can be unavailable. Check the Discord client directly for command overrides, member-specific access, webhook consumers, native safety and onboarding. A permission mask must still be interpreted with channel type, implicit access, hierarchy, screening and 2FA.

When Sofra is absent, inspect settings with the owner. Do not invite it as an audit shortcut. No command plan authorizes mutation. After a separate approval only, `npm run inspect -- GUILD_ID --apply-guild-commands` can upsert guild commands. It skips globally served names and refuses a duplicate. Preserve both scope lists, command IDs, definitions and overrides before any authorized cleanup. Decide scope per command. Retiring a global command affects every installation. Never bulk-replace either list. Restored commands may have new IDs and require reapplying overrides.

## Minimum permission matrix

Read [Discord permission rules](https://docs.discord.com/developers/topics/permissions) and [application command scopes](https://docs.discord.com/developers/interactions/application-commands). Check every role, channel and member overwrite. Administrator overrides channel restrictions. Remove that grant only after reviewing equivalent feature permissions and testing a staged account. No feature needs Manage Webhooks, Mention Everyone or Administrator.

| Feature | Actor | Bot access and constraints |
| --- | --- | --- |
| Home, Setup, Health | Members can use Home. Setup and Health require owner or Manage Server. | Guild membership, application commands and usable invocation channel. Setup refreshes member and bot roles. Server selection is limited to authorized installations. |
| Welcome, XP announcements, boosts | Manage Server and access to destination | View Channel, Send Messages, Embed Links. Add Send Messages in Threads if using a thread fallback. |
| Auto-role, booster role, level rewards | Owner or Manage Server plus Manage Roles and higher role | Manage Roles above assigned role. Reject managed, staff, elevated and private-access grants. Use a dedicated low-privilege participation role. |
| Logs | Manage Server and destination access | Private text channel, explicit everyone view denial, view/send/embeds. Allow the bot, owner and recognized moderator roles. Add View Audit Log for manual event mirroring. |
| Tickets | Owner or Manage Server with Manage Channels and Manage Roles. Controls require owner or current ticket staff. | Panel view/send/embeds and Read Message History for verification. Private category with explicit everyone view denial, selected staff, Manage Roles, Manage Channels, view/send/embeds, history and attachments. Administrators always retain access. |
| Warnings, history, timeouts | Moderate Members and applicable hierarchy | Bot above target. Moderate Members for actual timeouts. Warning DMs are best effort. |
| Kick, ban, unban | Corresponding native permission and hierarchy | Kick Members or Ban Members. Absence for a ban must be definitive. |
| Lock, unlock, slowmode | Manage Channels at destination, plus Manage Roles for overwrites | Manage Roles for locking, Manage Channels for slowmode. Existing role-specific channel grants can override an everyone denial. |
| Purge, announcement, poll | Manage Messages, plus relevant destination access | Purge needs view, history and Manage Messages. Announcements need view/send/embeds. Polls need send and Create Polls. |
| AutoMod | Manage Server and corresponding enforcement permissions | Manage Messages for deletion. Add Moderate Members for timeouts, Kick or Ban only for selected actions. Start with private log-only mode. |
| AI | Manage Server, existing public channel and disclosure | View/send, Embed Links and Read Message History. The bot uses incoming messages and a short memory window. Never select support, report or staff channels. |

The gateway requests Guilds, Guild Members, Guild Messages, Guild Moderation and Message Content. Enable privileged Members and Message Content in the developer portal where approved. XP uses metadata. Content powers passive moderation, AI and personal reactions. No presence or DM gateway intent is requested. Outgoing private moderation notices remain available. No global profile changes.

## Staged migration and recovery

1. **Identify the authoritative installation.** Record bot/application IDs, deployed commit or immutable artifact, runtime, lockfile, service unit, mounts, disk capacity and actual writer count. Inventory the website and other jobs. Obtain approval before stopping writers. If independent XP databases exist, freeze and back up each. Reconcile differences by guild with the operator. Never guess an owner or combine balances automatically.
2. **Capture a rollback set.** After a clean stop, take a SQLite-aware backup and verify `PRAGMA integrity_check`. A raw copy with active WAL writers is unsafe. Keep the welcome JSON, every guild’s shared configuration, command definitions and role/overwrite inventory with the original release. Keep secrets in the existing secret manager. Encrypt the backup and restore it to a different directory. Check per-guild totals, ranks, warning history, pending and active tickets, staff IDs, reward thresholds and lockdown restoration values. Do not proceed without a tested restore.
3. **Rehearse offline.** Run `npm ci --ignore-scripts`, `npm run check`, `npm test` and `npm audit --omit=dev`. To rehearse schema conversion on a disposable copy, run the following from the repository. It opens only the named local copy. Do not run the gateway against production to test migration.

```sh
node --input-type=module -e "import {LevelStore} from './src/level/store.js'; import {logger} from './src/logger.js'; const s=new LevelStore({filePath:process.argv[1],logger}); await s.init(); if(!s.getHealth().ok) process.exit(1); console.log(s.database.prepare('PRAGMA integrity_check').get()); s.close()" PATH_TO_DISPOSABLE_COPY
```

4. **Check version 10.** The store creates an adjacent `.before-v10-…sqlite` image before upgrading a nonempty older schema. Temporary free space must cover that image plus the table rebuild and WAL. Migration preserves historical ticket and warning IDs, scopes future numbering to each guild, and adds revision history, writer identity, mirror state and event receipts. A transaction aborts on ambiguous IDs, missing guild columns, invalid structures or unsupported versions. Unknown valid guild records stay in storage, inactive. The original JSON is read as a fallback. New welcome edits are transactional in SQLite. Stop on malformed legacy input. Compare restored data again after migration.
5. **Choose exactly one writer.** Local locks guard the application on one host and the SQLite path. Coordinated mode also claims `sofra:writer:<applicationId>` in Redis without expiry and binds `sofra:database:<applicationId>` to the database identity. All hosts must share the same durable, non-evicting Redis namespace. A second process or different database must be refused. No automatic failover. Single-host mode cannot coordinate other machines. Never clone an active database to run a replica.
6. **Verify one installation at a time.** After authorization, approve the original installation first. Check Health and every saved destination. Use a separately authorized staging environment or the mock suite for role, ticket, welcome and AI tests. TwinShift requires independent approval, safety decisions, a valid installation, hierarchy checks, a private support category and staff review. Leave features off until the owner confirms them. Never recreate deleted chat channels or publish missing links automatically.
7. **Watch for conflicts.** A confirmed Discord save is local and survives restart. The mirror only seeds absent sections with `HSETNX` or updates the previously matched raw value using an atomic comparison. Incoming differences do not execute. The owner can use **Compare website** to import reviewed settings or replace the website section. If the website writes concurrently the owner must refresh. The old website is an independent writer and may have direct Discord actions. Keep those routes disabled until separately audited. AI and command toggles are local. Health reports synchronization state, not website availability.

### Incident handling

- **Writer unavailable or crash.** A failed ownership check stops the process. Verify every old process is stopped, disable restart loops and check the authoritative disk and Redis namespace. A crash can leave a permanent writer claim. After operator approval, compare the recorded owner with the abandoned claim and remove only that claim atomically. Never clear a live claim or the database binding to force startup. Reconcile changes before restarting one process.
- **Discord timeouts or uncertain effects.** The client uses rate-limit handling and bounded requests. The event receipt is recorded before an effect and pruned after roughly 24 hours. This favors avoiding repeats. It cannot guarantee delivery. Inspect live state, audit logs and stored IDs before replay. For a pending ticket, check the private category and control message, reconcile the existing channel or release only a proven orphan on a backup-tested copy. Do not blindly recreate a channel, repeat a punishment or purge. An uncommitted panel is inert. After a staff change, review old channel overwrites separately. Existing channels are never bulk rewritten.
- **Configuration mistake.** Use **History** for a reviewed per-feature restore. Revalidate access before confirmation. A linked ticket and log update records a revision in each section. Restore both if needed. Do not assume an earlier panel still exists.
- **Release rollback.** Stop and fence all writers. Preserve the new database, JSON, shared snapshots and Discord inventory separately first. Identify post-cutover changes and reconcile or export them with the owner to avoid losing new cases. Restore the matching pre-change code, SQLite copy, JSON and shared state in isolation. Never point old code at schema 10. Verify totals and permissions. The previous release reconciled commands destructively at startup. Disable that path and inspect scope drift before reconnecting. Reopen traffic on one approved writer only after verification. External Discord effects require separate review.
- **Logging and retention.** Alert on startup/ownership failure, repeated gateway errors, API failures, missing private destinations and disk growth. Set access, export, retention and deletion policies with the owner. Unlisted installations are never purged automatically.

### Release evidence still required

Record the deployed revision and host, two scope lists, actual permissions and overrides, tested backup location and restore counts, app and intent status, and a successful staging smoke test. Include role demotion during a draft, revoked bot access, native screening, member/outsider views of ticket privacy, restart during a pending ticket and a simulated Redis outage. Verify provider availability and notice before AI use. Recheck registration and logs after a restart. Keep operational evidence private.
