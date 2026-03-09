const { DebugLogger } = require('../../../util/DebugLogger');

function createService(context = {}) {
  const {
    client,
    config,
    getSlashCommandName,
    startReadyIntervals,
    gracefulShutdown,
    getIsShuttingDown,
    getActiveScanPromise,
    getActiveSingleChannelModeChannelId,
    recordIdleMessage,
    handleIdleDeletion
  } = context;
  const logger = new DebugLogger({ scope: 'bot/runtime' });

  const registerDiscordRuntimeHandlers = () => {
    client.on('messageCreate', async (message) => {
      if (getIsShuttingDown()) {
        return;
      }

      if (message.author?.bot || !message.guildId || message.guildId !== config.guildId) {
        return;
      }

      const singleChannelModeChannelId = String(getActiveSingleChannelModeChannelId() || '').trim();
      if (
        singleChannelModeChannelId &&
        message.channelId !== singleChannelModeChannelId &&
        String(message.channel?.parentId || '') !== singleChannelModeChannelId
      ) {
        return;
      }

      if (!getActiveScanPromise()) {
        await recordIdleMessage(message);
      }
    });

    client.on('messageDelete', async (message) => {
      if (getActiveScanPromise() || message?.guildId !== config.guildId) {
        return;
      }

      await handleIdleDeletion(message);
    });

    client.once('clientReady', () => {
      logger.info(`Bot is online as ${client.user?.tag || 'unknown-user'}.`);
      logger.info(`Idle mode enabled. Use '${getSlashCommandName()} run' in guild ${config.guildId} to start a scan.`);
      startReadyIntervals();
    });
  };

  const registerProcessHandlers = () => {
    process.on('SIGINT', async () => {
      await gracefulShutdown('SIGINT');
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await gracefulShutdown('SIGTERM');
      process.exit(0);
    });
  };

  return {
    registerDiscordRuntimeHandlers,
    registerProcessHandlers
  };
}

module.exports = {
  createService
};
