require('dotenv').config();
const { resolveConfig } = require('./config');
const { runGuildScan, runIdleEmojiSyncMaintenance } = require('./scanner');
const runtime = require('./classes/bot/Runtime');
const command = require('./classes/bot/Command');
const { DebugLogger } = require('./util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/runtime' });


async function main() {
  const config = resolveConfig();

  if (!config.token) {
    throw new Error('Missing bot token. Set DISCORD_BOT_TOKEN in your .env file.');
  }

  if (!config.guildId) {
    throw new Error('Missing guild id. Set DISCORD_GUILD_ID in your .env file.');
  }

  const {
    startRuntime
  } = await runtime.createBootstrapRuntime({
    config,
    runGuildScan,
    runIdleEmojiSyncMaintenance
  });

  await startRuntime({
    registerCommandHandler: command.registerCommandHandler,
    token: config.token
  });
}

main().catch((error) => {
  logger.error(`Bot startup failed: ${error.message}`);
  process.exitCode = 1;
});
