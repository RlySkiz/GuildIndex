const {
  ResetHelper
} = require('./_shared');
const { CommandHelper } = require('../_shared');

const resetLogger = CommandHelper.scopedLogger('reset');

async function executeDatabaseReset({ message, ctx, persistedStatusTarget }) {
  const firstScanStartMs = await ctx.readFirstKnownScanStartMs(
    ctx.config.statePath,
    ctx.config.messagesRootPath
  );
  const confirmed = await CommandHelper.confirmWithReactions(message, ctx, [
    'This will reset the currently stored scan database. Are you sure? React with ✅ to continue or ❌ to cancel.',
    `Again, this will completely reset accumulated scan storage since ${ctx.formatDiscordFullTime(firstScanStartMs)}. ` +
      'If you are absolutely sure, react with ✅ again. React ❌ to cancel.'
  ]);
  if (!confirmed) {
    return;
  }

  await ctx.stopActiveScanForReset();
  await ctx.clearBufferedLiveState?.();
  await ctx.postResetUpdaterNotice(
    persistedStatusTarget,
    ctx.controlStore.getStatusChannelId() || message.channelId,
    { replaceExisting: true, deleteOnly: true }
  );
  await ResetHelper.deleteScanArtifactsExceptEmoji(ctx.config.scanRootPath);
  await ResetHelper.rebuildGuildSettingsAfterDatabaseReset(ctx);

  resetLogger.info(
    `database reset completed by ${message.author?.id || 'unknown'} ` +
    `(guild=${ctx.config.guildId}, preserved=emoji.json,guild_settings)`
  );

  await CommandHelper.replyTemporary(
    message,
    'Database reset complete. Scan storage was cleared, emoji storage was preserved, and guild settings were rebuilt with the updater channel and allowed role kept.'
  );
}

module.exports = {
  executeDatabaseReset
};
