const fs = require('fs/promises');
const path = require('path');
const { defaultControlState, defaultChannelUpdatesState } = require('../../classes/storage/Services/Control/StateService');

class ResetHelper {
  static buildResetGuildSettings(controlStore) {
    const baseline = defaultControlState();
    const statusUpdaterChannelId = String(controlStore?.getStatusChannelId?.() || '').trim() || null;
    const allowedRoleId = String(controlStore?.getAllowedRoleId?.() || '').trim() || null;

    return {
      ...baseline,
      statusUpdaterChannelId,
      allowedRoleId,
      updatedAt: new Date().toISOString()
    };
  }

  static async deleteScanArtifactsExceptEmoji(scanRootPath) {
    const normalizedRoot = String(scanRootPath || '').trim();
    const result = {
      deleted: [],
      missing: [],
      failed: []
    };

    if (!normalizedRoot) {
      return result;
    }

    let entries = [];
    try {
      entries = await fs.readdir(normalizedRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        result.missing.push(normalizedRoot);
        return result;
      }
      throw error;
    }

    for (const entry of entries) {
      if (!entry?.name || entry.name === 'emoji.json') {
        continue;
      }

      const targetPath = path.join(normalizedRoot, entry.name);
      try {
        await fs.rm(targetPath, { recursive: true, force: true });
        result.deleted.push(targetPath);
      } catch (error) {
        result.failed.push({ path: targetPath, error: error.message });
      }
    }

    if (result.failed.length) {
      const detail = result.failed.map((item) => `${item.path} (${item.error})`).join('; ');
      throw new Error(`Reset failed for: ${detail}`);
    }

    return result;
  }

  static async rebuildGuildSettingsAfterDatabaseReset(ctx) {
    const rebuiltSettings = ResetHelper.buildResetGuildSettings(ctx.controlStore);
    ctx.controlStore.settings = rebuiltSettings;
    ctx.controlStore.channelUpdates = defaultChannelUpdatesState();
    await ctx.controlStore.saveSettings();

    if (ctx.activeIgnoredIds?.clear) {
      ctx.activeIgnoredIds.clear();
    }
    if (ctx.activeTopIgnoredIds?.clear) {
      ctx.activeTopIgnoredIds.clear();
    }

    ctx.setActiveSingleChannelModeChannelId?.(null);
    ctx.setActiveCompactMode?.(rebuiltSettings.compactMode);
    ctx.setActiveTopCustomEmojiOnly?.(rebuiltSettings.topCustomEmojiOnly);

    for (const [kind, value] of Object.entries(rebuiltSettings.topAmounts || {})) {
      ctx.setActiveTopAmount?.(kind, value);
    }

    return rebuiltSettings;
  }
}

module.exports = {
  ResetHelper
};
