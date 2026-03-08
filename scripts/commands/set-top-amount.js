const { defineCommand } = require('./define-command');

function normalizeTarget(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (['emoji', 'emojis', 'emote', 'emotes'].includes(value)) return 'emoji';
  if (['channel', 'channels'].includes(value)) return 'channel';
  if (['react', 'reacts', 'reaction', 'reactions', 'reacted'].includes(value)) return 'reacts';
  if (['member', 'members', 'poster', 'posters'].includes(value)) return 'member';
  return null;
}

module.exports = defineCommand({
  path: ['set', 'top-amount'],
  slash: {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'top-amount',
    description: 'Set default top list amount for status sections',
    options: [
      {
        type: 'string',
        name: 'target',
        description: 'Which top list to adjust',
        required: true,
        choices: [
          ['emoji', 'emoji'],
          ['channel', 'channel'],
          ['reacts', 'reacts'],
          ['member', 'member']
        ]
      },
      {
        type: 'number',
        name: 'count',
        description: 'How many entries to show (1-100)',
        required: true
      }
    ]
  },
  execute: async ({ message, parts, ctx }) => {
    const target = normalizeTarget(parts[3]);
    const requestedCount = Math.floor(Number(parts[4]));

    if (!target) {
      await message.reply('Invalid target. Usage: `/scan set top-amount <emoji|channel|reacts|member> <1-100>`');
      return;
    }

    if (!Number.isFinite(requestedCount) || requestedCount < 1 || requestedCount > 100) {
      await message.reply('Invalid count. Usage: `/scan set top-amount <emoji|channel|reacts|member> <1-100>`');
      return;
    }

    const result = await ctx.controlStore.setTopAmount(target, requestedCount);
    if (!result?.changed && result?.reason === 'invalid-value') {
      await message.reply('Invalid count. Usage: `/scan set top-amount <emoji|channel|reacts|member> <1-100>`');
      return;
    }

    if (typeof ctx.setActiveTopAmount === 'function') {
      ctx.setActiveTopAmount(target, requestedCount);
    }

    const scanRunning = Boolean(ctx.getActiveScanPromise?.());
    const appliedCount = Number(result?.value || requestedCount);
    if (result?.changed) {
      await message.reply(
        `Top amount for ${target} set to ${appliedCount}. ` +
        (scanRunning
          ? 'Applied immediately; next status refresh will use it.'
          : 'It will apply on the next `/scan run`.')
      );
      return;
    }

    await message.reply(
      `Top amount for ${target} is already ${appliedCount}. ` +
      (scanRunning ? 'Active scan will continue with this setting.' : 'No active scan is running.')
    );
  }
});
