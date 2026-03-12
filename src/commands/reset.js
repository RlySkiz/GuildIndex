const { command } = require('./_command');
const { CommandHelper } = require('./_shared');
const { executeRolesReset } = require('./reset/roles');
const { executeChannelsReset } = require('./reset/channels');
const { executeSettingsReset } = require('./reset/settings');
const { executeEmoteReset } = require('./reset/emote');
const { executeDatabaseReset } = require('./reset/database');

const RESET_TARGETS = new Set(['database', 'emote', 'settings', 'channels', 'roles']);

module.exports = command({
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
    if (!RESET_TARGETS.has(resetTarget)) {
      await CommandHelper.replyTemporary(message, 'Usage: `/scan reset <database|emote|settings|channels|roles>`');
      return;
    }

    if (resetTarget === 'roles') {
      await executeRolesReset({ message, ctx });
      return;
    }

    if (resetTarget === 'channels') {
      await executeChannelsReset({ message, ctx });
      return;
    }

    if (resetTarget === 'settings') {
      await executeSettingsReset({ message, ctx });
      return;
    }

    if (ctx.isResetInProgress()) {
      await CommandHelper.replyTemporary(message, 'A reset confirmation is already in progress.');
      return;
    }

    ctx.setResetInProgress(true);
    try {
      const persistedStatusTarget = await ctx.readPersistedStatusMessage(ctx.config.guildSettingsPath);

      if (resetTarget === 'emote') {
        await executeEmoteReset({ message, ctx, persistedStatusTarget });
        return;
      }

      await executeDatabaseReset({ message, ctx, persistedStatusTarget });
    } finally {
      ctx.setResetInProgress(false);
    }
  }
});
