# Discord Clear & Link Tracker Bot

A security-hardened Node.js (`discord.js` v14) bot that:
1. Clears channel messages (including messages older than 14 days) while protecting chosen users.
2. Tracks links in real time and before clears: non-GitHub links go to `#links`, and GitHub links go exclusively to `#github` (auto-creating either channel if missing).
3. Collects unique GitHub links on demand via `/github-links` with duplicate prevention.
4. Supports clean bot shutdown via `/stop` (restricted to the Bot Owner).

---

## Features & Slash Commands

| Command | Permission | Description |
| --- | --- | --- |
| `/clear [amount] [keep_user]` | Manage Messages | Deletes messages (bulk delete + fallback for >14-day messages), skips protected users, and backs up unsaved links to `#links` / `#github` before deleting. |
| `/protect add/remove/list` | Manage Messages | Manage protected User IDs or usernames from Discord. |
| `/collectlinks` | Manage Messages | Scans the current channel and copies unforwarded non-GitHub links into `#links`. |
| `/github-links [channel]` | Manage Messages | Collects GitHub links (`github.com`, `gist.github.com`, `*.github.io`, `githubusercontent.com`, `git.io`) into `#github` and never pastes the same link twice. |
| `/nuke` | Manage Channels | Saves unsaved links to `#links` / `#github`, then clones the channel and deletes the original (with confirmation). |
| `/stop` | Bot Owner (`BOT_OWNER_ID` or App Owner) | Confirms and cleanly shuts down the bot process. |

---

## Discord Developer Portal Setup

1. Create an app at the [Discord Developer Portal](https://discord.com/developers/applications) and copy:
   - **Bot Token** (`Bot` → `Reset Token`)
   - **Application ID** (`General Information` → `Application ID`)
2. Under **Bot → Privileged Gateway Intents**, enable **Message Content Intent** and click **Save Changes** (required to read links in messages).
3. Under **OAuth2 → URL Generator**:
   - **Scopes**: `bot`, `applications.commands`
   - **Bot Permissions**: `View Channels`, `Send Messages`, `Read Message History`, `Manage Messages`, `Manage Channels`
   - Open the generated URL to invite the bot to your server.

---

## Local Setup

```powershell
# 1. Install dependencies
npm install

# 2. Configure environment variables
Copy-Item .env.example .env
# Edit .env with DISCORD_TOKEN, CLIENT_ID, and optional GUILD_ID / BOT_OWNER_ID

# 3. Register slash commands
npm run deploy

# 4. Start the bot
npm start
```

When started in an interactive terminal, the bot prompts for:
1. **Protected users** (User IDs recommended, or exact usernames) whose messages `/clear` will skip.
2. **Tracked channels** (channel names/IDs, or `all`) to watch for links.

