const { CommandHelper } = require('../_shared');

const setLogger = CommandHelper.scopedLogger('set');

const slash = [
  {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'channel-only',
    description: 'Scan only one channel and its threads',
    options: [
      {
        type: 'channel',
        name: 'channel',
        description: 'Only this channel (and its threads) will be scanned',
        required: true
      }
    ],
    toParts: (interaction) => {
      const channel = interaction.options.getChannel('channel', true);
      return ['scan', 'set', 'channel-only', String(channel.id)];
    }
  },
  {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'channel-only-clear',
    description: 'Disable channel-only scan mode',
    toParts: () => ['scan', 'set', 'channel-only', 'clear']
  }
];

async function execute({ message, parts, ctx }) {
  const rawTarget = String(parts[3] || '').trim();
  const clearRequested = ['clear', 'none', 'off', 'disable'].includes(rawTarget.toLowerCase());

  if (clearRequested) {
    const hasActiveScan = Boolean(ctx.getActiveScanPromise?.());
    let stopNotice = '';
    if (hasActiveScan) {
      const stop = ctx.requestScanStop?.(message.author?.id);
      if (stop?.accepted) {
        stopNotice = ' Active scan stop requested due to mode change. Start `/scan run` again after stop confirmation.';
      }
    }
    const cleared = await ctx.controlStore.setSingleChannelModeChannelId(null);
    ctx.setActiveSingleChannelModeChannelId?.(null);
    const refresh = await ctx.refreshIdleScopeFromCheckpoints?.('channel-only-clear');
    if (cleared.changed) {
      setLogger.info(
        `channel-only cleared by ${message.author?.id || 'unknown'} ` +
        `(guild=${ctx.config.guildId}, refreshed=${refresh?.applied ? refresh.added : 0})`
      );
    }
    await message.reply(cleared.changed
      ? `Single-channel mode disabled. Normal channel selection rules are active again.${refresh?.applied ? ` Idle backlog refreshed (+${refresh.added}).` : ''}${stopNotice}`
      : 'Single-channel mode is already disabled.');
    return;
  }

  if (!ctx.isValidSnowflake(rawTarget)) {
    await message.reply('Invalid channel id. Usage: `/scan set channel-only channel:<channel>`');
    return;
  }

  const result = await ctx.controlStore.setSingleChannelModeChannelId(rawTarget);
  ctx.setActiveSingleChannelModeChannelId?.(rawTarget);
  const hasActiveScan = Boolean(ctx.getActiveScanPromise?.());
  let stopNotice = '';
  if (hasActiveScan) {
    const stop = ctx.requestScanStop?.(message.author?.id);
    if (stop?.accepted) {
      stopNotice = ' Active scan stop requested due to mode change. Start `/scan run` again after stop confirmation.';
    }
  }
  const refresh = await ctx.refreshIdleScopeFromCheckpoints?.('channel-only-set');
  if (result.changed) {
    setLogger.info(
      `channel-only set by ${message.author?.id || 'unknown'} ` +
      `(channel=${rawTarget}, guild=${ctx.config.guildId}, refreshed=${refresh?.applied ? refresh.added : 0})`
    );
    await message.reply(
      `Single-channel mode enabled for ${rawTarget}. All other channels are skipped.` +
      `${refresh?.applied ? ` Idle backlog refreshed (+${refresh.added}).` : ''}` +
      `${stopNotice}`
    );
    return;
  }

  await message.reply(`Single-channel mode is already set to ${rawTarget}.`);
}

module.exports = {
  actions: ['channel-only', 'channel-only-clear'],
  slash,
  execute
};
