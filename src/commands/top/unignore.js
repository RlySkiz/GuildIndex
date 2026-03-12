const { CommandHelper } = require('../_shared');

const topLogger = CommandHelper.scopedLogger('top');

const slash = {
  group: 'top',
  groupDescription: 'Show or manage top known scan stats',
  name: 'unignore',
  description: 'Re-include a channel in top channels/reacted lists',
  options: [
    {
      type: 'channel',
      name: 'channel',
      description: 'Channel to re-include in top lists',
      required: true
    }
  ],
  toParts: (interaction) => {
    const channel = interaction.options.getChannel('channel', true);
    return ['scan', 'top', 'unignore', String(channel.id)];
  }
};

async function execute({ message, parts, ctx }) {
  const targetId = String(parts[3] || '').trim();

  if (!ctx.isValidSnowflake(targetId)) {
    await message.reply('Invalid channel id. Usage: `/scan top unignore channel:<channel>`');
    return;
  }

  const result = await ctx.controlStore.removeTopIgnoredChannelId(targetId);
  ctx.activeTopIgnoredIds?.delete(targetId);
  if (result.changed) {
    topLogger.info(
      `top ignore set by ${message.author?.id || 'unknown'} ` +
      `(channel=${targetId}, ignored=false, guild=${ctx.config.guildId})`
    );
    await message.reply(`Channel ${targetId} is now included in top channels/reacted lists again.`);
  } else {
    await message.reply(`Channel ${targetId} was not excluded from top lists.`);
  }

  if (!ctx.getActiveScanPromise?.()) {
    ctx.markIdleStatusDirty?.();
    await ctx.updateIdleStatusMessage?.();
  }
}

module.exports = {
  action: 'unignore',
  requiresReport: false,
  slash,
  execute
};
