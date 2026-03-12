const { CommandHelper } = require('../_shared');

const topLogger = CommandHelper.scopedLogger('top');

const slash = {
  group: 'top',
  groupDescription: 'Show or manage top known scan stats',
  name: 'custom-emoji',
  description: 'Show only custom emojis in top lists',
  options: [
    {
      type: 'boolean',
      name: 'enabled',
      description: 'True to show only custom emojis in top lists',
      required: true
    }
  ]
};

async function execute({ message, parts, ctx }) {
  const enabled = CommandHelper.parseBooleanToken(parts[3]);

  if (enabled == null) {
    await message.reply('Usage: `/scan top custom-emoji enabled:<true|false>`');
    return;
  }

  const result = await ctx.controlStore.setTopCustomEmojiOnly(enabled);
  if (typeof ctx.setActiveTopCustomEmojiOnly === 'function') {
    ctx.setActiveTopCustomEmojiOnly(enabled);
  }

  const scanRunning = Boolean(ctx.getActiveScanPromise?.());
  const stateLabel = enabled ? 'enabled' : 'disabled';
  if (result?.changed) {
    topLogger.info(
      `top custom-emoji set by ${message.author?.id || 'unknown'} ` +
      `(enabled=${enabled}, guild=${ctx.config.guildId})`
    );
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

module.exports = {
  action: 'custom-emoji',
  requiresReport: false,
  slash,
  execute
};
