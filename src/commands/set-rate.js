const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['set', 'rate'],
  slash: {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'rate',
    description: 'Set active scan request rate',
    options: [
      {
        type: 'number',
        name: 'rps',
        description: 'Requests per second',
        required: true
      }
    ]
  },
  execute: async ({ message, parts, ctx }) => {
    const activeScanPromise = ctx.getActiveScanPromise();
    const activeRequestPacer = ctx.getActiveRequestPacer();

    if (!activeScanPromise || !activeRequestPacer) {
      await message.reply('No active scan is running. Start one with `/scan run` first.');
      return;
    }

    const requestedRps = Number(parts[3]);
    const maxDynamicRps = Math.max(1, Number(ctx.config.maxDynamicRps || 40));
    if (!Number.isFinite(requestedRps) || requestedRps < 1 || requestedRps > maxDynamicRps) {
      await message.reply(`Invalid speed. Usage: \`/scan set rate rps:<1-${maxDynamicRps}>\``);
      return;
    }

    const changed = activeRequestPacer.setRequestsPerSecond(requestedRps);
    if (!changed) {
      await message.reply('Failed to update scan speed.');
      return;
    }

    await message.reply(`Scan speed updated to ${activeRequestPacer.getRequestsPerSecond().toFixed(2)} req/sec (max ${maxDynamicRps}).`);
  }
});
