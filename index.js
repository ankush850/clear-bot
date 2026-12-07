require('dotenv').config();
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');
const { registerSlashCommands } = require('./commands');
const {
  Client,
  GatewayIntentBits,
  ChannelType,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
} = require('discord.js');

const {
  DISCORD_TOKEN,
  CLIENT_ID,
  GUILD_ID,
  PROTECTED_USERS,
  TRACKED_CHANNELS,
  BOT_OWNER_ID,
  AUTO_DEPLOY_COMMANDS,
  DATA_DIR: RAW_DATA_DIR,
  PORT,
} = process.env;

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN in your .env file.');
  process.exit(1);
}


const DATA_DIR = __dirname;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const SLEEP_MS = 350;
const MAX_FORWARDED_IDS = 5000;
const MAX_GITHUB_URLS_PER_GUILD = 10000;
const MAX_URL_LENGTH = 2048;
const COMMAND_COOLDOWN_MS = 5000;
const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const LINKS_CHANNEL_NAME = 'links';
const GITHUB_CHANNEL_NAME = 'github';
const URL_REGEX = /https?:\/\/[^\s<>]+/gi;

const PROTECTED_FILE = path.join(DATA_DIR, 'protected-users.json');
const TRACKED_CHANNELS_FILE = path.join(DATA_DIR, 'tracked-channels.json');
const FORWARDED_LINKS_FILE = path.join(DATA_DIR, 'forwarded-links.json');
const FORWARDED_GITHUB_LINKS_FILE = path.join(DATA_DIR, 'forwarded-github-links.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeEntry(value) {
  return String(value).trim().replace(/^[@#]/, '').toLowerCase();
}

function parseEntries(raw) {
  if (!raw) return [];
  const seen = new Set();
  const result = [];
  for (const part of String(raw).split(',')) {
    const cleaned = normalizeEntry(part);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

function loadListConfig(filePath, envValue) {
  const combined = new Set();
  if (envValue) {
    for (const entry of parseEntries(envValue)) combined.add(entry);
  }
  if (fs.existsSync(filePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(saved)) {
        for (const entry of saved) {
          const cleaned = normalizeEntry(entry);
          if (cleaned) combined.add(cleaned);
        }
      }
    } catch (error) {
      console.warn(`Could not read ${path.basename(filePath)}:`, error.message);
    }
  }
  return Array.from(combined);
}

function saveJsonFile(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function loadForwardedMessageIds() {
  if (!fs.existsSync(FORWARDED_LINKS_FILE)) return [];
  try {
    const saved = JSON.parse(fs.readFileSync(FORWARDED_LINKS_FILE, 'utf8'));
    return Array.isArray(saved) ? saved.map(String).slice(-MAX_FORWARDED_IDS) : [];
  } catch {
    return [];
  }
}

let protectedUsers = loadListConfig(PROTECTED_FILE, PROTECTED_USERS);
let trackedChannels = loadListConfig(TRACKED_CHANNELS_FILE, TRACKED_CHANNELS).filter((ch) => ch !== 'all');
const botOwnerIds = new Set(parseEntries(BOT_OWNER_ID).filter((id) => SNOWFLAKE_REGEX.test(id)));
const forwardedMessageIds = loadForwardedMessageIds();
const forwardedSet = new Set(forwardedMessageIds);
const channelCreationLocks = new Map();
const activeChannelOps = new Set();
const userCommandCooldowns = new Map();


function isProtectedMessage(msg, extraProtected = []) {
  if (!msg.author) return false;
  const activeList = extraProtected.length > 0 ? [...protectedUsers, ...extraProtected.map(normalizeEntry)] : protectedUsers;
  if (activeList.length === 0) return false;
  const authorId = msg.author.id;
  const authorUsername = msg.author.username ? msg.author.username.toLowerCase() : null;
  return activeList.some((entry) => entry === authorId || (authorUsername !== null && authorUsername === entry));
}

async function clearChannelMessages(channel, limit, extraProtected = [], onProgress) {
  let deletedCount = 0;
  let skippedCount = 0;
  let remaining = limit;
  let beforeId;
  let lastProgressUpdate = 0;
  while (remaining === null || remaining > 0) {
    const fetchLimit = 100;
    const messages = await channel.messages.fetch(beforeId ? { limit: fetchLimit, before: beforeId } : { limit: fetchLimit });
    if (messages.size === 0) break;
    beforeId = messages.last().id;
    let candidates = Array.from(messages.values()).filter((msg) => {
      if (isProtectedMessage(msg, extraProtected)) { skippedCount += 1; return false; }
      return true;
    });
    if (remaining !== null && candidates.length > remaining) candidates = candidates.slice(0, remaining);
    const now = Date.now();
    const recent = candidates.filter((msg) => now - msg.createdTimestamp < FOURTEEN_DAYS_MS);
    const older = candidates.filter((msg) => now - msg.createdTimestamp >= FOURTEEN_DAYS_MS);
    if (recent.length > 0) {
      if (recent.length === 1) {
        const res = await recent[0].delete().catch(() => null);
        if (res) deletedCount += 1;
        if (remaining !== null) remaining -= 1;
      } else {
        const deleted = await channel.bulkDelete(recent, true);
        deletedCount += deleted.size;
        if (remaining !== null) remaining -= recent.length;
      }
    }
    for (const msg of older) {
      const res = await msg.delete().catch(() => null);
      if (res) deletedCount += 1;
      if (remaining !== null) remaining -= 1;
      if (onProgress && Date.now() - lastProgressUpdate > 3000) {
        lastProgressUpdate = Date.now();
        await onProgress(deletedCount, skippedCount);
      }
      await sleep(SLEEP_MS);
    }
    if (messages.size < fetchLimit) break;
  }
  return { deletedCount, skippedCount, savedLinksCount: 0, savedGithubLinksCount: 0 };
}

async function handleClear(interaction) {
  const channel = interaction.channel;

  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    return interaction.reply({
      content: 'This command can only be used in a server text channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
    return interaction.reply({
      content: 'You need the **Manage Messages** permission to use `/clear`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const botPermissions = channel.permissionsFor(interaction.guild.members.me);
  if (
    !botPermissions?.has(PermissionFlagsBits.ManageMessages) ||
    !botPermissions?.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    return interaction.reply({
      content: 'I need **Manage Messages** and **Read Message History** permissions in this channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!checkUserCooldown(interaction, 'clear')) {
    return interaction.reply({
      content: 'Please wait a few seconds before running `/clear` again.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (activeChannelOps.has(channel.id)) {
    return interaction.reply({
      content: 'Another clear or link-scan operation is already running in this channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const amount = interaction.options.getInteger('amount');
  const keepUser = interaction.options.getUser('keep_user');
  const extraProtected = keepUser ? [keepUser.id] : [];

  activeChannelOps.add(channel.id);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    console.log(
      `[AUDIT] /clear started by ${interaction.user.tag} (${interaction.user.id}) in #${channel.name} (${channel.id})`
    );
    const { deletedCount, skippedCount, savedLinksCount, savedGithubLinksCount } =
      await clearChannelMessages(
        channel,
        amount,
        extraProtected,
        async (count, skipped) => {
          const skippedText = skipped > 0 ? ` (kept **${skipped}** protected)` : '';
          await interaction
            .editReply(`Clearing messages... deleted **${count}** so far${skippedText}.`)
            .catch(() => null);
        }
      );

    const skippedText =
      skippedCount > 0
        ? ` Kept **${skippedCount}** protected message${skippedCount === 1 ? '' : 's'}.`
        : '';
    const savedLinksText =
      savedLinksCount > 0
        ? ` Copied **${savedLinksCount}** link${savedLinksCount === 1 ? '' : 's'} to #${LINKS_CHANNEL_NAME}.`
        : '';
    const savedGithubText =
      savedGithubLinksCount > 0
        ? ` Copied **${savedGithubLinksCount}** GitHub link${savedGithubLinksCount === 1 ? '' : 's'} to #${GITHUB_CHANNEL_NAME}.`
        : '';

    await interaction.editReply(
      (deletedCount === 0
        ? `No messages deleted.${skippedText}`
        : `Cleared **${deletedCount}** message${deletedCount === 1 ? '' : 's'}.${skippedText}`) +
        savedLinksText +
        savedGithubText
    );
  } catch (error) {
    console.error('Error in /clear:', error);
    await interaction
      .editReply('Something went wrong while clearing messages. Check my permissions and try again.')
      .catch(() => null);
  } finally {
    activeChannelOps.delete(channel.id);
  }
}

async function handleProtect(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
    return interaction.reply({
      content: 'You need the **Manage Messages** permission to use `/protect`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const subcommand = interaction.options.getSubcommand();

  if (subcommand === 'list') {
    const listText =
      protectedUsers.length === 0
        ? 'No protected users configured.'
        : protectedUsers.map((u) => `• \`${u}\``).join('\n');

    return interaction.reply({
      content: `**Protected users (messages skipped by \`/clear\`):**\n${listText}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (subcommand === 'add') {
    const targetUser = interaction.options.getUser('user');
    const rawText = interaction.options.getString('username_or_id');
    const toAdd = [];

    if (targetUser) toAdd.push(targetUser.id);
    if (rawText) toAdd.push(...parseEntries(rawText));

    if (toAdd.length === 0) {
      return interaction.reply({
        content: 'Please provide a `user` or `username_or_id` to protect.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const updated = new Set(protectedUsers);
    for (const entry of toAdd) updated.add(entry);
    protectedUsers = Array.from(updated);
    saveJsonFile(PROTECTED_FILE, protectedUsers);

    const hasNonId = toAdd.some((entry) => !SNOWFLAKE_REGEX.test(entry));
    const tip = hasNonId
      ? '\nTip: Using a Discord **User ID** (instead of a username) is recommended because usernames can change.'
      : '';

    console.log(
      `[AUDIT] /protect add by ${interaction.user.tag} (${interaction.user.id}): ${toAdd.join(', ')}`
    );

    return interaction.reply({
      content: `Added to protected list: ${toAdd.map((u) => `\`${u}\``).join(', ')}${tip}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (subcommand === 'remove') {
    const targetUser = interaction.options.getUser('user');
    const rawText = interaction.options.getString('username_or_id');
    const toRemove = new Set();

    if (targetUser) {
      toRemove.add(targetUser.id.toLowerCase());
      if (targetUser.username) toRemove.add(targetUser.username.toLowerCase());
    }
    if (rawText) {
      for (const entry of parseEntries(rawText)) toRemove.add(entry);
    }

    if (toRemove.size === 0) {
      return interaction.reply({
        content: 'Please provide a `user` or `username_or_id` to remove.',
        flags: MessageFlags.Ephemeral,
      });
    }

    protectedUsers = protectedUsers.filter((entry) => !toRemove.has(entry));
    saveJsonFile(PROTECTED_FILE, protectedUsers);

    console.log(
      `[AUDIT] /protect remove by ${interaction.user.tag} (${interaction.user.id}): ${Array.from(toRemove).join(', ')}`
    );

    return interaction.reply({
      content: `Updated protected list. Remaining: ${
        protectedUsers.length === 0 ? 'none' : protectedUsers.map((u) => `\`${u}\``).join(', ')
      }`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

function checkUserCooldown() { return true; }

async function promptAtStartup() {
  if (!input.isTTY) {
    console.log(
      `Non-interactive mode: protecting ${protectedUsers.length} user(s); tracking ${
        trackedChannels.length === 0 ? 'all channels' : trackedChannels.join(', ')
      } -> #${LINKS_CHANNEL_NAME}`
    );
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    if (protectedUsers.length > 0) {
      console.log(`Currently protected users: ${protectedUsers.join(', ')}`);
    }

    const userAnswer = await rl.question(
      'Enter username(s) or user ID(s) whose messages should NOT be deleted (comma-separated, "none" to clear, or Enter to keep current): '
    );

    const trimmedUsers = userAnswer.trim();
    if (trimmedUsers.toLowerCase() === 'none' || trimmedUsers.toLowerCase() === 'clear') {
      protectedUsers = [];
      saveJsonFile(PROTECTED_FILE, protectedUsers);
      console.log('Cleared protected users list.');
    } else if (trimmedUsers.length > 0) {
      protectedUsers = parseEntries(trimmedUsers);
      saveJsonFile(PROTECTED_FILE, protectedUsers);
      console.log(`Protected users set to: ${protectedUsers.join(', ')}`);
    } else {
      console.log(
        protectedUsers.length > 0
          ? `Keeping protected users: ${protectedUsers.join(', ')}`
          : 'No protected users set.'
      );
    }

    const currentChannelsLabel =
      trackedChannels.length === 0 ? 'all channels' : trackedChannels.join(', ');
    console.log(`Currently tracking links from: ${currentChannelsLabel} -> #${LINKS_CHANNEL_NAME}`);

    const channelAnswer = await rl.question(
      'Enter channel name(s) or ID(s) to track links from (comma-separated, "all" for all channels, or Enter to keep current): '
    );

    const trimmedChannels = channelAnswer.trim();
    if (trimmedChannels.toLowerCase() === 'all') {
      trackedChannels = [];
      saveJsonFile(TRACKED_CHANNELS_FILE, trackedChannels);
      console.log(`Link tracking set to: all channels -> #${LINKS_CHANNEL_NAME}`);
    } else if (trimmedChannels.length > 0) {
      trackedChannels = parseEntries(trimmedChannels).filter((ch) => ch !== 'all');
      saveJsonFile(TRACKED_CHANNELS_FILE, trackedChannels);
      console.log(
        `Link tracking set to: ${trackedChannels.join(', ')} -> #${LINKS_CHANNEL_NAME}`
      );
    } else {
      console.log(`Keeping link tracking: ${currentChannelsLabel} -> #${LINKS_CHANNEL_NAME}`);
    }
  } finally {
    rl.close();
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  allowedMentions: { parse: [], repliedUser: false },
});

client.once('ready', async () => {
  await client.application?.fetch().catch(() => null);
  console.log(`Logged in as ${client.user.tag}`);
  if (protectedUsers.length > 0) {
    console.log(`Messages from these users will be skipped by /clear: ${protectedUsers.join(', ')}`);
  }
  console.log(
    `Tracking links from: ${
      trackedChannels.length === 0 ? 'all channels' : trackedChannels.join(', ')
    } -> #${LINKS_CHANNEL_NAME}`
  );
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === 'clear') await handleClear(interaction);

  else if (interaction.commandName === 'protect') await handleProtect(interaction);

});

async function shutdownBot(reason, exitCode = 0) {
  console.log(`Shutting down (${reason})...`);
  await client.destroy().catch(() => null);
  process.exit(exitCode);
}
(async () => {
  await promptAtStartup();
  await client.login(DISCORD_TOKEN);
})();
