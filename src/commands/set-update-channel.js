const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['set', 'update-channel'],
  slash: {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'update-channel',
    description: 'Set channel used for scan updater status message',
    options: [
      {
        type: 'channel',
        name: 'channel',
        description: 'Updater channel',
        required: true
      }
    ]
  },
  execute: async ({ message, parts, ctx }) => {
    const targetId = (parts[3] || message.channelId || '').trim();
    if (!ctx.isValidSnowflake(targetId)) {
      await message.reply('Invalid channel id. Usage: `/scan set update-channel channel:<channel>`');
      return;
    }

    let targetChannel;
    try {
      targetChannel = await ctx.client.channels.fetch(targetId);
    } catch {
      targetChannel = null;
    }

    if (!targetChannel?.isTextBased?.()) {
      await message.reply('That channel is not a valid text-based channel for status updates.');
      return;
    }

    const result = await ctx.controlStore.setStatusChannelId(targetId);
    if (!result.changed && result.reason === 'unchanged') {
      await message.reply(`Updater channel is already set to ${targetId}.`);
      return;
    }

    const suffix = ctx.getActiveScanPromise()
      ? ' It will apply on the next `/scan run`.'
      : ' It will be used for the next `/scan run`.';
    await message.reply(`Updater channel set to ${targetId}.${suffix}`);
  }
});
