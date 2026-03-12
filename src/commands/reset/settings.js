const { CommandHelper } = require('../_shared');

const resetLogger = CommandHelper.scopedLogger('reset');

async function executeSettingsReset({ message, ctx }) {
  const stopResult = await ctx.stopActiveScanForReset();
  await ctx.controlStore.setAllowedRoleId(null);
  ctx.setActiveRequestPacer(null);

  resetLogger.info(
    `settings reset by ${message.author?.id || 'unknown'} ` +
    `(hadActiveScan=${Boolean(stopResult.hadActiveScan)}, guild=${ctx.config.guildId})`
  );

  await CommandHelper.replyTemporary(
    message,
    `Settings reset to defaults. ${stopResult.hadActiveScan ? 'The active scan was stopped for this reset. ' : ''}` +
    'Access is now Administrator-only. ' +
    'Admins can resume with `/scan run`, or re-enable role access with `/scan set allowed-role`.'
  );
}

module.exports = {
  executeSettingsReset
};
