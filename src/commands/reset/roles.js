const { CommandHelper } = require('../_shared');

const resetLogger = CommandHelper.scopedLogger('reset');

async function executeRolesReset({ message, ctx }) {
  const result = await ctx.controlStore.setAllowedRoleId(null);
  if (!result.changed) {
    await CommandHelper.replyTemporary(message, 'Allowed role is already cleared. Access is Administrator-only.');
    return;
  }

  resetLogger.info(
    `roles reset by ${message.author?.id || 'unknown'} ` +
    `(guild=${ctx.config.guildId})`
  );

  await CommandHelper.replyTemporary(message, 'Allowed role cleared. Access is now Administrator-only.');
}

module.exports = {
  executeRolesReset
};
