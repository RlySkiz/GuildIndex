const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['set', 'top-ignore'],
  slash: [
    {
      group: 'set',
      groupDescription: 'Set scan runtime options',
      name: 'top-ignore',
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
        return ['scan', 'set', 'top-ignore', String(channel.id)];
      }
    },
    {
      group: 'set',
      groupDescription: 'Set scan runtime options',
      name: 'top-unignore',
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
        return ['scan', 'set', 'top-unignore', String(channel.id)];
      }
    }
  ],
  execute: async ({ message, parts, ctx }) => {
    const action = String(parts[2] || '').trim().toLowerCase();
    const targetId = String(parts[3] || '').trim();

    if (!ctx.isValidSnowflake(targetId)) {
      await message.reply('Invalid channel id. Usage: `/scan set top-ignore channel:<channel>`');
      return;
    }

    const removing = action === 'top-unignore';
    if (removing) {
      const result = await ctx.controlStore.removeTopIgnoredChannelId(targetId);
      ctx.activeTopIgnoredIds?.delete(targetId);
      if (result.changed) {
        await message.reply(`Channel ${targetId} is now included in top channels/reacted lists again.`);
      } else {
        await message.reply(`Channel ${targetId} was not excluded from top lists.`);
      }
    } else {
      const result = await ctx.controlStore.addTopIgnoredChannelId(targetId);
      ctx.activeTopIgnoredIds?.add(targetId);
      if (result.changed) {
        await message.reply(`Channel ${targetId} will be ignored in top channels/reacted lists.`);
      } else {
        await message.reply(`Channel ${targetId} is already ignored in top lists.`);
      }
    }

    if (!ctx.getActiveScanPromise?.()) {
      ctx.markIdleStatusDirty?.();
      await ctx.updateIdleStatusMessage?.();
    }
  }
});
