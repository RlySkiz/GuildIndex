const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['set', 'update-rate'],
  slash: {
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
  },
  execute: async ({ message, parts, ctx }) => {
    const requestedSeconds = Number(parts[3]);
    if (!Number.isFinite(requestedSeconds) || requestedSeconds < 1 || requestedSeconds > 3600) {
      await message.reply('Invalid update rate. Usage: `/scan set update-rate seconds:<1-3600>`');
      return;
    }

    const nextMs = Math.round(requestedSeconds * 1000);
    const appliedMs = ctx.setStatusUpdateIntervalMs(nextMs);
    const appliedSeconds = (appliedMs / 1000).toFixed(appliedMs % 1000 === 0 ? 0 : 2);

    const suffix = ctx.getActiveScanPromise()
      ? ' Applied immediately to the active scan.'
      : ' It will apply on the next `/scan run`.';
    await message.reply(`Status update rate set to ${appliedSeconds}s.${suffix}`);
  }
});
