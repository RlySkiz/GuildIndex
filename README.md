# GuildIndex

GuildIndex is a Discord bot that scans guild history into a local JSONL database, keeps rolling stats, and updates a live status message in Discord.

## What It Does

- Scans channels and threads into individual per-location `msg.jsonl` shards.
- Maintains rolling totals (messages, emoji usage, reactions, media counts/bytes).
- Tracks incremental updates between runs using checkpoints.
- Runs startup delta catch-up and live catch-up so rescans do not need full replay.
- Keeps top lists for emoji, channels, and reacted messages.
- Supports reset and admin commands via slash commands.

## Current Focus

- Reliable reruns with existing history.
- Boundary-based catch-up.
- Fast skip of already-complete locations.
- Making sure server size estimation is truly accurate.

## Planned

- Further optimize reruns so only changed locations are scanned.
- Tighten deletion sweep behavior during catch-up and live phases to get to the next location faster.
- Improve checkpoint/boundary repair for older datasets.
- Keep updater output consistent across scan and idle states.

Later:
- Storing raw API call message payloads. (We are currently not storing raw written text, only info derived from it)
- Conversion of payloads to a matrix instance format.

## Requirements

- Node.js `>=20`
- A Discord bot token and guild ID
- Discord bot should have permissions to read the channels its supposed to access
- Discord bot should have permissions to read+write in the channel where it should post udate messages 

## Bot
([Create one here!](https://discord.com/developers/applications))

OAuth2 scopes:
- bot
- applications.commands

Bot scopes: (Developer Portal -> Bot):
Gateway Intends:
- Message Content

Permissions:
- View Channels
- Read Message History
- Send Messages
- Embed Links
- Add Reactions
- Use External Emojis
- Use Slash Commands

Optional (only for `/scan set read-permissions` auto-fix):
- Manage Channels

Notes:
- Administrator is not required!!!
- Channel permission overwrites in the guild still apply.

## Setup

1. Open a console in the project folder or `cd` into it.
2. Install dependencies:
```bash
npm install
```
3. Create `.env` from your template:

On Linux:
```bash
cp .env.example .env
```
On Windows:

Powershell - `Copy-Item .env.example .env`
CMD - `copy .env.example .env`

Or just copy + rename it.

4. Fill required values in `.env` (`DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID`).
5. Start bot:
```bash
npm start
```
6. Use `/scan set channel channel:<channel>` to decide in which channel it should post status messages.
7. Run the scan via `/scan run`.

## Console Commands

- `npm start` -> bot startup
- `npm run check` -> recursive syntax/import-cycle check for the live source tree
- stop the bot with `Ctrl+C`

## Slash Commands

Use `/scan` subcommands in your configured guild:

Main:
- run
- stop

With options:
- set
- top
- reset

Examples:
- `/scan top least_used_emoji`
- `/scan top least_used_emoji days:30`
- `/scan data emoji`

(`/scan reset database` in case there are problems with data aquisition after a run stop/finish or process shutdown)

## Source Layout

Active runtime entrypoints:

- `src/run-bot.js` -> bot startup, command handling, runtime lifecycle
- `src/scanner.js` -> scan orchestration

Main source folders:

- `src/classes/bot/*` -> bot runtime, idle updates, reset flow, scan lifecycle
- `src/classes/scan/*` -> scan phases, status building, live catch-up, pacing, emoji sync
- `src/classes/storage/*` -> persisted state, checkpoints, message shard storage
- `src/commands/*` -> slash command modules
- `src/util/*` -> shared helpers and logging

Tooling:

- `src/check-recursive.js` -> recursive project check used by `npm run check`

## Data Layout

Per guild, output will be stored in:

- `guilds/<guildId>/guild_settings.json`
- `guilds/<guildId>/scan/updater.json`
- `guilds/<guildId>/scan/checkpoints.json`
- `guilds/<guildId>/scan/channel_updates.json`
- `guilds/<guildId>/scan/emoji.json`
- `guilds/<guildId>/scan/top/{emoji,channel,react}.json`
- `guilds/<guildId>/scan/messages/**/msg.jsonl`
- `guilds/<guildId>/scan/messages/**/snapshot.json`

On-demand export data will be stored in:

- `output/<guildId>/emoji_counts.csv`
- `output/<guildId>/emoji_by_date.csv`
- `output/<guildId>/emoji_frequency.csv`
- `output/<guildId>/emoji_sorted_by_date.csv`
- `output/<guildId>/emoji_sorted_by_date_accumulative.csv`
- `output/<guildId>/emoji/*`

Project runtime marker:

- `processId` -> active bot process marker while the bot is running

## Notes

- `package.json` declares direct deps.
- `package-lock.json` locks full dependency graph for reproducible installs.
- `.env` is not committed; keep secrets local.
