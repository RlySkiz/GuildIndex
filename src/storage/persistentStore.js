const fs = require('fs/promises');
const path = require('path');
const { appendRecordsToShards, resolveMessageShardRelativePath } = require('./messageShardStore');

function createDefaultState() {
  return {
    version: 4,
    appVersion: null,
    lastRunStartedAt: null,
    lastRunUpdatedAt: null,
    lastRunFinishedAt: null,
    interrupted: false,
    counters: {
      totalStoredMessages: 0,
      retryPendingChannels: 0,
      retryPendingThreads: 0,
      threadEstimatedTotal: 0,
      threadEstimatedRemaining: 0,
      threadCountWithEstimate: 0
    },
    checkpoints: {},
    statusMessage: null,
    emojiSync: {
      queuedDeleteOrder: [],
      deferredCreates: [],
      sourceToAppEmojiPairs: [],
      emojiAssetSizePairs: [],
      updatedAt: null
    }
  };
}

class PersistentScanStore {
  constructor(options = {}) {
    this.statePath = options.statePath;
    this.checkpointsPath = options.checkpointsPath || null;
    this.emojiSyncPath = options.emojiSyncPath || null;
    this.messagesRootPath = options.messagesRootPath || options.messagesPath;
    this.flushEvery = Math.max(1, Number(options.flushEvery || 200));
    this.appVersion = options.appVersion || null;
    this.snapshotIntervalMs = Math.max(60_000, Number(options.snapshotIntervalMs || (30 * 60 * 1000)));
    this.maxSnapshots = Math.max(1, Number(options.maxSnapshots || 48));
    this.enableSnapshots = options.enableSnapshots !== false;
    this.snapshotDir = String(options.snapshotDir || '').trim() || `${this.statePath}.snapshots`;
    this.lastSnapshotAt = 0;
    this.state = createDefaultState();
    this.messageBuffer = [];
    this.pendingFlush = null;
    this.pendingStateSave = null;
  }

  static async create(options = {}) {
    const store = new PersistentScanStore(options);
    await store.init();
    return store;
  }

  async init() {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    if (this.checkpointsPath) {
      await fs.mkdir(path.dirname(this.checkpointsPath), { recursive: true });
    }
    if (this.emojiSyncPath) {
      await fs.mkdir(path.dirname(this.emojiSyncPath), { recursive: true });
    }
    if (this.messagesRootPath) {
      await fs.mkdir(this.messagesRootPath, { recursive: true });
    }
    if (this.enableSnapshots) {
      await fs.mkdir(this.snapshotDir, { recursive: true });
    }

    try {
      const parsed = await this.loadPrimaryState();
      const parsedCheckpoints = await this.loadCheckpointsState(parsed);
      const parsedEmojiSync = await this.loadEmojiSyncState(parsed);
      this.state = {
        ...createDefaultState(),
        ...parsed,
        checkpoints: parsedCheckpoints,
        emojiSync: {
          ...createDefaultState().emojiSync,
          ...parsedEmojiSync
        }
      };
      this.recomputeDerivedCountersFromCheckpoints();
    } catch {
      const restored = this.enableSnapshots
        ? await this.tryRestoreFromLatestSnapshot()
        : false;
      if (!restored) {
        this.state = createDefaultState();
        await this.saveState();
      }
    }
  }

  async tryRestoreFromLatestSnapshot() {
    try {
      const entries = await fs.readdir(this.snapshotDir);
      const snapshotFiles = entries
        .filter((name) => name.endsWith('.json'))
        .sort((a, b) => b.localeCompare(a));

      for (const fileName of snapshotFiles) {
        try {
          const raw = await fs.readFile(path.join(this.snapshotDir, fileName), 'utf8');
          const parsed = JSON.parse(raw);
          const restoredCheckpoints =
            parsed?.checkpoints && typeof parsed.checkpoints === 'object'
              ? parsed.checkpoints
              : {};
          this.state = {
            ...createDefaultState(),
            ...parsed,
            checkpoints: restoredCheckpoints,
            emojiSync: {
              ...createDefaultState().emojiSync,
              ...(parsed?.emojiSync || {})
            }
          };
          this.recomputeDerivedCountersFromCheckpoints();
          await this.saveState();
          return true;
        } catch {
        }
      }
    } catch {
    }

    return false;
  }

  getState() {
    return this.state;
  }

  touchRunUpdatedAt() {
    this.state.lastRunUpdatedAt = new Date().toISOString();
  }

  markRunStarted() {
    const now = new Date().toISOString();
    this.state.lastRunStartedAt = now;
    this.state.lastRunUpdatedAt = now;
    this.state.appVersion = this.appVersion;
    this.state.interrupted = true;
  }

  markRunFinished() {
    const now = new Date().toISOString();
    this.state.lastRunFinishedAt = now;
    this.state.lastRunUpdatedAt = now;
    this.state.interrupted = false;
  }

  markInterrupted() {
    this.state.interrupted = true;
    this.touchRunUpdatedAt();
  }

  getCheckpoint(id) {
    return this.state.checkpoints[id] || null;
  }

  getCheckpoints() {
    return { ...(this.state.checkpoints || {}) };
  }

  getCheckpointCount() {
    return Object.keys(this.state.checkpoints || {}).length;
  }

  getTotalStoredMessages() {
    return Math.max(0, Number(this.state?.counters?.totalStoredMessages || 0));
  }

  getRetryPendingCounts() {
    return {
      channels: Math.max(0, Number(this.state?.counters?.retryPendingChannels || 0)),
      threads: Math.max(0, Number(this.state?.counters?.retryPendingThreads || 0))
    };
  }

  getThreadEstimateCounters() {
    return {
      estimatedTotal: Math.max(0, Number(this.state?.counters?.threadEstimatedTotal || 0)),
      estimatedRemaining: Math.max(0, Number(this.state?.counters?.threadEstimatedRemaining || 0)),
      threadCountWithEstimate: Math.max(0, Number(this.state?.counters?.threadCountWithEstimate || 0))
    };
  }

  getRetryContribution(checkpoint = {}) {
    if (!checkpoint?.needsRetry) {
      return { channels: 0, threads: 0 };
    }

    const type = String(checkpoint?.type || '').trim().toLowerCase();
    if (type === 'thread') {
      return { channels: 0, threads: 1 };
    }

    if (type === 'channel') {
      return { channels: 1, threads: 0 };
    }

    return { channels: 0, threads: 0 };
  }

  getThreadEstimateContribution(checkpoint = {}) {
    const type = String(checkpoint?.type || '').trim().toLowerCase();
    if (type !== 'thread') {
      return {
        estimatedTotal: 0,
        estimatedRemaining: 0,
        threadCountWithEstimate: 0
      };
    }

    const expectedTotal = Math.max(0, Number(checkpoint?.expectedTotalMessages || 0));
    if (expectedTotal <= 0) {
      return {
        estimatedTotal: 0,
        estimatedRemaining: 0,
        threadCountWithEstimate: 0
      };
    }

    const scanned = Math.max(0, Number(checkpoint?.messageCount || 0));
    return {
      estimatedTotal: expectedTotal,
      estimatedRemaining: Math.max(0, expectedTotal - scanned),
      threadCountWithEstimate: 1
    };
  }

  recomputeDerivedCountersFromCheckpoints() {
    let retryPendingChannels = 0;
    let retryPendingThreads = 0;
    let threadEstimatedTotal = 0;
    let threadEstimatedRemaining = 0;
    let threadCountWithEstimate = 0;

    for (const checkpoint of Object.values(this.state?.checkpoints || {})) {
      const retry = this.getRetryContribution(checkpoint);
      retryPendingChannels += Number(retry.channels || 0);
      retryPendingThreads += Number(retry.threads || 0);

      const threadEstimate = this.getThreadEstimateContribution(checkpoint);
      threadEstimatedTotal += Number(threadEstimate.estimatedTotal || 0);
      threadEstimatedRemaining += Number(threadEstimate.estimatedRemaining || 0);
      threadCountWithEstimate += Number(threadEstimate.threadCountWithEstimate || 0);
    }

    this.state.counters = {
      ...(this.state.counters || {}),
      totalStoredMessages: Math.max(0, Number(this.state?.counters?.totalStoredMessages || 0)),
      retryPendingChannels: Math.max(0, retryPendingChannels),
      retryPendingThreads: Math.max(0, retryPendingThreads),
      threadEstimatedTotal: Math.max(0, threadEstimatedTotal),
      threadEstimatedRemaining: Math.max(0, threadEstimatedRemaining),
      threadCountWithEstimate: Math.max(0, threadCountWithEstimate)
    };
  }

  upsertCheckpoint(id, patch = {}) {
    const current = this.state.checkpoints[id] || {
      id,
      completed: false,
      resumeBeforeId: null,
      messageCount: 0,
      estimatedBytes: 0,
      newestSeenId: null,
      catchupMessageCount: 0,
      catchupEstimatedBytes: 0,
      needsRetry: false,
      retryCount: 0,
      lastError: null,
      updatedAt: null
    };

    const next = {
      ...current,
      ...patch,
      id,
      messageShardPath: (() => {
        const type = String(patch?.type || current?.type || '').trim();
        if (type !== 'channel' && type !== 'thread') {
          return current?.messageShardPath || null;
        }

        const relativePath = resolveMessageShardRelativePath({
          channelId: String(id || ''),
          parentId: patch?.parentId != null
            ? patch.parentId
            : (current?.parentId || null)
        });
        return String(relativePath || '').trim() || current?.messageShardPath || null;
      })(),
      updatedAt: new Date().toISOString()
    };

    const prevRetry = this.getRetryContribution(current);
    const nextRetry = this.getRetryContribution(next);
    const prevThreadEstimate = this.getThreadEstimateContribution(current);
    const nextThreadEstimate = this.getThreadEstimateContribution(next);

    this.state.checkpoints[id] = next;

    this.state.counters = {
      ...(this.state.counters || {}),
      totalStoredMessages: Math.max(0, Number(this.state?.counters?.totalStoredMessages || 0)),
      retryPendingChannels: Math.max(
        0,
        Number(this.state?.counters?.retryPendingChannels || 0) +
          Number(nextRetry.channels || 0) -
          Number(prevRetry.channels || 0)
      ),
      retryPendingThreads: Math.max(
        0,
        Number(this.state?.counters?.retryPendingThreads || 0) +
          Number(nextRetry.threads || 0) -
          Number(prevRetry.threads || 0)
      ),
      threadEstimatedTotal: Math.max(
        0,
        Number(this.state?.counters?.threadEstimatedTotal || 0) +
          Number(nextThreadEstimate.estimatedTotal || 0) -
          Number(prevThreadEstimate.estimatedTotal || 0)
      ),
      threadEstimatedRemaining: Math.max(
        0,
        Number(this.state?.counters?.threadEstimatedRemaining || 0) +
          Number(nextThreadEstimate.estimatedRemaining || 0) -
          Number(prevThreadEstimate.estimatedRemaining || 0)
      ),
      threadCountWithEstimate: Math.max(
        0,
        Number(this.state?.counters?.threadCountWithEstimate || 0) +
          Number(nextThreadEstimate.threadCountWithEstimate || 0) -
          Number(prevThreadEstimate.threadCountWithEstimate || 0)
      )
    };

    this.touchRunUpdatedAt();
    return next;
  }

  removeCheckpoint(id) {
    const normalized = String(id || '').trim();
    if (!normalized) {
      return { removed: false, checkpoint: null };
    }

    const current = this.state?.checkpoints?.[normalized] || null;
    if (!current) {
      return { removed: false, checkpoint: null };
    }

    const retry = this.getRetryContribution(current);
    const threadEstimate = this.getThreadEstimateContribution(current);
    const removedMessages = Math.max(0, Number(current?.messageCount || 0));

    delete this.state.checkpoints[normalized];
    this.state.counters = {
      ...(this.state.counters || {}),
      totalStoredMessages: Math.max(
        0,
        Number(this.state?.counters?.totalStoredMessages || 0) - removedMessages
      ),
      retryPendingChannels: Math.max(
        0,
        Number(this.state?.counters?.retryPendingChannels || 0) - Number(retry.channels || 0)
      ),
      retryPendingThreads: Math.max(
        0,
        Number(this.state?.counters?.retryPendingThreads || 0) - Number(retry.threads || 0)
      ),
      threadEstimatedTotal: Math.max(
        0,
        Number(this.state?.counters?.threadEstimatedTotal || 0) - Number(threadEstimate.estimatedTotal || 0)
      ),
      threadEstimatedRemaining: Math.max(
        0,
        Number(this.state?.counters?.threadEstimatedRemaining || 0) - Number(threadEstimate.estimatedRemaining || 0)
      ),
      threadCountWithEstimate: Math.max(
        0,
        Number(this.state?.counters?.threadCountWithEstimate || 0) - Number(threadEstimate.threadCountWithEstimate || 0)
      )
    };
    this.touchRunUpdatedAt();
    return { removed: true, checkpoint: current };
  }

  removeCheckpointsByParentId(parentId) {
    const normalizedParentId = String(parentId || '').trim();
    if (!normalizedParentId) {
      return { removed: 0, ids: [] };
    }

    const removedIds = [];
    for (const [id, checkpoint] of Object.entries(this.state?.checkpoints || {})) {
      if (String(checkpoint?.parentId || '').trim() !== normalizedParentId) {
        continue;
      }
      const result = this.removeCheckpoint(id);
      if (result.removed) {
        removedIds.push(String(id));
      }
    }

    return {
      removed: removedIds.length,
      ids: removedIds
    };
  }

  getStatusMessage() {
    return this.state.statusMessage || null;
  }

  setStatusMessage(statusMessage) {
    this.state.statusMessage = statusMessage
      ? {
          ...statusMessage,
          updatedAt: new Date().toISOString()
        }
      : null;
    this.touchRunUpdatedAt();
    return this.state.statusMessage;
  }

  getEmojiSyncState() {
    const value = this.state?.emojiSync;
    if (!value || typeof value !== 'object') {
      return {
        ...createDefaultState().emojiSync
      };
    }

    return {
      ...createDefaultState().emojiSync,
      ...value,
      queuedDeleteOrder: Array.isArray(value.queuedDeleteOrder)
        ? value.queuedDeleteOrder
        : [],
      deferredCreates: Array.isArray(value.deferredCreates)
        ? value.deferredCreates
        : [],
      sourceToAppEmojiPairs: Array.isArray(value.sourceToAppEmojiPairs)
        ? value.sourceToAppEmojiPairs
        : [],
      emojiAssetSizePairs: Array.isArray(value.emojiAssetSizePairs)
        ? value.emojiAssetSizePairs
            .map((item) => (
              Array.isArray(item) && item.length >= 2
                ? [String(item[0] || '').trim(), Math.max(0, Number(item[1] || 0))]
                : null
            ))
            .filter((item) => item && item[0] && Number.isFinite(item[1]))
        : []
    };
  }

  setEmojiSyncState(next = {}) {
    const previous = this.getEmojiSyncState();
    const normalized = {
      queuedDeleteOrder: Array.isArray(next?.queuedDeleteOrder)
        ? next.queuedDeleteOrder
            .map((value) => String(value || '').trim())
            .filter(Boolean)
        : [],
      deferredCreates: Array.isArray(next?.deferredCreates)
        ? next.deferredCreates
            .map((item) => (item && typeof item === 'object' ? item : null))
            .filter(Boolean)
        : [],
      sourceToAppEmojiPairs: Array.isArray(next?.sourceToAppEmojiPairs)
        ? next.sourceToAppEmojiPairs
            .map((item) => (Array.isArray(item) && item.length >= 2 ? [String(item[0] || ''), String(item[1] || '')] : null))
            .filter((item) => item && item[0] && item[1])
        : [],
      emojiAssetSizePairs: Array.isArray(next?.emojiAssetSizePairs)
        ? next.emojiAssetSizePairs
            .map((item) => (
              Array.isArray(item) && item.length >= 2
                ? [String(item[0] || '').trim(), Math.max(0, Number(item[1] || 0))]
                : null
            ))
            .filter((item) => item && item[0] && Number.isFinite(item[1]))
        : (Array.isArray(previous?.emojiAssetSizePairs) ? previous.emojiAssetSizePairs : []),
      updatedAt: new Date().toISOString()
    };

    this.state.emojiSync = normalized;
    this.touchRunUpdatedAt();
    return this.state.emojiSync;
  }

  clearEmojiSyncState() {
    this.state.emojiSync = {
      ...createDefaultState().emojiSync,
      updatedAt: new Date().toISOString()
    };
    this.touchRunUpdatedAt();
    return this.state.emojiSync;
  }

  queueMessage(record) {
    if (!record || typeof record !== 'object') {
      return;
    }

    this.messageBuffer.push(record);
    if (this.messageBuffer.length >= this.flushEvery && !this.pendingFlush) {
      this.pendingFlush = this.flushMessages().finally(() => {
        this.pendingFlush = null;
      });
    }
  }

  async flushMessages() {
    if (this.pendingFlush) {
      return this.pendingFlush;
    }

    if (!this.messageBuffer.length) {
      return;
    }

    const chunk = this.messageBuffer;
    this.messageBuffer = [];

    let addedMessages = 0;
    for (const record of chunk) {
      if (!record || typeof record !== 'object') {
        continue;
      }
      if (record.recordType) {
        continue;
      }
      if (!record.id || !record.channelId) {
        continue;
      }
      addedMessages += 1;
    }

    if (addedMessages > 0) {
      const currentTotal = Math.max(0, Number(this.state?.counters?.totalStoredMessages || 0));
      this.state.counters = {
        ...(this.state.counters || {}),
        totalStoredMessages: currentTotal + addedMessages
      };
      this.touchRunUpdatedAt();
    }

    if (!this.messagesRootPath) {
      return;
    }

    await appendRecordsToShards(this.messagesRootPath, chunk);
  }

  async saveState() {
    const baseState = { ...this.state };
    delete baseState.checkpoints;
    delete baseState.statusMessage;
    delete baseState.emojiSync;
    const payload = JSON.stringify(baseState, null, 2);
    const tempPath = `${this.statePath}.tmp`;
    await fs.writeFile(tempPath, payload, 'utf8');
    await fs.rename(tempPath, this.statePath);
    try {
      await this.saveCheckpointsState();
    } catch (error) {
      console.warn(`[scan][state] Failed to persist checkpoints sidecar: ${error.message}`);
    }
    try {
      await this.saveEmojiSyncState();
    } catch (error) {
      console.warn(`[scan][state] Failed to persist emoji-sync sidecar: ${error.message}`);
    }
    await this.maybeCreateSnapshot();
  }

  async maybeCreateSnapshot(force = false) {
    if (!this.enableSnapshots) {
      return;
    }

    const now = Date.now();
    if (!force && now - this.lastSnapshotAt < this.snapshotIntervalMs) {
      return;
    }

    this.lastSnapshotAt = now;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(this.snapshotDir, `scan-state-${stamp}.json`);
    await fs.writeFile(filePath, JSON.stringify(this.state, null, 2), 'utf8');

    try {
      const entries = (await fs.readdir(this.snapshotDir))
        .filter((name) => name.endsWith('.json'))
        .sort((a, b) => b.localeCompare(a));
      const stale = entries.slice(this.maxSnapshots);
      for (const name of stale) {
        await fs.unlink(path.join(this.snapshotDir, name));
      }
    } catch {
    }
  }

  async saveStateQueued() {
    if (!this.pendingStateSave) {
      this.pendingStateSave = this.saveState().finally(() => {
        this.pendingStateSave = null;
      });
      return this.pendingStateSave;
    }

    return this.pendingStateSave;
  }

  async close(options = {}) {
    const skipStateSave = Boolean(options.skipStateSave);
    await this.flushMessages();
    await this.maybeCreateSnapshot(true);
    if (!skipStateSave) {
      await this.saveStateQueued();
    } else {
      try {
        await this.saveCheckpointsState();
      } catch (error) {
        console.warn(`[scan][state] Failed to persist checkpoints during close: ${error.message}`);
      }
      try {
        await this.saveEmojiSyncState();
      } catch (error) {
        console.warn(`[scan][state] Failed to persist emoji-sync during close: ${error.message}`);
      }
    }
  }

  async loadPrimaryState() {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
    }
    throw new Error('state-not-found');
  }

  async loadCheckpointsState(primaryParsed = {}) {
    const primary = primaryParsed && typeof primaryParsed === 'object'
      ? primaryParsed
      : {};

    const candidates = [
      this.checkpointsPath,
      this.statePath
    ].filter(Boolean);

    for (const filePath of candidates) {
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.checkpoints && typeof parsed.checkpoints === 'object') {
          return parsed.checkpoints;
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && filePath === this.checkpointsPath) {
          return parsed;
        }
      } catch {
      }
    }

    return primary?.checkpoints && typeof primary.checkpoints === 'object'
      ? primary.checkpoints
      : {};
  }

  async loadEmojiSyncState(primaryParsed = {}) {
    const primary = primaryParsed && typeof primaryParsed === 'object'
      ? primaryParsed
      : {};
    const normalizedEmojiPath = String(this.emojiSyncPath || '').trim();
    const legacyEmojiPath = normalizedEmojiPath
      ? normalizedEmojiPath.replace(/emoji\.json$/i, 'emoji_sync.json')
      : null;
    const candidates = [
      normalizedEmojiPath,
      legacyEmojiPath,
      this.statePath
    ].filter(Boolean);

    for (const filePath of candidates) {
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)) {
          return parsed;
        }
        if (parsed && typeof parsed === 'object' && parsed.emojiSync && typeof parsed.emojiSync === 'object') {
          return parsed.emojiSync;
        }
      } catch {
      }
    }

    return primary?.emojiSync || {};
  }

  async saveEmojiSyncState() {
    if (!this.emojiSyncPath) {
      return;
    }

    await fs.mkdir(path.dirname(this.emojiSyncPath), { recursive: true });
    const payload = JSON.stringify(this.getEmojiSyncState(), null, 2);
    const tempPath = `${this.emojiSyncPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await fs.writeFile(tempPath, payload, 'utf8');
    try {
      await fs.rename(tempPath, this.emojiSyncPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
      await fs.mkdir(path.dirname(this.emojiSyncPath), { recursive: true });
      await fs.rename(tempPath, this.emojiSyncPath);
    }
  }

  async saveCheckpointsState() {
    if (!this.checkpointsPath) {
      return;
    }

    await fs.mkdir(path.dirname(this.checkpointsPath), { recursive: true });
    const payload = JSON.stringify(this.state.checkpoints || {}, null, 2);
    const tempPath = `${this.checkpointsPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await fs.writeFile(tempPath, payload, 'utf8');
    await fs.rename(tempPath, this.checkpointsPath);
  }
}

module.exports = {
  PersistentScanStore,
  createDefaultState
};
