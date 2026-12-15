const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  REST,
  Routes,
} = require('discord.js');

const commands = [
  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Delete messages in this channel (skips protected users and saves links).')
    .addIntegerOption((option) =>
      option
        .setName('amount')
        .setDescription('Number of recent messages to delete (leave empty to clear all).')
        .setMinValue(1)
        .setMaxValue(1000)
        .setRequired(false)
    )
    .addUserOption((option) =>
      option
        .setName('keep_user')
        .setDescription('Also keep messages from this user during this clear.')
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('protect')
    .setDescription('Manage users whose messages are never deleted by /clear.')
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Protect a user from /clear.')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Discord user to protect').setRequired(false)
        )
        .addStringOption((opt) =>
          opt
            .setName('username_or_id')
            .setDescription('Username(s) or User ID(s), comma-separated')
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Remove a user from the protected list.')
        .addUserOption((opt) =>
          opt.setName('user').setDescription('Discord user to unprotect').setRequired(false)
        )
        .addStringOption((opt) =>
          opt
            .setName('username_or_id')
            .setDescription('Username(s) or User ID(s), comma-separated')
            .setRequired(false)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('Show all currently protected users.')
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('collectlinks')
    .setDescription('Scan this channel and copy all existing non-GitHub links into #links.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('github-links')
    .setDescription('Collect unique GitHub links from a channel and paste them into #github.')
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Source channel to scan (defaults to the current channel).')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('nuke')
    .setDescription('Instantly wipe this channel by cloning it and deleting the original.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Shut down and take the bot offline (Bot Owner only).')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),
].map((cmd) => cmd.toJSON());

/**
 * Registers slash commands with Discord (guild-scoped if `guildId` is set, otherwise global).
 */
async function registerSlashCommands({ token, clientId, guildId }) {
  if (!token || !clientId) {
    throw new Error('Missing DISCORD_TOKEN or CLIENT_ID for command registration.');
  }

  const rest = new REST({ version: '10' }).setToken(token);
  if (guildId) {
    await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
      body: commands,
    });
    return { scope: 'guild', count: commands.length };
  }

  await rest.put(Routes.applicationCommands(clientId), {
    body: commands,
  });
  return { scope: 'global', count: commands.length };
}

module.exports = { commands, registerSlashCommands };
