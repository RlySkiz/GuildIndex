const { appendRecordsToShards, resolveMessageShardRelativePath } = require('../Message/MessageShardStore');
const { DebugLogger } = require('../../../../util/DebugLogger');
const {
  ensurePersistentStoreDirectories,
  buildHydratedPersistentState,
  tryRestoreFromLatestSnapshot
} = require('./BootstrapService');
const {
  loadPrimaryState,
  loadCheckpointsState,
  loadEmojiSyncState,
  saveCheckpointsState,
  saveEmojiSyncState,
  savePrimaryState,
  maybeCreateSnapshot
} = require('./FileService');
const {
  createDefaultState,
  getRetryContribution,
  getThreadEstimateContribution,
  recomputeDerivedCountersFromCheckpoints
} = require('./StateService');
const {
  createDefaultCheckpoint,
  getEmojiSyncState,
  normalizeEmojiSyncState,
  getRuntimeSnapshot,
  normalizeRuntimeSnapshot
} = require('./RuntimeStateService');
const {
  buildUpsertCheckpointResult,
  buildRemoveCheckpointResult
} = require('../Checkpoint/MutationService');

const logger = new DebugLogger({ scope: 'scan/state' });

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
    await ensurePersistentStoreDirectories({
      statePath: this.statePath,
      checkpointsPath: this.checkpointsPath,
      emojiSyncPath: this.emojiSyncPath,
      messagesRootPath: this.messagesRootPath,
      enableSnapshots: this.enableSnapshots,
      snapshotDir: this.snapshotDir
    });

    try {
      const parsed = await loadPrimaryState(this.statePath);
      const parsedCheckpoints = await loadCheckpointsState(parsed, this.checkpointsPath, this.statePath);
      const parsedEmojiSync = await loadEmojiSyncState(parsed, this.emojiSyncPath, this.statePath);
      this.state = buildHydratedPersistentState(parsed, parsedCheckpoints, parsedEmojiSync);
    } catch {
      const restoredState = await tryRestoreFromLatestSnapshot({
        enableSnapshots: this.enableSnapshots,
        snapshotDir: this.snapshotDir
      });
      if (!restoredState) {
        this.state = createDefaultState();
        await this.saveState();
      } else {
        this.state = restoredState;
        await this.saveState();
      }
    }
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

  recomputeDerivedCountersFromCheckpoints() {
    this.state.counters = recomputeDerivedCountersFromCheckpoints(this.state);
  }

  upsertCheckpoint(id, patch = {}) {
    const current = this.state.checkpoints[id] || null;
    const result = buildUpsertCheckpointResult({
      id,
      patch,
      current,
      counters: this.state.counters,
      getRetryContribution,
      getThreadEstimateContribution,
      resolveMessageShardRelativePath,
      createDefaultCheckpoint
    });

    this.state.checkpoints[id] = result.checkpoint;
    this.state.counters = result.counters;

    this.touchRunUpdatedAt();
    return result.checkpoint;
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

    delete this.state.checkpoints[normalized];
    this.state.counters = buildRemoveCheckpointResult({
      current,
      counters: this.state.counters,
      getRetryContribution,
      getThreadEstimateContribution
    }).counters;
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
    return getEmojiSyncState(this.state);
  }

  setEmojiSyncState(next = {}) {
    this.state.emojiSync = normalizeEmojiSyncState(next, this.getEmojiSyncState());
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

  getRuntimeSnapshot() {
    return getRuntimeSnapshot(this.state);
  }

  setRuntimeSnapshot(next = {}) {
    this.state.runtime = normalizeRuntimeSnapshot(next, this.getRuntimeSnapshot());
    this.touchRunUpdatedAt();
    return this.state.runtime;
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
    await savePrimaryState(this.statePath, baseState);
    try {
      await saveCheckpointsState(this.checkpointsPath, this.state.checkpoints || {});
    } catch (error) {
      logger.warn(`Failed to persist checkpoints sidecar: ${error.message}`);
    }
    try {
      await saveEmojiSyncState(this.emojiSyncPath, this.getEmojiSyncState());
    } catch (error) {
      logger.warn(`Failed to persist emoji-sync sidecar: ${error.message}`);
    }
    this.lastSnapshotAt = await maybeCreateSnapshot({
      enableSnapshots: this.enableSnapshots,
      snapshotDir: this.snapshotDir,
      state: this.state,
      lastSnapshotAt: this.lastSnapshotAt,
      snapshotIntervalMs: this.snapshotIntervalMs,
      maxSnapshots: this.maxSnapshots
    });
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
    this.lastSnapshotAt = await maybeCreateSnapshot({
      enableSnapshots: this.enableSnapshots,
      snapshotDir: this.snapshotDir,
      state: this.state,
      lastSnapshotAt: this.lastSnapshotAt,
      snapshotIntervalMs: this.snapshotIntervalMs,
      maxSnapshots: this.maxSnapshots,
      force: true
    });
    if (!skipStateSave) {
      await this.saveStateQueued();
    } else {
      try {
        await saveCheckpointsState(this.checkpointsPath, this.state.checkpoints || {});
      } catch (error) {
        logger.warn(`Failed to persist checkpoints during close: ${error.message}`);
      }
      try {
        await saveEmojiSyncState(this.emojiSyncPath, this.getEmojiSyncState());
      } catch (error) {
        logger.warn(`Failed to persist emoji-sync during close: ${error.message}`);
      }
    }
  }
}

module.exports = {
  PersistentScanStore,
  createDefaultState
};
