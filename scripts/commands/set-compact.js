const { defineCommand } = require('./define-command');

function parseBooleanToken(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (['true', 'on', '1', 'yes', 'enable', 'enabled'].includes(normalized)) {
    return true;
  }
  if (['false', 'off', '0', 'no', 'disable', 'disabled'].includes(normalized)) {
    return false;
  }
  return null;
}

module.exports = defineCommand({
  path: ['set', 'compact'],
  slash: {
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
  },
  execute: async ({ message, parts, ctx }) => {
    const parsed = parseBooleanToken(parts[3]);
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
});
