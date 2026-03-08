const { defineCommand } = require('./define-command');

function scheduleDelete(messageRef, delayMs) {
  if (!messageRef || typeof messageRef.delete !== 'function') {
    return;
  }

  const waitMs = Math.max(250, Number(delayMs || 0));
  setTimeout(() => {
    void messageRef.delete().catch(() => {
    });
  }, waitMs);
}

async function replyTemporary(message, content, delayMs = 8_000) {
  const sent = await message.reply(content);
  scheduleDelete(sent, delayMs);
  return sent;
}

module.exports = defineCommand({
  path: ['reset'],
  slash: [
    {
      group: 'reset',
      groupDescription: 'Reset scan data or settings',
      name: 'database',
      description: 'Reset stored scan database artifacts',
      toParts: () => ['scan', 'reset', 'database']
    },
    {
      group: 'reset',
      groupDescription: 'Reset scan data or settings',
      name: 'emote',
      description: 'Purge all bot application emojis (can take a while)',
      toParts: () => ['scan', 'reset', 'emote']
    },
    {
      group: 'reset',
      groupDescription: 'Reset scan data or settings',
      name: 'settings',
      description: 'Reset runtime command settings to defaults',
      toParts: () => ['scan', 'reset', 'settings']
    },
    {
      group: 'reset',
      groupDescription: 'Reset scan data or settings',
      name: 'channels',
      description: 'Reset channel blacklist settings',
      toParts: () => ['scan', 'reset', 'channels']
    },
    {
      group: 'reset',
      groupDescription: 'Reset scan data or settings',
      name: 'roles',
      description: 'Clear allowed role and return to admin-only access',
      toParts: () => ['scan', 'reset', 'roles']
    }
  ],
  execute: async ({ message, parts, ctx }) => {
    const resetTarget = (parts[2] || '').toLowerCase();
    if (!resetTarget || (resetTarget !== 'database' && resetTarget !== 'emote' && resetTarget !== 'settings' && resetTarget !== 'channels' && resetTarget !== 'roles')) {
      await replyTemporary(message, 'Usage: `/scan reset <database|emote|settings|channels|roles>`');
      return;
    }

    if (resetTarget === 'roles') {
      const result = await ctx.controlStore.setAllowedRoleId(null);
      if (!result.changed) {
        await replyTemporary(message, 'Allowed role is already cleared. Access is Administrator-only.');
        return;
      }

      await replyTemporary(message, 'Allowed role cleared. Access is now Administrator-only.');
      return;
    }

    if (resetTarget === 'channels') {
      const ignored = ctx.controlStore.getIgnoredChannelIds();
      for (const id of ignored) {
        await ctx.controlStore.removeIgnoredChannelId(id);
        ctx.activeIgnoredIds.delete(id);
      }

      await ctx.controlStore.setSingleChannelModeChannelId(null);
      ctx.setActiveSingleChannelModeChannelId?.(null);
      const refresh = await ctx.refreshIdleScopeFromCheckpoints?.('reset-channels');

      await replyTemporary(
        message,
        'Channel filters reset. No channels are ignored and channel-only mode is disabled.' +
        `${refresh?.applied ? ` Idle backlog refreshed (+${refresh.added}).` : ''}`
      );
      return;
    }

    if (resetTarget === 'settings') {
      const stopResult = await ctx.stopActiveScanForReset();
      await ctx.controlStore.setAllowedRoleId(null);
      ctx.setActiveRequestPacer(null);

      await replyTemporary(
        message,
        `Settings reset to defaults. ${stopResult.hadActiveScan ? 'The active scan was stopped for this reset. ' : ''}` +
        'Access is now Administrator-only and custom runtime scan speed is cleared. ' +
        'Admins can resume with `/scan run`, or re-enable role access with `/scan set allowed-role`.'
      );
      return;
    }

    if (ctx.isResetInProgress()) {
      await replyTemporary(message, 'A reset confirmation is already in progress.');
      return;
    }

    ctx.setResetInProgress(true);
    try {
      const persistedStatusTarget = await ctx.readPersistedStatusMessage(ctx.config.guildSettingsPath);

      if (resetTarget === 'emote') {
        const firstPrompt = await message.reply(
          'This will purge all bot application emojis. Are you sure? React with ✅ to continue or ❌ to cancel.'
        );
        scheduleDelete(firstPrompt, 10_000);
        await ctx.addResetReactions(firstPrompt);
        const firstReaction = await ctx.waitForResetReaction(firstPrompt, message.author.id);

        if (!firstReaction || firstReaction.emoji?.name === '❌') {
          await replyTemporary(message, 'Reset cancelled.');
          return;
        }

        const secondPrompt = await message.reply(
          'Emoji purge can take a long time due Discord rate limits. React with ✅ again to confirm, or ❌ to cancel.'
        );
        scheduleDelete(secondPrompt, 10_000);
        await ctx.addResetReactions(secondPrompt);
        const secondReaction = await ctx.waitForResetReaction(secondPrompt, message.author.id);

        if (!secondReaction || secondReaction.emoji?.name === '❌') {
          await replyTemporary(message, 'Reset cancelled.');
          return;
        }

        const stopResult = await ctx.stopActiveScanForReset();
        const emojiResult = await ctx.resetEmojiStorage();
        await ctx.postResetUpdaterNotice(
          persistedStatusTarget,
          ctx.controlStore.getStatusChannelId() || message.channelId
        );

        await replyTemporary(
          message,
          `Emoji reset complete. ${stopResult.hadActiveScan ? 'The active scan was stopped for this reset. ' : ''}` +
          `Cleared ${emojiResult.clearedCount || 0} application emoji item(s).`
        );
        return;
      }

      const firstPrompt = await message.reply(
        'This will reset the currently stored scan database. Are you sure? React with ✅ to continue or ❌ to cancel.'
      );
      scheduleDelete(firstPrompt, 10_000);
      await ctx.addResetReactions(firstPrompt);
      const firstReaction = await ctx.waitForResetReaction(firstPrompt, message.author.id);

      if (!firstReaction || firstReaction.emoji?.name === '❌') {
        await replyTemporary(message, 'Reset cancelled.');
        return;
      }

      const firstScanStartMs = await ctx.readFirstKnownScanStartMs(
        ctx.config.statePath,
        ctx.config.snapshotPath
      );
      const secondPrompt = await message.reply(
        `Again, this will completely reset accumulated scan storage since ${ctx.formatDiscordFullTime(firstScanStartMs)}. ` +
        'If you are absolutely sure, react with ✅ again. React ❌ to cancel.'
      );
      scheduleDelete(secondPrompt, 10_000);
      await ctx.addResetReactions(secondPrompt);
      const secondReaction = await ctx.waitForResetReaction(secondPrompt, message.author.id);

      if (!secondReaction || secondReaction.emoji?.name === '❌') {
        await replyTemporary(message, 'Reset cancelled.');
        return;
      }

      await ctx.stopActiveScanForReset();
      await ctx.resetStoredScanData({ includeEmojiStorage: false });
      await ctx.ensureFreshResetBaselineState(ctx.config.statePath, ctx.config.checkpointsPath);
      await ctx.controlStore.setCompactMode(false);
      ctx.setActiveCompactMode?.(false);
      await ctx.postResetUpdaterNotice(
        persistedStatusTarget,
        ctx.controlStore.getStatusChannelId() || message.channelId,
        { replaceExisting: true, deleteOnly: true }
      );
      await ctx.writeStrictResetBaselineArtifacts(ctx.config.statePath, ctx.config.checkpointsPath);
      await replyTemporary(
        message,
        'Database reset complete. Existing updater message was removed. Use /scan run to start a new scan.'
      );
    } finally {
      ctx.setResetInProgress(false);
    }
  }
});
