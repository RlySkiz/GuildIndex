const { CommandHelper } = require('../_shared');

const topLogger = CommandHelper.scopedLogger('top');

const slash = {
  group: 'top',
  groupDescription: 'Show or manage top known scan stats',
  name: 'ignore',
  description: 'Exclude a channel from top channels/reacted lists',
  options: [
    {
      type: 'channel',
      name: 'channel',
      description: 'Channel to exclude from top lists',
      required: true
    }
  ],
  toParts: (interaction) => {
    const channel = interaction.options.getChannel('channel', true);
    return ['scan', 'top', 'ignore', String(channel.id)];
  }
};

async function execute({ message, parts, ctx }) {
  const targetId = String(parts[3] || '').trim();

  if (!ctx.isValidSnowflake(targetId)) {
    await message.reply('Invalid channel id. Usage: `/scan top ignore channel:<channel>`');
    return;
  }

  const result = await ctx.controlStore.addTopIgnoredChannelId(targetId);
  ctx.activeTopIgnoredIds?.add(targetId);
  if (result.changed) {
    topLogger.info(
      `top ignore set by ${message.author?.id || 'unknown'} ` +
      `(channel=${targetId}, ignored=true, guild=${ctx.config.guildId})`
    );
    await message.reply(`Channel ${targetId} will be ignored in top channels/reacted lists.`);
  } else {
    await message.reply(`Channel ${targetId} is already ignored in top lists.`);
  }

  if (!ctx.getActiveScanPromise?.()) {
    ctx.markIdleStatusDirty?.();
    await ctx.updateIdleStatusMessage?.();
  }
}

module.exports = {
  action: 'ignore',
  requiresReport: false,
  slash,
  execute
};
