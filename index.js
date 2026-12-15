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

const DATA_DIR = RAW_DATA_DIR ? path.resolve(RAW_DATA_DIR) : __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true });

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
    for (const entry of parseEntries(envValue)) {
      combined.add(entry);
    }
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
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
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
let trackedChannels = loadListConfig(TRACKED_CHANNELS_FILE, TRACKED_CHANNELS).filter(
  (ch) => ch !== 'all'
);
const botOwnerIds = new Set(parseEntries(BOT_OWNER_ID).filter((id) => SNOWFLAKE_REGEX.test(id)));
const forwardedMessageIds = loadForwardedMessageIds();
const forwardedSet = new Set(forwardedMessageIds);
const channelCreationLocks = new Map();
const activeChannelOps = new Set();
const userCommandCooldowns = new Map();

function loadForwardedGithubLinks() {
  const store = Object.create(null);
  if (!fs.existsSync(FORWARDED_GITHUB_LINKS_FILE)) return store;
  try {
    const parsed = JSON.parse(fs.readFileSync(FORWARDED_GITHUB_LINKS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [guildId, urls] of Object.entries(parsed)) {
        if (SNOWFLAKE_REGEX.test(guildId) && Array.isArray(urls)) {
          store[guildId] = urls.map(String).slice(-MAX_GITHUB_URLS_PER_GUILD);
        }
      }
    }
    return store;
  } catch {
    return store;
  }
}

const forwardedGithubLinksByGuild = loadForwardedGithubLinks();
const hydratedGithubGuilds = new Set();

function getGuildGithubUrlSet(guildId) {
  const list = Object.hasOwn(forwardedGithubLinksByGuild, guildId)
    ? forwardedGithubLinksByGuild[guildId]
    : [];
  return new Set(list);
}

function saveGuildGithubUrlSet(guildId, urlSet) {
  const trimmed = Array.from(urlSet).slice(-MAX_GITHUB_URLS_PER_GUILD);
  forwardedGithubLinksByGuild[guildId] = trimmed;
  saveJsonFile(FORWARDED_GITHUB_LINKS_FILE, forwardedGithubLinksByGuild);
}

function normalizeUrlForDedup(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const cleanPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
    return `${parsed.origin.toLowerCase()}${cleanPath}${parsed.search}${parsed.hash}`;
  } catch {
    return String(rawUrl).trim().replace(/\/+$/, '');
  }
}

function isGitHubUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host === 'github.io' ||
      host.endsWith('.github.io') ||
      host === 'githubusercontent.com' ||
      host.endsWith('.githubusercontent.com') ||
      host === 'git.io'
    );
  } catch {
    return false;
  }
}

function markMessageForwarded(messageId) {
  const id = String(messageId);
  if (forwardedSet.has(id)) return;
  forwardedSet.add(id);
  forwardedMessageIds.push(id);
  if (forwardedMessageIds.length > MAX_FORWARDED_IDS) {
    const removed = forwardedMessageIds.shift();
    forwardedSet.delete(removed);
  }
}

function persistForwardedMessageIds() {
  saveJsonFile(FORWARDED_LINKS_FILE, forwardedMessageIds);
}

/**
 * Validates and cleans a candidate URL. Rejects non-HTTP(S), oversized URLs,
 * and URLs containing embedded userinfo credentials.
 */
function sanitizeUrl(rawUrl) {
  const stripped = String(rawUrl)
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .replace(/[.,!?;:'")\]]+$/, '');

  if (!stripped || stripped.length > MAX_URL_LENGTH) return null;

  try {
    const parsed = new URL(stripped);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return stripped;
  } catch {
    return null;
  }
}

/**
 * Extracts validated HTTP/HTTPS URLs from a message's content and embeds.
 */
function extractLinksFromMessage(msg) {
  const found = new Set();

  if (msg.content) {
    const matches = msg.content.match(URL_REGEX) || [];
    for (const rawUrl of matches) {
      const safe = sanitizeUrl(rawUrl);
      if (safe) found.add(safe);
    }
  }

  if (found.size === 0 && Array.isArray(msg.embeds) && msg.embeds.length > 0) {
    for (const embed of msg.embeds) {
      if (embed.url) {
        const safe = sanitizeUrl(embed.url);
        if (safe) found.add(safe);
      }
    }
  }

  return Array.from(found);
}

function isLinksChannel(channel) {
  return Boolean(channel?.name && channel.name.toLowerCase() === LINKS_CHANNEL_NAME);
}

function isGithubChannel(channel) {
  return Boolean(channel?.name && channel.name.toLowerCase() === GITHUB_CHANNEL_NAME);
}

function isTrackedChannel(channel) {
  if (!channel || !channel.isTextBased() || channel.isDMBased()) return false;
  if (isLinksChannel(channel) || isGithubChannel(channel)) return false;
  if (trackedChannels.length === 0) return true; // empty = track all text channels

  const channelIdentifiers = [channel.id, channel.name]
    .filter(Boolean)
    .map((v) => String(v).toLowerCase());

  return trackedChannels.some((entry) => channelIdentifiers.includes(entry));
}

/**
 * Finds a text channel by name in a guild or creates it if missing.
 */
async function getOrCreateChannelByName(guild, channelName, topic, sourceChannel = null) {
  const normalizedName = channelName.toLowerCase();
  const lockKey = `${guild.id}:${normalizedName}`;

  if (channelCreationLocks.has(lockKey)) {
    return channelCreationLocks.get(lockKey);
  }

  const promise = (async () => {
    let targetChannel = guild.channels.cache.find(
      (ch) => ch.type === ChannelType.GuildText && ch.name.toLowerCase() === normalizedName
    );

    if (!targetChannel) {
      const fetched = await guild.channels.fetch().catch(() => null);
      if (fetched) {
        targetChannel = fetched.find(
          (ch) => ch && ch.type === ChannelType.GuildText && ch.name.toLowerCase() === normalizedName
        );
      }
    }

    if (!targetChannel) {
      const botMember = guild.members.me;
      if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) {
        throw new Error(`Missing Manage Channels permission to create #${channelName}.`);
      }

      // If the source channel is private, mirror its permission overwrites so private links don't leak to @everyone.
      const isSourcePrivate =
        sourceChannel &&
        !sourceChannel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel);

      const permissionOverwrites = isSourcePrivate
        ? [
            ...sourceChannel.permissionOverwrites.cache.map((ow) => ({
              id: ow.id,
              type: ow.type,
              allow: ow.allow.bitfield,
              deny: ow.deny.bitfield,
            })),
            {
              id: botMember.id,
              allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
              ],
            },
          ]
        : undefined;

      targetChannel = await guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: sourceChannel?.parentId ?? undefined,
        permissionOverwrites,
        topic,
        reason: `Created #${channelName} channel for link tracking`,
      });
    }

    return targetChannel;
  })().finally(() => {
    channelCreationLocks.delete(lockKey);
  });

  channelCreationLocks.set(lockKey, promise);
  return promise;
}

async function getOrCreateLinksChannel(guild, sourceChannel = null) {
  return getOrCreateChannelByName(
    guild,
    LINKS_CHANNEL_NAME,
    'Automatically collects links shared in tracked channels.',
    sourceChannel
  );
}

async function getOrCreateGithubChannel(guild, sourceChannel = null) {
  return getOrCreateChannelByName(
    guild,
    GITHUB_CHANNEL_NAME,
    'Automatically collects unique GitHub links from channels.',
    sourceChannel
  );
}

/**
 * Sends collected link entries to #links, splitting into <= 2000-char messages.
 */
async function postLinksToChannel(linksChannel, entries) {
  if (entries.length === 0) return 0;

  let currentChunk = '';
  let postedMessages = 0;

  for (const entry of entries) {
    const block = `**From** <#${entry.channelId}> • **By** <@${entry.authorId}>\n${entry.links.join('\n')}`;

    if (block.length > 1900) {
      if (currentChunk) {
        await linksChannel.send({ content: currentChunk, allowedMentions: { parse: [] } });
        currentChunk = '';
      }
      // Split single oversized message by link
      let linkChunk = `**From** <#${entry.channelId}> • **By** <@${entry.authorId}>`;
      for (const link of entry.links) {
        if ((linkChunk + '\n' + link).length > 1950) {
          await linksChannel.send({ content: linkChunk, allowedMentions: { parse: [] } });
          linkChunk = link;
        } else {
          linkChunk += '\n' + link;
        }
      }
      if (linkChunk) {
        await linksChannel.send({ content: linkChunk, allowedMentions: { parse: [] } });
      }
      postedMessages += 1;
      continue;
    }

    const candidate = currentChunk ? `${currentChunk}\n\n${block}` : block;
    if (candidate.length > 1950) {
      await linksChannel.send({ content: currentChunk, allowedMentions: { parse: [] } });
      currentChunk = block;
    } else {
      currentChunk = candidate;
    }
    postedMessages += 1;
  }

  if (currentChunk) {
    await linksChannel.send({ content: currentChunk, allowedMentions: { parse: [] } });
  }

  return postedMessages;
}

/**
 * Forwards unique GitHub links from `messagesChronological` into `#github`,
 * skipping any link already present in `forwarded-github-links.json` or `#github`.
 */
async function forwardUniqueGithubMessages(guild, sourceChannel, messagesChronological, { forceSync = false } = {}) {
  const githubChannel = await getOrCreateGithubChannel(guild, sourceChannel);
  const githubPerms = githubChannel.permissionsFor(guild.members.me);
  if (
    !githubPerms?.has(PermissionFlagsBits.ViewChannel) ||
    !githubPerms?.has(PermissionFlagsBits.SendMessages) ||
    !githubPerms?.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    throw new Error(
      `I need **View Channel**, **Send Messages**, and **Read Message History** permissions in <#${githubChannel.id}>.`
    );
  }

  const knownUrls = getGuildGithubUrlSet(guild.id);
  if (forceSync || !hydratedGithubGuilds.has(guild.id)) {
    await syncExistingGithubChannelLinks(githubChannel, knownUrls);
    hydratedGithubGuilds.add(guild.id);
  }

  const entriesToPost = [];
  let addedCount = 0;
  let duplicateCount = 0;

  for (const msg of messagesChronological) {
    if (msg.author?.id === guild.client.user.id) continue;

    const githubLinks = extractLinksFromMessage(msg).filter(isGitHubUrl);
    if (githubLinks.length === 0) continue;

    const freshLinks = [];
    for (const link of githubLinks) {
      const normalized = normalizeUrlForDedup(link);
      if (knownUrls.has(normalized)) {
        duplicateCount += 1;
        continue;
      }
      knownUrls.add(normalized);
      freshLinks.push(link);
      addedCount += 1;
    }

    if (freshLinks.length > 0) {
      entriesToPost.push({
        channelId: sourceChannel.id,
        authorId: msg.author?.id ?? 'unknown',
        links: freshLinks,
      });
    }
  }

  if (entriesToPost.length > 0) {
    await postLinksToChannel(githubChannel, entriesToPost);
  }

  saveGuildGithubUrlSet(guild.id, knownUrls);

  return { addedCount, duplicateCount, githubChannel };
}

async function forwardSingleMessageLinks(msg) {
  if (!msg.guild || !msg.author || msg.author.id === msg.client.user.id) return false;
  if (!isTrackedChannel(msg.channel)) return false;

  const allLinks = extractLinksFromMessage(msg);
  if (allLinks.length === 0) return false;

  const nonGithubLinks = allLinks.filter((url) => !isGitHubUrl(url));
  const githubLinks = allLinks.filter(isGitHubUrl);
  let forwarded = false;

  if (nonGithubLinks.length > 0 && !forwardedSet.has(msg.id)) {
    const linksChannel = await getOrCreateLinksChannel(msg.guild, msg.channel);
    await postLinksToChannel(linksChannel, [
      {
        channelId: msg.channel.id,
        authorId: msg.author.id,
        links: nonGithubLinks,
      },
    ]);

    markMessageForwarded(msg.id);
    persistForwardedMessageIds();
    forwarded = true;
  }

  if (githubLinks.length > 0) {
    const { addedCount } = await forwardUniqueGithubMessages(msg.guild, msg.channel, [msg]);
    if (addedCount > 0) forwarded = true;
  }

  return forwarded;
}

/**
 * Scans a channel's existing messages and copies non-GitHub links into `#links`
 * (and optionally unique GitHub links into `#github`) in chronological order.
 */
async function collectAndForwardChannelLinks(
  channel,
  maxMessages = null,
  { includeGithub = false } = {}
) {
  if (!channel.guild || isLinksChannel(channel) || isGithubChannel(channel)) {
    return { linksCount: 0, githubLinksCount: 0, messagesSaved: 0, linksChannel: null, githubChannel: null };
  }

  const collectedMessages = [];
  const collectedLinksEntries = [];
  let beforeId;
  let scanned = 0;

  while (maxMessages === null || scanned < maxMessages) {
    const fetchLimit = maxMessages === null ? 100 : Math.min(100, maxMessages - scanned);
    const fetchOptions = beforeId ? { limit: fetchLimit, before: beforeId } : { limit: fetchLimit };
    const batch = await channel.messages.fetch(fetchOptions);

    if (batch.size === 0) break;
    beforeId = batch.last().id;
    scanned += batch.size;

    for (const msg of batch.values()) {
      if (msg.author?.id === channel.client.user.id) continue;
      collectedMessages.push(msg);

      if (forwardedSet.has(msg.id)) continue;

      const nonGithubLinks = extractLinksFromMessage(msg).filter((url) => !isGitHubUrl(url));
      if (nonGithubLinks.length > 0) {
        collectedLinksEntries.push({
          id: msg.id,
          channelId: channel.id,
          authorId: msg.author?.id ?? 'unknown',
          links: nonGithubLinks,
        });
      }
    }

    if (batch.size < fetchLimit) break;
  }

  let linksCount = 0;
  let linksChannel = null;

  if (collectedLinksEntries.length > 0) {
    collectedLinksEntries.reverse();
    linksChannel = await getOrCreateLinksChannel(channel.guild, channel);
    await postLinksToChannel(linksChannel, collectedLinksEntries);

    for (const item of collectedLinksEntries) {
      linksCount += item.links.length;
      markMessageForwarded(item.id);
    }
    persistForwardedMessageIds();
  }

  let githubLinksCount = 0;
  let githubChannel = null;

  if (includeGithub && collectedMessages.length > 0) {
    collectedMessages.reverse();
    const ghResult = await forwardUniqueGithubMessages(
      channel.guild,
      channel,
      collectedMessages
    );
    githubLinksCount = ghResult.addedCount;
    githubChannel = ghResult.githubChannel;
  }

  return {
    linksCount,
    githubLinksCount,
    messagesSaved: collectedLinksEntries.length,
    linksChannel,
    githubChannel,
  };
}

/**
 * Checks whether a message belongs to any protected user ID or exact Discord username.
 * Does NOT match mutable display names or nicknames to prevent spoofing.
 */
function isProtectedMessage(msg, extraProtected = []) {
  if (!msg.author || msg.webhookId || msg.author.system) return false;

  const activeList =
    extraProtected.length > 0
      ? [...protectedUsers, ...extraProtected.map(normalizeEntry)]
      : protectedUsers;

  if (activeList.length === 0) return false;

  const authorId = msg.author.id;
  const authorUsername = msg.author.username ? msg.author.username.toLowerCase() : null;

  return activeList.some((entry) => {
    if (SNOWFLAKE_REGEX.test(entry)) {
      return authorId === entry;
    }
    return authorUsername !== null && authorUsername === entry;
  });
}

/**
 * Deletes up to `limit` non-protected messages (or all non-protected messages if `limit` is null).
 * Saves any unforwarded links from messages before deleting them if the channel is tracked.
 */
async function clearChannelMessages(channel, limit, extraProtected = [], onProgress) {
  let deletedCount = 0;
  let skippedCount = 0;
  let savedLinksCount = 0;
  let savedGithubLinksCount = 0;
  let remaining = limit;
  let beforeId;
  let lastProgressUpdate = 0;
  const shouldSaveLinks = isTrackedChannel(channel);

  while (remaining === null || remaining > 0) {
    const fetchLimit = 100;
    const fetchOptions = beforeId ? { limit: fetchLimit, before: beforeId } : { limit: fetchLimit };
    const messages = await channel.messages.fetch(fetchOptions);

    if (messages.size === 0) break;

    beforeId = messages.last().id;

    let candidates = Array.from(messages.values()).filter((msg) => {
      if (isProtectedMessage(msg, extraProtected)) {
        skippedCount += 1;
        return false;
      }
      return true;
    });

    if (remaining !== null && candidates.length > remaining) {
      candidates = candidates.slice(0, remaining);
    }

    if (shouldSaveLinks && candidates.length > 0) {
      const chronologicalCandidates = [...candidates].reverse();
      const unsavedEntries = [];
      for (const msg of chronologicalCandidates) {
        if (msg.author?.id === channel.client.user.id) continue;
        if (forwardedSet.has(msg.id)) continue;

        const nonGithubLinks = extractLinksFromMessage(msg).filter((url) => !isGitHubUrl(url));
        if (nonGithubLinks.length > 0) {
          unsavedEntries.push({
            id: msg.id,
            channelId: channel.id,
            authorId: msg.author?.id ?? 'unknown',
            links: nonGithubLinks,
          });
        }
      }

      if (unsavedEntries.length > 0) {
        try {
          const linksChannel = await getOrCreateLinksChannel(channel.guild, channel);
          await postLinksToChannel(linksChannel, unsavedEntries);
          for (const entry of unsavedEntries) {
            savedLinksCount += entry.links.length;
            markMessageForwarded(entry.id);
          }
          persistForwardedMessageIds();
        } catch (err) {
          console.error('Failed to back up links before deleting:', err.message);
        }
      }

      try {
        const { addedCount } = await forwardUniqueGithubMessages(
          channel.guild,
          channel,
          chronologicalCandidates
        );
        savedGithubLinksCount += addedCount;
      } catch (err) {
        console.error('Failed to back up GitHub links before deleting:', err.message);
      }
    }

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

    if (onProgress && Date.now() - lastProgressUpdate > 3000) {
      lastProgressUpdate = Date.now();
      await onProgress(deletedCount, skippedCount);
    }

    if (messages.size < fetchLimit) break;
  }

  return { deletedCount, skippedCount, savedLinksCount, savedGithubLinksCount };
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

function checkUserCooldown(interaction, commandName) {
  const key = `${interaction.user.id}:${commandName}`;
  const now = Date.now();
  const lastUsed = userCommandCooldowns.get(key) || 0;
  if (now - lastUsed < COMMAND_COOLDOWN_MS) return false;
  userCommandCooldowns.set(key, now);
  return true;
}

async function handleCollectLinks(interaction) {
  const channel = interaction.channel;

  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    return interaction.reply({
      content: 'This command can only be used in a server text channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
    return interaction.reply({
      content: 'You need the **Manage Messages** permission to use `/collectlinks`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (isLinksChannel(channel)) {
    return interaction.reply({
      content: `You are already inside #${LINKS_CHANNEL_NAME}. Run this in another channel to collect its links.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!checkUserCooldown(interaction, 'collectlinks')) {
    return interaction.reply({
      content: 'Please wait a few seconds before running `/collectlinks` again.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (activeChannelOps.has(channel.id)) {
    return interaction.reply({
      content: 'Another clear or link-scan operation is already running in this channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  activeChannelOps.add(channel.id);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const { linksCount, linksChannel } = await collectAndForwardChannelLinks(channel);

    if (linksCount === 0) {
      return interaction.editReply('No new links found in this channel.');
    }

    await interaction.editReply(
      `Copied **${linksCount}** new link${linksCount === 1 ? '' : 's'} into <#${linksChannel.id}>.`
    );
  } catch (error) {
    console.error('Error in /collectlinks:', error);
    const safeMsg =
      error.message?.startsWith('Missing ') || error.message?.startsWith('I need ')
        ? error.message
        : 'Something went wrong while collecting links. Check my permissions and try again.';
    await interaction.editReply(safeMsg).catch(() => null);
  } finally {
    activeChannelOps.delete(channel.id);
  }
}

/**
 * Hydrates `knownUrlsSet` with any GitHub links already present in `#github`
 * so previously pasted links are never posted again.
 */
async function syncExistingGithubChannelLinks(githubChannel, knownUrlsSet) {
  let beforeId;

  while (true) {
    const fetchOptions = beforeId ? { limit: 100, before: beforeId } : { limit: 100 };
    const batch = await githubChannel.messages.fetch(fetchOptions);
    if (batch.size === 0) break;

    beforeId = batch.last().id;

    for (const msg of batch.values()) {
      for (const link of extractLinksFromMessage(msg)) {
        if (isGitHubUrl(link)) {
          knownUrlsSet.add(normalizeUrlForDedup(link));
        }
      }
    }

    if (batch.size < 100) break;
  }
}

async function handleGithubLinks(interaction) {
  const targetChannel = interaction.options.getChannel('channel') || interaction.channel;

  if (!targetChannel || !targetChannel.isTextBased() || targetChannel.isDMBased()) {
    return interaction.reply({
      content: 'Please choose a valid server text channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
    return interaction.reply({
      content: 'You need the **Manage Messages** permission to use `/github-links`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (isGithubChannel(targetChannel)) {
    return interaction.reply({
      content: `Cannot collect from #${GITHUB_CHANNEL_NAME} into itself. Choose or run this in another channel.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const botPermissions = targetChannel.permissionsFor(interaction.guild.members.me);
  if (
    !botPermissions?.has(PermissionFlagsBits.ViewChannel) ||
    !botPermissions?.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    return interaction.reply({
      content: `I need **View Channel** and **Read Message History** permissions in <#${targetChannel.id}>.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!checkUserCooldown(interaction, 'github-links')) {
    return interaction.reply({
      content: 'Please wait a few seconds before running `/github-links` again.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (activeChannelOps.has(targetChannel.id)) {
    return interaction.reply({
      content: 'Another clear or link-scan operation is already running in that channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  activeChannelOps.add(targetChannel.id);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const messagesChronological = [];
    let beforeId;

    while (true) {
      const fetchOptions = beforeId ? { limit: 100, before: beforeId } : { limit: 100 };
      const batch = await targetChannel.messages.fetch(fetchOptions);
      if (batch.size === 0) break;

      beforeId = batch.last().id;
      for (const msg of batch.values()) {
        messagesChronological.push(msg);
      }

      if (batch.size < 100) break;
    }

    messagesChronological.reverse();

    const { addedCount, duplicateCount, githubChannel } = await forwardUniqueGithubMessages(
      interaction.guild,
      targetChannel,
      messagesChronological,
      { forceSync: true }
    );

    if (addedCount === 0 && duplicateCount === 0) {
      return interaction.editReply(`No GitHub links found in <#${targetChannel.id}>.`);
    }

    if (addedCount === 0) {
      return interaction.editReply(
        `No new GitHub links to copy from <#${targetChannel.id}> — all **${duplicateCount}** link${
          duplicateCount === 1 ? '' : 's'
        } were already in <#${githubChannel.id}>.`
      );
    }

    const dupNote =
      duplicateCount > 0
        ? ` Skipped **${duplicateCount}** duplicate link${duplicateCount === 1 ? '' : 's'} already pasted.`
        : '';

    await interaction.editReply(
      `Copied **${addedCount}** new GitHub link${addedCount === 1 ? '' : 's'} from <#${targetChannel.id}> to <#${githubChannel.id}>.${dupNote}`
    );
  } catch (error) {
    console.error('Error in /github-links:', error);
    const safeMsg =
      error.message?.startsWith('Missing ') || error.message?.startsWith('I need ')
        ? error.message
        : 'Something went wrong while collecting GitHub links. Check my permissions and try again.';
    await interaction.editReply(safeMsg).catch(() => null);
  } finally {
    activeChannelOps.delete(targetChannel.id);
  }
}

async function handleNuke(interaction) {
  const channel = interaction.channel;

  if (!channel || !channel.isTextBased() || channel.isDMBased()) {
    return interaction.reply({
      content: 'This command can only be used in a server text channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
    return interaction.reply({
      content: 'You need the **Manage Channels** permission to use `/nuke`.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const botPermissions = channel.permissionsFor(interaction.guild.members.me);
  if (!botPermissions?.has(PermissionFlagsBits.ManageChannels)) {
    return interaction.reply({
      content: 'I need the **Manage Channels** permission to nuke this channel.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const confirmButton = new ButtonBuilder()
    .setCustomId('nuke_confirm')
    .setLabel('Yes, nuke channel')
    .setStyle(ButtonStyle.Danger);

  const cancelButton = new ButtonBuilder()
    .setCustomId('nuke_cancel')
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Secondary);

  const row = new ActionRowBuilder().addComponents(confirmButton, cancelButton);

  const protectedWarning =
    protectedUsers.length > 0
      ? '\n\n⚠️ **Note:** `/nuke` deletes the whole channel, so protected users\' messages **will** also be deleted. Use `/clear` if you want to keep them.'
      : '';

  const reply = await interaction.reply({
    content:
      `Are you sure you want to **nuke** #${channel.name}?\n` +
      'This will clone the channel (keeping permissions, topic, and position) and **permanently delete** the original along with all messages and threads.' +
      protectedWarning,
    components: [row],
    flags: MessageFlags.Ephemeral,
  });

  try {
    const confirmation = await reply.awaitMessageComponent({
      componentType: ComponentType.Button,
      filter: (i) => i.user.id === interaction.user.id,
      time: 30_000,
    });

    if (confirmation.customId === 'nuke_cancel') {
      return confirmation.update({
        content: 'Nuke cancelled.',
        components: [],
      });
    }

    if (activeChannelOps.has(channel.id)) {
      return confirmation.update({
        content: 'Another clear or link-scan operation is already running in this channel. Try again shortly.',
        components: [],
      });
    }

    activeChannelOps.add(channel.id);
    try {
      await confirmation.update({
        content: `Saving any unsaved links and nuking #${channel.name}...`,
        components: [],
      });

      console.log(
        `[AUDIT] /nuke confirmed by ${interaction.user.tag} (${interaction.user.id}) on #${channel.name} (${channel.id})`
      );

      if (isTrackedChannel(channel)) {
        await collectAndForwardChannelLinks(channel, null, { includeGithub: true }).catch((err) => {
          console.error('Failed to collect links before nuke:', err.message);
        });
      }

      const position = channel.position;
      const clonedChannel = await channel.clone({
        reason: `Channel nuked by ${interaction.user.tag}`,
      });

      await clonedChannel.setPosition(position).catch(() => null);
      await channel.delete(`Channel nuked by ${interaction.user.tag}`);

      await clonedChannel.send(`Channel cleared by <@${interaction.user.id}>.`);
    } finally {
      activeChannelOps.delete(channel.id);
    }
  } catch (error) {
    if (error.code === 'InteractionCollectorError') {
      await interaction
        .editReply({ content: 'Nuke confirmation timed out.', components: [] })
        .catch(() => null);
      return;
    }

    console.error('Error in /nuke:', error);
    await interaction
      .editReply({
        content: 'Failed to nuke channel. Check my **Manage Channels** permission and try again.',
        components: [],
      })
      .catch(() => null);
  }
}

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

function isAuthorizedToStop(interaction) {
  const userId = interaction.user.id;

  if (botOwnerIds.size > 0) {
    return botOwnerIds.has(userId);
  }

  const appOwner = interaction.client.application?.owner;
  if (appOwner) {
    // User owner
    if (appOwner.id === userId) return true;
    // Team owner
    if (appOwner.members?.has(userId)) return true;
    return false;
  }

  // Fallback if application owner wasn't fetched: require both server ownership and Administrator
  return (
    interaction.guild?.ownerId === userId &&
    Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator))
  );
}

async function handleStop(interaction) {
  if (!isAuthorizedToStop(interaction)) {
    console.warn(
      `[SECURITY] Unauthorized /stop attempt by ${interaction.user.tag} (${interaction.user.id}) in guild ${interaction.guildId}`
    );
    return interaction.reply({
      content: 'Only the **Bot Owner** can stop the bot.',
      flags: MessageFlags.Ephemeral,
    });
  }

  const confirmButton = new ButtonBuilder()
    .setCustomId('stop_confirm')
    .setLabel('Yes, stop bot')
    .setStyle(ButtonStyle.Danger);

  const cancelButton = new ButtonBuilder()
    .setCustomId('stop_cancel')
    .setLabel('Cancel')
    .setStyle(ButtonStyle.Secondary);

  const row = new ActionRowBuilder().addComponents(confirmButton, cancelButton);

  const reply = await interaction.reply({
    content:
      'Are you sure you want to **stop** the bot?\n' +
      'It will go offline until you start it again from your terminal or host.',
    components: [row],
    flags: MessageFlags.Ephemeral,
  });

  try {
    const confirmation = await reply.awaitMessageComponent({
      componentType: ComponentType.Button,
      filter: (i) => i.user.id === interaction.user.id,
      time: 30_000,
    });

    if (confirmation.customId === 'stop_cancel') {
      return confirmation.update({
        content: 'Stop cancelled. Bot is still running.',
        components: [],
      });
    }

    await confirmation.update({
      content: 'Stopping the bot... Goodbye!',
      components: [],
    });

    console.log(`Bot stopped via /stop by ${interaction.user.tag} (${interaction.user.id}).`);
    await shutdownBot('slash-stop', 0);
  } catch (error) {
    if (error.code === 'InteractionCollectorError') {
      await interaction
        .editReply({ content: 'Stop confirmation timed out.', components: [] })
        .catch(() => null);
      return;
    }

    console.error('Error in /stop:', error);
    await interaction
      .editReply({ content: 'Failed to stop the bot cleanly.', components: [] })
      .catch(() => null);
  }
}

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

client.on('messageCreate', async (msg) => {
  try {
    await forwardSingleMessageLinks(msg);
  } catch (error) {
    console.error('Error forwarding link from message:', error.message);
  }
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === 'clear') {
    await handleClear(interaction);
  } else if (interaction.commandName === 'protect') {
    await handleProtect(interaction);
  } else if (interaction.commandName === 'collectlinks') {
    await handleCollectLinks(interaction);
  } else if (interaction.commandName === 'github-links') {
    await handleGithubLinks(interaction);
  } else if (interaction.commandName === 'nuke') {
    await handleNuke(interaction);
  } else if (interaction.commandName === 'stop') {
    await handleStop(interaction);
  }
});

let healthServer = null;
let isShuttingDown = false;

function startOptionalHealthServer() {
  if (!PORT) return;
  const parsedPort = Number(PORT);
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
    console.warn(`Ignoring invalid PORT value: ${PORT}`);
    return;
  }

  healthServer = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') {
      const ready = client.isReady();
      res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: ready ? 'ok' : 'starting', ready }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  healthServer.listen(parsedPort, '0.0.0.0', () => {
    console.log(`Health check server listening on 0.0.0.0:${parsedPort} (/health)`);
  });
}

async function shutdownBot(reason, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`Shutting down bot (${reason})...`);
  if (healthServer) {
    await new Promise((resolve) => healthServer.close(resolve));
  }
  await client.destroy().catch(() => null);
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdownBot('SIGINT', 0));
process.on('SIGTERM', () => shutdownBot('SIGTERM', 0));
process.on('unhandledRejection', (error) => {
  console.error('Unhandled promise rejection:', error);
});

(async () => {
  await promptAtStartup();

  if (String(AUTO_DEPLOY_COMMANDS).toLowerCase() === 'true') {
    if (!CLIENT_ID) {
      console.warn('AUTO_DEPLOY_COMMANDS=true skipped because CLIENT_ID is not set.');
    } else {
      try {
        const res = await registerSlashCommands({
          token: DISCORD_TOKEN,
          clientId: CLIENT_ID,
          guildId: GUILD_ID,
        });
        console.log(`Auto-registered ${res.count} ${res.scope} slash command(s).`);
      } catch (err) {
        console.error('Auto-deploy slash commands failed:', err.message);
      }
    }
  }

  startOptionalHealthServer();

  try {
    await client.login(DISCORD_TOKEN);
  } catch (error) {
    if (String(error?.message).toLowerCase().includes('disallowed intents')) {
      console.error(
        '\nLogin failed: "Message Content Intent" is disabled for your bot.\n' +
          'Enable it in Discord Developer Portal -> Your App -> Bot -> Privileged Gateway Intents -> Message Content Intent -> Save Changes.\n'
      );
    } else {
      console.error('Failed to log in:', error);
    }
    await shutdownBot('login-failure', 1);
  }
})();
