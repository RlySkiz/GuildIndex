const { CommandHelper } = require('../_shared');

const setLogger = CommandHelper.scopedLogger('set');

const slash = {
  group: 'set',
  groupDescription: 'Set scan runtime options',
  name: 'update-rate',
  description: 'Set status update rate in seconds',
  options: [
    {
      type: 'number',
      name: 'seconds',
      description: 'Status update interval in seconds',
      required: true
    }
  ]
};

async function execute({ message, parts, ctx }) {
  const requestedSeconds = Number(parts[3]);
  if (!Number.isFinite(requestedSeconds) || requestedSeconds < 1 || requestedSeconds > 3600) {
    await message.reply('Invalid update rate. Usage: `/scan set update-rate seconds:<1-3600>`');
    return;
  }

  const nextMs = Math.round(requestedSeconds * 1000);
  const appliedMs = ctx.setStatusUpdateIntervalMs(nextMs);
  const appliedSeconds = (appliedMs / 1000).toFixed(appliedMs % 1000 === 0 ? 0 : 2);

  setLogger.info(
    `status update rate set by ${message.author?.id || 'unknown'} ` +
    `(seconds=${appliedSeconds}, guild=${ctx.config.guildId})`
  );

  const suffix = ctx.getActiveScanPromise()
    ? ' Applied immediately to the active scan.'
    : ' It will apply on the next `/scan run`.';
  await message.reply(`Status update rate set to ${appliedSeconds}s.${suffix}`);
}

module.exports = {
  action: 'update-rate',
  slash,
  execute
};
