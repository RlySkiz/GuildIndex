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

function normalizeSetting(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (['custom-emoji', 'custom-emojis', 'customemoji', 'custom'].includes(normalized)) {
    return 'custom-emoji';
  }
  return null;
}

module.exports = defineCommand({
  path: ['set', 'top'],
  slash: {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'top',
    description: 'Set top list display options',
    options: [
      {
        type: 'string',
        name: 'setting',
        description: 'Top display setting to adjust',
        required: true,
        choices: [
          ['custom-emoji', 'custom-emoji']
        ]
      },
      {
        type: 'boolean',
        name: 'enabled',
        description: 'True to show only custom emojis in top lists',
        required: true
      }
    ]
  },
  execute: async ({ message, parts, ctx }) => {
    const setting = normalizeSetting(parts[3]);
    const enabled = parseBooleanToken(parts[4]);

    if (setting !== 'custom-emoji' || enabled == null) {
      await message.reply('Usage: `/scan set top custom-emoji <true|false>`');
      return;
    }

    const result = await ctx.controlStore.setTopCustomEmojiOnly(enabled);
    if (typeof ctx.setActiveTopCustomEmojiOnly === 'function') {
      ctx.setActiveTopCustomEmojiOnly(enabled);
    }

    const scanRunning = Boolean(ctx.getActiveScanPromise?.());
    const stateLabel = enabled ? 'enabled' : 'disabled';
    if (result?.changed) {
      await message.reply(
        `Top custom-emoji-only mode ${stateLabel}. ` +
        (scanRunning
          ? 'Applied immediately; next status/top update will use this setting.'
          : 'It will apply on the next `/scan run` and `/scan top emotes`.')
      );
      return;
    }

    await message.reply(
      `Top custom-emoji-only mode is already ${stateLabel}. ` +
      (scanRunning ? 'Active scan will continue with this setting.' : 'No active scan is running.')
    );
  }
});
