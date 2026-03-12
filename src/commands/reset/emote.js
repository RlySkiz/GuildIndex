const { CommandHelper } = require('../_shared');

const resetLogger = CommandHelper.scopedLogger('reset');

async function executeEmoteReset({ message, ctx, persistedStatusTarget }) {
  const confirmed = await CommandHelper.confirmWithReactions(message, ctx, [
    'This will purge all bot application emojis. Are you sure? React with ✅ to continue or ❌ to cancel.',
    'Emoji purge can take a long time due Discord rate limits. React with ✅ again to confirm, or ❌ to cancel.'
  ]);
  if (!confirmed) {
    return;
  }

  const stopResult = await ctx.stopActiveScanForReset();
  const emojiResult = await ctx.resetEmojiStorage();
  await ctx.postResetUpdaterNotice(
    persistedStatusTarget,
    ctx.controlStore.getStatusChannelId() || message.channelId
  );

  resetLogger.info(
    `emote reset completed by ${message.author?.id || 'unknown'} ` +
    `(cleared=${emojiResult.clearedCount || 0}, hadActiveScan=${Boolean(stopResult.hadActiveScan)}, guild=${ctx.config.guildId})`
  );

  await CommandHelper.replyTemporary(
    message,
    `Emoji reset complete. ${stopResult.hadActiveScan ? 'The active scan was stopped for this reset. ' : ''}` +
    `Cleared ${emojiResult.clearedCount || 0} application emoji item(s).`
  );
}

module.exports = {
  executeEmoteReset
};
