const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../../util/Helper');
const {
  defaultControlState,
  defaultChannelUpdatesState,
  normalizeTopAmounts,
  normalizeSettings,
  normalizeChannelUpdates,
  mergeChannelUpdateRecords,
  buildLiveBacklogCounts
} = require('./StateService');
const {
  touchUpdatedAt,
  setSingleChannelModeChannelId,
  setStatusChannelId,
  setStatusMessage,
  setNullableIdField,
  setBooleanField,
  setTopAmount,
  appendIgnoredId,
  removeIgnoredId
} = require('./MutationService');

class ControlStore {
  constructor(options = {}) {
    const normalized = typeof options === 'string'
      ? { settingsPath: options }
      : (options || {});
    this.settingsPath = String(
      normalized.settingsPath || normalized.filePath || normalized.controlStatePath || ''
    ).trim();
    this.channelUpdatesPath = String(normalized.channelUpdatesPath || '').trim();
    this.settings = defaultControlState();
    this.channelUpdates = defaultChannelUpdatesState();
  }

  static async create(options = {}) {
    const store = new ControlStore(options);
    await store.init();
    return store;
  }

  async init() {
    if (!this.settingsPath) {
      throw new Error('ControlStore requires settingsPath.');
    }

    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    if (this.channelUpdatesPath) {
      await fs.mkdir(path.dirname(this.channelUpdatesPath), { recursive: true });
    }

    const primarySettings = await this.#readJson(this.settingsPath);
    const primaryUpdates = this.channelUpdatesPath
      ? await this.#readJson(this.channelUpdatesPath)
      : null;

    this.settings = normalizeSettings(primarySettings || {});
    this.channelUpdates = normalizeChannelUpdates(primaryUpdates || {});

    await this.saveSettings();
    await this.saveChannelUpdates();
  }

  async #readJson(filePath) {
    const target = String(filePath || '').trim();
    if (!target) {
      return null;
    }

    try {
      const raw = await fs.readFile(target, 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  getState() {
    return {
      ...this.settings,
      ...this.channelUpdates
    };
  }

  getIgnoredChannelIds() {
    return [...this.settings.ignoredChannelIds];
  }

  getTopIgnoredChannelIds() {
    return [...this.settings.topIgnoredChannelIds];
  }

  getCompactMode() {
    return Boolean(this.settings.compactMode);
  }

  getTopAmounts() {
    return normalizeTopAmounts(this.settings.topAmounts || {});
  }

  getTopCustomEmojiOnly() {
    return Boolean(this.settings.topCustomEmojiOnly);
  }

  getStatusChannelId() {
    return this.settings.statusUpdaterChannelId ? String(this.settings.statusUpdaterChannelId) : null;
  }

  getStatusMessage() {
    return this.getScopedStatusMessage(false);
  }

  getScopedStatusMessage(singleChannelMode = false) {
    const channelId = String(this.settings.statusUpdaterChannelId || '').trim();
    const messageId = singleChannelMode
      ? String(this.settings?.statusMessage?.singleChannelMessageId || '').trim()
      : String(this.settings?.statusMessage?.fullScanMessageId || this.settings.statusUpdaterMessageId || '').trim();

    if (!channelId || !messageId) {
      return null;
    }

    return {
      guildId: null,
      channelId,
      messageId,
      messageUrl: null,
      updatedAt: this.settings.updatedAt ? String(this.settings.updatedAt) : null
    };
  }

  getAllowedRoleId() {
    return this.settings.allowedRoleId ? String(this.settings.allowedRoleId) : null;
  }

  getSingleChannelModeChannelId() {
    return this.settings.singleChannelModeChannelId ? String(this.settings.singleChannelModeChannelId) : null;
  }

  async setSingleChannelModeChannelId(channelId) {
    const result = setSingleChannelModeChannelId(this.settings, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  getOnlyChannelId() {
    return this.getSingleChannelModeChannelId();
  }

  async setOnlyChannelId(channelId) {
    return this.setSingleChannelModeChannelId(channelId);
  }

  async setStatusChannelId(channelId) {
    const result = setStatusChannelId(this.settings, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  async setStatusMessage(statusMessage, options = {}) {
    const result = setStatusMessage(this.settings, statusMessage, options);
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  async setAllowedRoleId(roleId) {
    const result = setNullableIdField(this.settings, 'allowedRoleId', roleId, 'roleId');
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  async setCompactMode(enabled) {
    const result = setBooleanField(this.settings, 'compactMode', enabled, 'compactMode');
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  async setTopAmount(kind, value) {
    const key = String(kind || '').trim().toLowerCase();
    if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
      return { changed: false, reason: 'invalid-kind' };
    }

    const result = setTopAmount(this.settings, this.getTopAmounts(), key, value);
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  async setTopCustomEmojiOnly(enabled) {
    const result = setBooleanField(this.settings, 'topCustomEmojiOnly', enabled, 'topCustomEmojiOnly');
    if (!result.changed) {
      return result;
    }
    this.settings = result.settings;
    await this.saveSettings();
    return result;
  }

  getLiveBacklog() {
    return [...this.channelUpdates.updates];
  }

  getLiveBacklogCounts() {
    return buildLiveBacklogCounts(this.channelUpdates);
  }

  getLiveBacklogMessageCount() {
    return this.channelUpdates.updates.reduce((sum, record) => (
      sum + Math.max(0, Number(record?.totalNewMessages || 0))
    ), 0);
  }

  async appendLiveRecord(record) {
    const merged = mergeChannelUpdateRecords([
      ...this.channelUpdates.updates,
      record
    ]);
    if (!merged.length) {
      return { changed: false, reason: 'invalid-record' };
    }

    this.channelUpdates.updates = merged;
    this.channelUpdates = touchUpdatedAt({
      ...this.channelUpdates,
      updates: merged,
      lastLiveCapturedAt: new Date().toISOString()
    });
    await this.saveChannelUpdates();
    return { changed: true };
  }

  async appendLiveRecords(records = []) {
    const merged = mergeChannelUpdateRecords([
      ...this.channelUpdates.updates,
      ...(Array.isArray(records) ? records : [])
    ]);
    if (!merged.length) {
      return { changed: false, count: 0 };
    }

    this.channelUpdates = touchUpdatedAt({
      ...this.channelUpdates,
      updates: merged,
      lastLiveCapturedAt: new Date().toISOString()
    });
    await this.saveChannelUpdates();
    return { changed: true, count: merged.length };
  }

  async drainLiveBacklog() {
    const records = [...this.channelUpdates.updates];
    this.channelUpdates = touchUpdatedAt({
      ...this.channelUpdates,
      updates: []
    });
    await this.saveChannelUpdates();
    return records;
  }

  async removeLiveRecordByMessageId(messageId) {
    return { changed: false, removed: 0 };
  }

  async removeLiveRecordsByLocation(locationId) {
    const normalized = String(locationId || '').trim();
    if (!normalized) {
      return { changed: false, removed: 0 };
    }

    let removed = 0;
    const kept = [];
    for (const record of this.channelUpdates.updates) {
      const channelId = String(record?.channelId || '');
      const parentId = String(record?.parentId || '');
      if (channelId === normalized || parentId === normalized) {
        removed += 1;
        continue;
      }
      kept.push(record);
    }

    this.channelUpdates.updates = kept;
    if (!removed) {
      return { changed: false, removed: 0 };
    }

    this.channelUpdates = touchUpdatedAt({
      ...this.channelUpdates,
      updates: kept
    });
    await this.saveChannelUpdates();
    return { changed: true, removed };
  }

  async addIgnoredChannelId(channelId) {
    const result = appendIgnoredId(this.settings.ignoredChannelIds, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = touchUpdatedAt({
      ...this.settings,
      ignoredChannelIds: result.list
    });
    await this.saveSettings();
    return result;
  }

  async removeIgnoredChannelId(channelId) {
    const result = removeIgnoredId(this.settings.ignoredChannelIds, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = touchUpdatedAt({
      ...this.settings,
      ignoredChannelIds: result.list
    });
    await this.saveSettings();
    return result;
  }

  async addTopIgnoredChannelId(channelId) {
    const result = appendIgnoredId(this.settings.topIgnoredChannelIds, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = touchUpdatedAt({
      ...this.settings,
      topIgnoredChannelIds: result.list
    });
    await this.saveSettings();
    return result;
  }

  async removeTopIgnoredChannelId(channelId) {
    const result = removeIgnoredId(this.settings.topIgnoredChannelIds, channelId);
    if (!result.changed) {
      return result;
    }
    this.settings = touchUpdatedAt({
      ...this.settings,
      topIgnoredChannelIds: result.list
    });
    await this.saveSettings();
    return result;
  }

  async saveSettings() {
    await Helper.writeJsonAtomic(this.settingsPath, this.settings);
  }

  async saveChannelUpdates() {
    const filePath = this.channelUpdatesPath || this.settingsPath;
    await Helper.writeJsonAtomic(filePath, this.channelUpdates);
  }
}

module.exports = {
  ControlStore,
  defaultControlState,
  defaultChannelUpdatesState
};
