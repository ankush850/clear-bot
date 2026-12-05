require('dotenv').config();
const { registerSlashCommands } = require('./commands');

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;

if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('Missing DISCORD_TOKEN or CLIENT_ID in your .env file.');
  process.exit(1);
}

(async () => {
  try {
    console.log('Registering slash commands...');
    const result = await registerSlashCommands({
      token: DISCORD_TOKEN,
      clientId: CLIENT_ID,
      guildId: GUILD_ID,
    });

    if (result.scope === 'guild') {
      console.log(`Successfully registered ${result.count} command(s) for guild ${GUILD_ID}.`);
    } else {
      console.log(
        `Successfully registered ${result.count} global command(s) (may take up to 1 hour to sync).`
      );
    }
  } catch (error) {
    console.error('Failed to register commands:', error);
    process.exit(1);
  }
})();
