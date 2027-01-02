# Sofra

Sofra runs community, moderation and support tools in Discord. **Open `/sofra` → Setup** to manage a studio. The website is optional. No server, role or channel is selected by a name match.

The supported registry contains itsmefeje Studios and TwinShift Studios. An operator must approve each installation separately. A registry entry does not install the app, publish commands or enable a workflow. See the [audit](docs/audit.md) and [operator guide](PUBLIC_LAUNCH.md) before upgrading. This release changes startup requirements and the SQLite schema.

## A first setup in Discord

1. Run `/sofra` in the studio. **Health** checks storage, guild permissions, gateway latency and optional dashboard sync. **Setup** shows feature status and the servers you can manage. If you select the other studio, open it and run the command there. Discord selectors draw from the current server.
2. Choose **Welcome**, select a channel, and use **Change a setting** to edit the copy and turn the feature on. **Preview** shows the changes and a sample using your own profile. **Confirm changes** saves. No welcome goes out during setup.
3. Set **Staff logs** to a restricted channel. For **Tickets**, choose a panel channel, private category, staff roles and ticket types. Save an inactive draft or choose **Review and publish support panel**. Only **Publish panel & save** sends the live message. Changing enabled types changes enforcement immediately after saving. Publish a replacement to update visible buttons. Old panels remain inert while superseded.
4. Pick **Levels & rewards** to set XP, cooldown and notification channel. For a reward, enter the threshold first, then select the role. Level 0 removes a reward. **Auto-role** and **Boosters** also need safe roles below Sofra. Auto-role applies only to joins observed while enabled. Pending joins expire after seven days. Select a custom role for boosters, separate from Discord’s managed role.
5. For **AutoMod**, enable private logs, choose **Log only**, and test a phrase privately before switching on enforcement. Select categories, exemptions, custom rules and traffic thresholds in the editor. Role and channel lists replace the selected rule’s list. A blank severity removes a custom rule, 0 allows a phrase, and 1–4 set severity. A permitted phrase only excuses that entire normalized text. The private phrase test checks language rules only.
6. **AI chat** is optional. Explain Google Gemini processing to members first. Use an existing public channel reserved for the purpose. Disabling AI clears the bot’s in-memory context for this server. The editor never creates a chat channel.
7. **Commands & reactions** controls individual commands, including moderation, announcements, polls and memes. Personal name reactions require additional operator opt-in at the original studio.

**Auto-role timing** depends on Discord’s verification level. TwinShift Studios grants the configured role on join at None or Low. When rules screening is pending, Sofra waits for it to clear. At Low, assigning a role can exempt a member from Discord’s account verification requirement. At Medium or higher, and at Low in the original studio, Sofra still waits for an eligible message it can read. Use `/sofra` → **Health** for the active policy, role checks and pending count. Keep Manage Roles enabled with Sofra above the target role.

Drafts are private, bound to the manager and server, and expire after ten minutes or a restart. **Discard** reloads saved values. **History** shows the ten latest revisions for this feature. Select a prior state, review it and confirm to create a new revision. This restores configuration only. It cannot undo an announcement, punishment, role assignment or deleted channel. A stale edit is rejected. Reopen Setup to load current values.

### Welcome placeholders

| Value | Output |
| --- | --- |
| `{user.mention}`, `{user.name}`, `{user.avatar}` | Joining member, escaped name or avatar URL |
| `{server.name}`, `{server.member_count}`, `{server.icon}` | Current studio, count or icon URL |

Built-in mode selects from the original studio’s 64 welcome messages. TwinShift uses concise copy and gray accents. Custom descriptions take precedence over message text. Use public HTTPS image URLs without credentials or query strings. Discord controls the background, type size and native component styling.

## Ten commands

| Command | Behavior |
| --- | --- |
| `/sofra` | Private Home, Setup and Health |
| `/level [member]` | Rank, paged leaderboard and cumulative rewards |
| `/info` · `/meme` | Member or server information and a filtered external meme |
| `/mod` | Warn, history, timeout, clear timeout, kick, ban, unban, lockdown, unlock and slowmode |
| `/purge` | Recent messages, up to 100 per batch or 1,000 for `all`. Discord excludes old messages from bulk deletion. |
| `/embed` · `/poll` | Announcement form and native single-choice poll |
| `/ai` | View or stage an AI setting through the private editor |
| `/ticket` | Stage a panel, private category, staff and optional log channel in one review |

Defaults for enabled leveling are 15–25 XP once per 60 seconds per user and studio. Discord’s active boost state adds 50%, rounded up. Rewards are cumulative and checked at the next eligible award. Missing notification channels fall back to the activity channel when permitted. Leaving preserves progress.

## Development

Use Node.js 24.15 or later on the Node 24 line. Local tests create temporary databases and simulate Discord, Upstash and external providers. They need no live credentials.

```sh
npm ci --ignore-scripts
npm run check
npm test
npm audit --omit=dev
```

See [operations, least privilege and recovery](PUBLIC_LAUNCH.md) for environment variables, read-only inspection, command registration and migration. Production startup requires an explicitly approved guild list, an application ID and a storage mode. Do not start a second copy to test a change.
