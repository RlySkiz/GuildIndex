const { CommandHelper } = require('../_shared');

const setLogger = CommandHelper.scopedLogger('set');

const slash = {
  group: 'set',
  groupDescription: 'Set scan runtime options',
  name: 'compact',
  description: 'Always use compact status layout during scan updates',
  options: [
    {
      type: 'boolean',
      name: 'enabled',
      description: 'True to force compact mode, false for normal mode',
      required: true
    }
  ]
};

async function execute({ message, parts, ctx }) {
  const parsed = CommandHelper.parseBooleanToken(parts[3]);
  if (parsed == null) {
    await message.reply('Invalid value. Usage: `/scan set compact <true|false>`');
    return;
  }

  const result = await ctx.controlStore.setCompactMode(parsed);
  if (typeof ctx.setActiveCompactMode === 'function') {
    ctx.setActiveCompactMode(parsed);
  }

  const scanRunning = Boolean(ctx.getActiveScanPromise?.());
  const stateLabel = parsed ? 'enabled' : 'disabled';
  if (result.changed) {
    setLogger.info(
      `compact mode set by ${message.author?.id || 'unknown'} ` +
      `(enabled=${parsed}, guild=${ctx.config.guildId})`
    );
    await message.reply(
      `Compact mode ${stateLabel}. ` +
      (scanRunning
        ? 'Applied immediately; next status refresh will use the new mode.'
        : 'It will apply on the next `/scan run`.')
    );
    return;
  }

  await message.reply(
    `Compact mode is already ${stateLabel}. ` +
    (scanRunning ? 'Active scan will continue with this mode.' : 'No active scan is running.')
  );
}

module.exports = {
  action: 'compact',
  slash,
  execute
};
