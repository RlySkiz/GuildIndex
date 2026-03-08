const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['set', 'channel'],
  slash: [
    {
      group: 'set',
      groupDescription: 'Set scan runtime options',
      name: 'channel',
      description: 'Set channel blacklist state',
      options: [
        {
          type: 'channel',
          name: 'channel',
          description: 'Target channel or thread',
          required: true
        },
        {
          type: 'boolean',
          name: 'ignored',
          description: 'True to ignore channel, false to include it',
          required: true
        }
      ]
    },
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
        return ['scan', 'set', 'channel', 'only', String(channel.id)];
      }
    },
    {
      group: 'set',
      groupDescription: 'Set scan runtime options',
      name: 'channel-only-clear',
      description: 'Disable channel-only scan mode',
      toParts: () => ['scan', 'set', 'channel', 'only', 'clear']
    }
  ],
  execute: async ({ message, parts, ctx }) => {
    const maybeOnlyToken = String(parts[3] || '').trim().toLowerCase();
    if (maybeOnlyToken === 'only') {
      const rawTarget = String(parts[4] || '').trim();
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
        await message.reply(
          `Single-channel mode enabled for ${rawTarget}. All other channels are skipped.` +
          `${refresh?.applied ? ` Idle backlog refreshed (+${refresh.added}).` : ''}` +
          `${stopNotice}`
        );
      } else {
        await message.reply(`Single-channel mode is already set to ${rawTarget}.`);
      }
      return;
    }

    const targetId = String(parts[3] || '').trim();
    const boolToken = String(parts[4] || '').trim().toLowerCase();

    if (!ctx.isValidSnowflake(targetId)) {
      await message.reply('Invalid channel id. Usage: `/scan set channel channel:<channel> ignored:<true|false>`');
      return;
    }

    if (boolToken !== 'true' && boolToken !== 'false') {
      await message.reply('Invalid boolean value. Usage: `/scan set channel channel:<channel> ignored:<true|false>`');
      return;
    }
    const nextIgnored = boolToken === 'true';

    if (nextIgnored) {
      const result = await ctx.controlStore.addIgnoredChannelId(targetId);
      ctx.activeIgnoredIds.add(targetId);
      if (result.changed) {
        await message.reply(`Channel ${targetId} is now set to ignored.`);
      } else {
        await message.reply(`Channel ${targetId} was already ignored.`);
      }
      return;
    }

    const result = await ctx.controlStore.removeIgnoredChannelId(targetId);
    ctx.activeIgnoredIds.delete(targetId);
    if (result.changed) {
      await message.reply(`Channel ${targetId} is now set to not ignored and will resume from checkpoint cursor.`);
    } else {
      await message.reply(`Channel ${targetId} was already not ignored.`);
    }
  }
});
