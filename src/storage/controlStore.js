const fs = require('fs/promises');
const path = require('path');

function defaultControlState() {
  return {
    version: 9,
    ignoredChannelIds: [],
    topIgnoredChannelIds: [],
    compactMode: false,
    topCustomEmojiOnly: false,
    topAmounts: {
      emoji: 10,
      channel: 5,
      reacts: 3,
      member: 5
    },
    singleChannelModeChannelId: null,
    statusUpdaterChannelId: null,
    statusUpdaterMessageId: null,
    statusMessage: {
      fullScanMessageId: null,
      singleChannelMessageId: null
    },
    allowedRoleId: null,
    updatedAt: null
  };
}

function defaultChannelUpdatesState() {
  return {
    version: 4,
    updates: [],
    lastLiveCapturedAt: null,
    updatedAt: null
  };
}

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
    const parsedSettings = primarySettings || {};
    const parsedUpdates = primaryUpdates || {};

    this.settings = this.#normalizeSettings(parsedSettings);
    this.channelUpdates = this.#normalizeChannelUpdates(parsedUpdates);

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

  #normalizeTopAmountValue(value, fallback) {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(1, Math.min(100, parsed));
  }

  #normalizeTopAmounts(input = {}) {
    const defaults = defaultControlState().topAmounts;
    return {
      emoji: this.#normalizeTopAmountValue(input?.emoji, defaults.emoji),
      channel: this.#normalizeTopAmountValue(input?.channel, defaults.channel),
      reacts: this.#normalizeTopAmountValue(input?.reacts, defaults.reacts),
      member: this.#normalizeTopAmountValue(input?.member, defaults.member)
    };
  }

  #normalizeChannelUpdateRecord(record) {
    if (!record) {
      return null;
    }

    const channelId = String(record.channelId || record.id || '').trim();
    if (!channelId) {
      return null;
    }

    const parentId = String(record.parentId || '').trim() || null;
    const legacyLastMessageId = String(record.lastMessageId || record.id || '').trim() || null;
    const lastMessageIds = [
      ...(Array.isArray(record.lastMessageIds)
        ? record.lastMessageIds.map((id) => String(id || '').trim()).filter(Boolean)
        : []),
      ...(Array.isArray(record.newestMessageIds)
        ? record.newestMessageIds.map((id) => String(id || '').trim()).filter(Boolean)
        : []),
      ...(legacyLastMessageId ? [legacyLastMessageId] : [])
    ];
    const totalNewMessages = Math.max(0, Number(record.totalNewMessages || record.messageCount || 1));

    return {
      channelId,
      parentId,
      totalNewMessages: Number.isFinite(totalNewMessages) ? totalNewMessages : 1,
      lastMessageIds: this.#sortMessageIdsDesc([...new Set(lastMessageIds)]).slice(0, 10)
    };
  }

  #snowflakeToBigInt(value) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }

  #sortMessageIdsDesc(ids = []) {
    return [...ids].sort((a, b) => {
      const aId = this.#snowflakeToBigInt(a);
      const bId = this.#snowflakeToBigInt(b);
      if (aId > bId) return -1;
      if (aId < bId) return 1;
      return String(a).localeCompare(String(b));
    });
  }

  #normalizeSettings(parsed = {}) {
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      version: Number(defaultControlState().version),
      ignoredChannelIds: Array.isArray(raw?.ignoredChannelIds)
        ? raw.ignoredChannelIds.map((id) => String(id)).filter(Boolean)
        : [],
      topIgnoredChannelIds: Array.isArray(raw?.topIgnoredChannelIds)
        ? raw.topIgnoredChannelIds.map((id) => String(id)).filter(Boolean)
        : [],
      compactMode: Boolean(raw?.compactMode),
      topCustomEmojiOnly: Boolean(raw?.topCustomEmojiOnly),
      topAmounts: this.#normalizeTopAmounts(raw?.topAmounts || {}),
      singleChannelModeChannelId: raw?.singleChannelModeChannelId
        ? String(raw.singleChannelModeChannelId).trim()
        : (raw?.onlyChannelId ? String(raw.onlyChannelId).trim() : null),
      statusUpdaterChannelId: raw?.statusUpdaterChannelId
        ? String(raw.statusUpdaterChannelId).trim()
        : (raw?.statusChannelId ? String(raw.statusChannelId).trim() : null),
      statusUpdaterMessageId: raw?.statusUpdaterMessageId
        ? String(raw.statusUpdaterMessageId).trim()
        : (raw?.statusMessage?.messageId ? String(raw.statusMessage.messageId).trim() : null),
      statusMessage: {
        fullScanMessageId: String(
          raw?.statusMessage?.fullScanMessageId ||
          raw?.statusUpdaterMessageId ||
          raw?.statusMessage?.messageId ||
          ''
        ).trim() || null,
        singleChannelMessageId: String(raw?.statusMessage?.singleChannelMessageId || '').trim() || null
      },
      allowedRoleId: raw?.allowedRoleId ? String(raw.allowedRoleId).trim() : null,
      updatedAt: raw?.updatedAt ? String(raw.updatedAt) : null
    };
  }

  #normalizeChannelUpdates(parsed = {}) {
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    const updates = Array.isArray(raw?.updates)
      ? raw.updates
      : (Array.isArray(raw?.liveBacklog) ? raw.liveBacklog : []);
    return {
      version: Number(defaultChannelUpdatesState().version),
      updates: this.#mergeChannelUpdateRecords(updates),
      lastLiveCapturedAt: raw?.lastLiveCapturedAt ? String(raw.lastLiveCapturedAt) : null,
      updatedAt: raw?.updatedAt ? String(raw.updatedAt) : null
    };
  }

  #buildLiveBacklogCounts() {
    const counts = {};
    for (const record of this.channelUpdates.updates) {
      const locationId = String(record?.channelId || '').trim();
      if (!locationId) {
        continue;
      }
      counts[locationId] = Number(counts[locationId] || 0) + Math.max(0, Number(record.totalNewMessages || 0));
    }
    return counts;
  }

  #mergeChannelUpdateRecords(records = []) {
    const merged = new Map();
    for (const record of records) {
      const normalized = this.#normalizeChannelUpdateRecord(record);
      if (!normalized) {
        continue;
      }

      const key = String(normalized.channelId || '').trim();
      if (!key) {
        continue;
      }

      const existing = merged.get(key) || {
        channelId: key,
        parentId: normalized.parentId || null,
        totalNewMessages: 0,
        lastMessageIds: []
      };

      existing.parentId = normalized.parentId || existing.parentId || null;
      existing.totalNewMessages += Math.max(0, Number(normalized.totalNewMessages || 0));
      const combinedLastMessageIds = this.#sortMessageIdsDesc([
        ...(Array.isArray(existing.lastMessageIds) ? existing.lastMessageIds : []),
        ...(Array.isArray(normalized.lastMessageIds) ? normalized.lastMessageIds : [])
      ]).slice(0, 10);
      existing.lastMessageIds = combinedLastMessageIds;
      merged.set(key, existing);
    }

    return [...merged.values()];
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
    return this.#normalizeTopAmounts(this.settings.topAmounts || {});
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
    const scopedId = singleChannelMode
      ? String(this.settings?.statusMessage?.singleChannelMessageId || '').trim()
      : String(this.settings?.statusMessage?.fullScanMessageId || this.settings.statusUpdaterMessageId || '').trim();
    const messageId = scopedId;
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
    const normalized = String(channelId || '').trim();
    if (!normalized) {
      if (!this.settings.singleChannelModeChannelId) {
        return { changed: false, channelId: null, reason: 'unchanged' };
      }
      this.settings.singleChannelModeChannelId = null;
      this.settings.updatedAt = new Date().toISOString();
      await this.saveSettings();
      return { changed: true, channelId: null };
    }

    if (this.settings.singleChannelModeChannelId === normalized) {
      return { changed: false, channelId: normalized, reason: 'unchanged' };
    }

    this.settings.singleChannelModeChannelId = normalized;
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, channelId: normalized };
  }

  getOnlyChannelId() {
    return this.getSingleChannelModeChannelId();
  }

  async setOnlyChannelId(channelId) {
    return this.setSingleChannelModeChannelId(channelId);
  }

  async setStatusChannelId(channelId) {
    const normalized = String(channelId || '').trim();
    if (!normalized) {
      this.settings.statusUpdaterChannelId = null;
      this.settings.updatedAt = new Date().toISOString();
      await this.saveSettings();
      return { changed: true, channelId: null };
    }

    if (this.settings.statusUpdaterChannelId === normalized) {
      return { changed: false, channelId: normalized, reason: 'unchanged' };
    }

    this.settings.statusUpdaterChannelId = normalized;
    this.settings.statusUpdaterMessageId = null;
    this.settings.statusMessage = {
      ...(this.settings.statusMessage || {}),
      fullScanMessageId: null,
      singleChannelMessageId: null
    };
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, channelId: normalized };
  }

  async setStatusMessage(statusMessage, options = {}) {
    const scope = options?.scope === 'single' ? 'single' : 'full';
    if (!statusMessage || typeof statusMessage !== 'object') {
      if (scope === 'single') {
        this.settings.statusMessage = {
          ...(this.settings.statusMessage || {}),
          singleChannelMessageId: null
        };
      } else {
        this.settings.statusUpdaterMessageId = null;
        this.settings.statusMessage = {
          ...(this.settings.statusMessage || {}),
          fullScanMessageId: null
        };
      }
      this.settings.updatedAt = new Date().toISOString();
      await this.saveSettings();
      return { changed: true, statusMessage: null };
    }

    const channelId = statusMessage.channelId ? String(statusMessage.channelId).trim() : '';
    const messageId = statusMessage.messageId ? String(statusMessage.messageId).trim() : '';
    if (!channelId || !messageId) {
      return { changed: false, reason: 'invalid-status-message' };
    }

    this.settings.statusUpdaterChannelId = channelId || this.settings.statusUpdaterChannelId || null;
    this.settings.statusMessage = {
      ...(this.settings.statusMessage || {}),
      fullScanMessageId: scope === 'full'
        ? messageId
        : String(this.settings?.statusMessage?.fullScanMessageId || '').trim() || null,
      singleChannelMessageId: scope === 'single'
        ? messageId
        : String(this.settings?.statusMessage?.singleChannelMessageId || '').trim() || null
    };
    if (scope === 'full') {
      this.settings.statusUpdaterMessageId = messageId;
    }
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return {
      changed: true,
      statusMessage: {
        guildId: statusMessage.guildId ? String(statusMessage.guildId) : null,
        channelId,
        messageId,
        messageUrl: statusMessage.messageUrl ? String(statusMessage.messageUrl) : null,
        updatedAt: this.settings.updatedAt
      }
    };
  }

  async setAllowedRoleId(roleId) {
    const normalized = String(roleId || '').trim();
    if (!normalized) {
      this.settings.allowedRoleId = null;
      this.settings.updatedAt = new Date().toISOString();
      await this.saveSettings();
      return { changed: true, roleId: null };
    }

    if (this.settings.allowedRoleId === normalized) {
      return { changed: false, roleId: normalized, reason: 'unchanged' };
    }

    this.settings.allowedRoleId = normalized;
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, roleId: normalized };
  }

  async setCompactMode(enabled) {
    const next = Boolean(enabled);
    if (Boolean(this.settings.compactMode) === next) {
      return { changed: false, compactMode: next, reason: 'unchanged' };
    }

    this.settings.compactMode = next;
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, compactMode: next };
  }

  async setTopAmount(kind, value) {
    const key = String(kind || '').trim().toLowerCase();
    if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
      return { changed: false, reason: 'invalid-kind' };
    }

    const nextValue = this.#normalizeTopAmountValue(value, NaN);
    if (!Number.isFinite(nextValue)) {
      return { changed: false, reason: 'invalid-value' };
    }

    const current = this.getTopAmounts();
    if (Number(current[key]) === Number(nextValue)) {
      return { changed: false, reason: 'unchanged', kind: key, value: Number(nextValue) };
    }

    this.settings.topAmounts = {
      ...current,
      [key]: Number(nextValue)
    };
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, kind: key, value: Number(nextValue) };
  }

  async setTopCustomEmojiOnly(enabled) {
    const next = Boolean(enabled);
    if (Boolean(this.settings.topCustomEmojiOnly) === next) {
      return { changed: false, topCustomEmojiOnly: next, reason: 'unchanged' };
    }

    this.settings.topCustomEmojiOnly = next;
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true, topCustomEmojiOnly: next };
  }

  getLiveBacklog() {
    return [...this.channelUpdates.updates];
  }

  getLiveBacklogCounts() {
    return this.#buildLiveBacklogCounts();
  }

  getLiveBacklogMessageCount() {
    return this.channelUpdates.updates.reduce((sum, record) => (
      sum + Math.max(0, Number(record?.totalNewMessages || 0))
    ), 0);
  }

  async appendLiveRecord(record) {
    const merged = this.#mergeChannelUpdateRecords([
      ...this.channelUpdates.updates,
      record
    ]);
    if (!merged.length) {
      return { changed: false, reason: 'invalid-record' };
    }

    this.channelUpdates.updates = merged;
    this.channelUpdates.lastLiveCapturedAt = new Date().toISOString();
    this.channelUpdates.updatedAt = new Date().toISOString();
    await this.saveChannelUpdates();
    return { changed: true };
  }

  async appendLiveRecords(records = []) {
    const merged = this.#mergeChannelUpdateRecords([
      ...this.channelUpdates.updates,
      ...(Array.isArray(records) ? records : [])
    ]);
    if (!merged.length) {
      return { changed: false, count: 0 };
    }

    this.channelUpdates.updates = merged;
    this.channelUpdates.lastLiveCapturedAt = new Date().toISOString();
    this.channelUpdates.updatedAt = new Date().toISOString();
    await this.saveChannelUpdates();
    return { changed: true, count: merged.length };
  }

  async drainLiveBacklog() {
    const records = [...this.channelUpdates.updates];
    this.channelUpdates.updates = [];
    this.channelUpdates.updatedAt = new Date().toISOString();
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

    this.channelUpdates.updatedAt = new Date().toISOString();
    await this.saveChannelUpdates();
    return { changed: true, removed };
  }

  async addIgnoredChannelId(channelId) {
    const normalized = String(channelId || '').trim();
    if (!normalized) {
      return { changed: false, reason: 'invalid-id' };
    }

    if (this.settings.ignoredChannelIds.includes(normalized)) {
      return { changed: false, reason: 'already-exists' };
    }

    this.settings.ignoredChannelIds.push(normalized);
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true };
  }

  async removeIgnoredChannelId(channelId) {
    const normalized = String(channelId || '').trim();
    const before = this.settings.ignoredChannelIds.length;
    this.settings.ignoredChannelIds = this.settings.ignoredChannelIds.filter((id) => id !== normalized);
    if (this.settings.ignoredChannelIds.length === before) {
      return { changed: false, reason: 'not-found' };
    }
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true };
  }

  async addTopIgnoredChannelId(channelId) {
    const normalized = String(channelId || '').trim();
    if (!normalized) {
      return { changed: false, reason: 'invalid-id' };
    }

    if (this.settings.topIgnoredChannelIds.includes(normalized)) {
      return { changed: false, reason: 'already-exists' };
    }

    this.settings.topIgnoredChannelIds.push(normalized);
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true };
  }

  async removeTopIgnoredChannelId(channelId) {
    const normalized = String(channelId || '').trim();
    const before = this.settings.topIgnoredChannelIds.length;
    this.settings.topIgnoredChannelIds = this.settings.topIgnoredChannelIds.filter((id) => id !== normalized);
    if (this.settings.topIgnoredChannelIds.length === before) {
      return { changed: false, reason: 'not-found' };
    }
    this.settings.updatedAt = new Date().toISOString();
    await this.saveSettings();
    return { changed: true };
  }

  async saveSettings() {
    const tempPath = `${this.settingsPath}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(this.settings, null, 2), 'utf8');
    await fs.rename(tempPath, this.settingsPath);
  }

  async saveChannelUpdates() {
    const filePath = this.channelUpdatesPath || this.settingsPath;
    const tempPath = `${filePath}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(this.channelUpdates, null, 2), 'utf8');
    await fs.rename(tempPath, filePath);
  }
}

module.exports = {
  ControlStore,
  defaultControlState,
  defaultChannelUpdatesState
};
