const { CommandHelper } = require('../_shared');

const resetLogger = CommandHelper.scopedLogger('reset');

async function executeChannelsReset({ message, ctx }) {
  const ignored = ctx.controlStore.getIgnoredChannelIds();
  for (const id of ignored) {
    await ctx.controlStore.removeIgnoredChannelId(id);
    ctx.activeIgnoredIds.delete(id);
  }

  const topIgnored = ctx.controlStore.getTopIgnoredChannelIds();
  for (const id of topIgnored) {
    await ctx.controlStore.removeTopIgnoredChannelId(id);
    ctx.activeTopIgnoredIds.delete(id);
  }

  await ctx.controlStore.setSingleChannelModeChannelId(null);
  ctx.setActiveSingleChannelModeChannelId?.(null);
  const refresh = await ctx.refreshIdleScopeFromCheckpoints?.('reset-channels');

  resetLogger.info(
    `channels reset by ${message.author?.id || 'unknown'} ` +
    `(ignored=${ignored.length}, topIgnored=${topIgnored.length}, guild=${ctx.config.guildId}, refreshed=${refresh?.applied ? refresh.added : 0})`
  );

  await CommandHelper.replyTemporary(
    message,
    'Channel filters reset. No channels are ignored, no top channels are ignored, and channel-only mode is disabled.' +
    `${refresh?.applied ? ` Idle backlog refreshed (+${refresh.added}).` : ''}`
  );
}

module.exports = {
  executeChannelsReset
};
