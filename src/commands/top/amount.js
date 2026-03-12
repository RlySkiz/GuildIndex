const { TopHelper } = require('./_shared');
const { CommandHelper } = require('../_shared');

const topLogger = CommandHelper.scopedLogger('top');

const slash = {
  group: 'top',
  groupDescription: 'Show or manage top known scan stats',
  name: 'amount',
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
  ],
  toParts: (interaction) => {
    const target = interaction.options.getString('target', true);
    const count = interaction.options.getNumber('count', true);
    return ['scan', 'top', 'amount', String(target), String(count)];
  }
};

async function execute({ message, parts, ctx }) {
  const target = TopHelper.normalizeTopAmountTarget(parts[3]);
  const requestedCount = Math.floor(Number(parts[4]));

  if (!target) {
    await message.reply('Invalid target. Usage: `/scan top amount target:<emoji|channel|reacts|member> count:<1-100>`');
    return;
  }

  if (!Number.isFinite(requestedCount) || requestedCount < 1 || requestedCount > 100) {
    await message.reply('Invalid count. Usage: `/scan top amount target:<emoji|channel|reacts|member> count:<1-100>`');
    return;
  }

  const result = await ctx.controlStore.setTopAmount(target, requestedCount);
  if (!result?.changed && result?.reason === 'invalid-value') {
    await message.reply('Invalid count. Usage: `/scan top amount target:<emoji|channel|reacts|member> count:<1-100>`');
    return;
  }

  if (typeof ctx.setActiveTopAmount === 'function') {
    ctx.setActiveTopAmount(target, requestedCount);
  }

  const scanRunning = Boolean(ctx.getActiveScanPromise?.());
  const appliedCount = Number(result?.value || requestedCount);
  if (result?.changed) {
    topLogger.info(
      `top amount set by ${message.author?.id || 'unknown'} ` +
      `(target=${target}, count=${appliedCount}, guild=${ctx.config.guildId})`
    );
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

module.exports = {
  action: 'amount',
  requiresReport: false,
  slash,
  execute
};
