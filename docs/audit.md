# Sofra review

## Scope and decision

Review base [f127630](https://github.com/fejelude/Sofra/commit/f12763089daaf813c9b5a0aa13c4388eee616075) on 27 December 2026. Source files under `src/` matched the local snapshot. The base CI workflow runs installation, syntax checks and tests. No deployment step was present. The running build, hosting provider, environment, actual storage paths, historical backups, external webhook consumers and provider account are unverified. No production data was copied. The rollout decision remains with the operator.

Keep one authoritative SQLite database and one active bot. Server managers can configure features privately without granting a website continuing authority to execute settings. Deploy only after the [migration gates](../PUBLIC_LAUNCH.md) pass.

## Read-only evidence

- The signed-in Discord client exposed both guild IDs. Itsmefeje’s integrations showed one Sofra app, six webhooks, Administrator and two entries for each of the ten command names. The UI cannot establish which scope owns each copy. Check both API lists before remediation.
- The supplied original booster-perks mapping actually resolved to the booster wall. The destinations are distinct. No channel mapping or role grant was imported.
- TwinShift had a Member role with zero assignments, two unassigned owner roles, four webhooks and no installed app. Settings offered Enable Community, verification was Unrestricted and the sensitive content setting was Do not filter. Confirm the latest safety configuration, moderator 2FA, onboarding and all permissions before admitting members. No private channels, messages, bot installation or webhook changes are part of this PR.
- The [companion routing file](https://github.com/fejelude/Portfolio/blob/2271e646d3eb1b57896cb200ab046cdc0c94c4bc/vercel.json) maps the dashboard and about routes to maintenance. HTTPS negotiation at the configured example origin failed from the review environment. Public uptime and the deployed Vercel revision remain unknown. The companion code was inspected read-only.
- Full role IDs, effective permissions, command overrides, deployment secrets and the live bot’s storage could not be established from the desktop view. The inspection script computes bot permission masks and lists raw overrides for an approved installation. An audit by the operator is still required for member-specific exceptions and channels inaccessible to the bot.

## Priorities

Line references below use the review base. Severity reflects impact if the affected path is used.

| ID | Severity | Finding and impact | Change and residual risk |
| --- | --- | --- | --- |
| 01 | Critical | `src/index.js` 143–246 accepted every cached guild. An unintended installation could process member activity and moderation data. | Registry, explicit approvals, application binding and live guild checks precede dispatch. Unknown guilds remain untouched. Approval and actual installation must agree. |
| 02 | Critical | `src/modlog/service.js` 536 and `src/ticket/service.js` 294–402 did not verify the full private audience or current panel. Reports could reach unauthorized readers. | Check private overwrites, current staff, panel and control IDs. Recheck newly created channels. Discord owners and Administrators retain access. Existing tickets need manual audience review when staff changes. |
| 03 | High | `src/shared-config.js` 88, 324, 574 used process-local dirty state and whole-section writes. Separate local databases cannot coordinate XP or moderation. | Durable local snapshots, guarded shared writes, reviewed imports, application-wide writer claim and disk identity. Never run independent local hosts. The legacy website can still write unconditionally. Keep external edits paused during cutover. |
| 04 | High | `src/register-command.js` 59, 82 selected a single scope and deleted unknown commands on reconnect. | Removed startup writes. Compare scopes in the inspector. Guild-only upsert is explicit, aborts on duplicate names and never deletes. Global cleanup remains manual. |
| 05 | High | `src/autorole/service.js` 210–247, `src/booster/service.js` 179 and `src/level/roles.js` 128 allowed broad roles or replaced the whole role list. | Reject dangerous permissions, private grants and staff roles. Wait for screening, use individual role operations. The original Members grant requires reassessment before use. |
| 06 | High | `src/moderation/service.js` 522 treated lookup failures as confirmed non-members. `src/community/service.js` 279 checked the bot at the target but insufficient actor access. | Fail closed on inconclusive hierarchy, verify actor access at destination, preserve recovery records on uncertain lockdown responses. |
| 07 | High | `src/logger.js` 6 and `src/ai/service.js` 83 allowed exception stacks and external response content into logs. | Retain event names and numeric metadata only. No provider body. Quotas, short context and disable-time clearing limit exposure. Provider-side retention needs separate review. |
| 08 | High | Baseline lockfile pulled advisory-affected `undici` and `ws`. | Updated discord.js to 14.29.0, undici to 6.29.2 and ws to 8.23.4. Re-run npm audit at release. |
| 09 | Medium | `src/ticket/service.js` 402, 475 could roll back a working ticket after a reply error or record deletion before Discord succeeded. | Confirmed deletion is time-bound. Retain uncertain reservations. Reconcile interrupted creates before retries. External effects and SQLite cannot commit atomically. |
| 10 | Medium | `src/automod/detector.js` 18 allowed a permitted word to exempt unrelated content. Traffic state and history required separate bounds. | Match the full normalized exception, cache settings per guild, preserve log-only behavior and suppress AI on filter errors. Traffic windows reset on restart. |
| 11 | Medium | `src/level/store.js` 273 used a globally unique ticket channel and global sequences. `src/welcome/store.js` 291 rewrote a whole document. | Composite guild keys, consistent backup, transactional schema upgrade. Read legacy welcome values until first confirmed local revision. |
| 12 | Medium | `src/onboarding.js` 95 deferred setup to an unavailable website. | Nine editors, role and channel selectors, branded previews, revision checks and per-feature history. Ten existing command names remain. |
| 13 | Medium | `src/index.js` 194–246 started untracked work. Duplicate events and shutdown could race external operations. | Bound event receipts by time, drain in-flight handlers and stop timers before storage closes. A crash after a receipt can skip the effect. Inspect before retrying. |

## Architecture and privacy

`src/index.js` builds services and starts storage. `gateway.js` filters every event before dispatch. A guild must be registered, approved, available, verified at startup or join, and attached to this client. No automatic departure or cleanup on guild removal. Member welcomes and boosts run independently of personal reactions. Messages pass AutoMod before XP, optional AI and personal reactions. Edits re-enter filtering only. Discord audit entries generated by this bot are skipped.

`setup.js` binds each private draft to the server and manager. `setup-controls.js` describes native forms, selectors and previews. `validate.js` resolves resources under the current guild. `settings.js` checks the revision and prior values in a SQLite savepoint, records history and updates the appropriate store. `shared-config.js` mirrors seven existing dashboard sections and keeps per-guild queues. AI and command preferences remain local. `studios.js` and `brand.js` hold the registry, permission helpers and presentation rules. Add a studio only through a reviewed registry entry, fixtures for that identity and an explicit operator approval.

SQLite stores server settings, warnings, member XP and cooldown, ticket metadata, pending role grants for up to seven days, restoration state, writer identity, up to 25 prior settings per feature and about a day of event receipts. History may contain staff IDs, custom filters and templates. Protect backups as production data. Ordinary message bodies, ticket conversations and AI replies are not archived in SQLite. AutoMod uses bounded in-memory fingerprints. The AI window is keyed by guild, channel and member, with four turns, ten-minute idle expiry, periodic pruning and at most 500 conversations. The bot permits up to five requests per user per guild and 30 per guild per minute. These are in-process limits. Do not rely on them as a provider billing cap. External services include Discord, optional Upstash and [Gemini](https://aistudio.google.com/docs/models/gemini-3.6-flash), plus Meme API on demand. A third-party SFW flag cannot guarantee content quality.

## Verification boundary

Base suite passed 142 tests on Node 24.24.0. The PR tests exercise private controls through the gateway, different authorization and branding for identical users, ticket privacy and lost replies, SQLite upgrades and restores, command planning, restart deduplication, stale edits, writer contention and shared-store divergence. The runbook contains the remaining integration checks. No Discord action, provider call, database migration or command update was tested against production.
