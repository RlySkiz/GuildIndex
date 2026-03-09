async function runIdleEmojiSyncMaintenance(config = {}, deps = {}) {
  const {
    PersistentScanStore,
    RequestPacer,
    DebugLogger,
    createApplicationEmojiSyncer,
    readTopEmojiSeedFromOutput
  } = deps;

  if (config.syncTop20ApplicationEmojis === false) {
    return {
      applied: false,
      reason: 'disabled'
    };
  }

  const statePath = String(config.statePath || '').trim();
  const outputPath = String(config.outputPath || '').trim();
  if (!statePath || !outputPath) {
    return {
      applied: false,
      reason: 'missing-state-or-output-path'
    };
  }

  const shouldCancel = typeof config.shouldCancel === 'function'
    ? config.shouldCancel
    : () => false;

  const store = await PersistentScanStore.create({
    statePath,
    checkpointsPath: config.checkpointsPath,
    emojiSyncPath: config.emojiSyncPath,
    messagesRootPath: config.messagesRootPath,
    flushEvery: config.messagesFlushEvery,
    appVersion: config.appVersion,
    snapshotIntervalMs: config.checkpointSnapshotIntervalMs,
    maxSnapshots: config.checkpointSnapshotKeep,
    snapshotDir: config.snapshotPath,
    enableSnapshots: false
  });

  const requestPacer = new RequestPacer({
    minIntervalMs: config.requestIntervalMs,
    retryBufferMs: config.retryBufferMs
  });
  const idleLogger = new DebugLogger({
    scope: 'scan/idle',
    enabled: true,
    debugEnabled: Boolean(config.debugLogging)
  });

  const scanOptions = {
    maxRetriesPerRequest: Math.max(1, Number(config.maxRetriesPerRequest || 10)),
    requestOperationTimeoutMs: Math.max(1_000, Number(config.requestOperationTimeoutMs || 20_000)),
    timeoutRetriesPerRequest: Math.max(0, Number(config.timeoutRetriesPerRequest || 1)),
    logger: idleLogger.child('api'),
    shouldCancel
  };

  const globalErrors = [];

  const syncer = createApplicationEmojiSyncer({
    client: config.client,
    guildId: config.guildId,
    requestPacer,
    scanOptions,
    globalErrors,
    enabled: true,
    maxManagedEmojis: config.appEmojiPoolLimit,
    token: config.token,
    loadPersistedState: () => {
      if (typeof store.getEmojiSyncState === 'function') {
        return store.getEmojiSyncState();
      }

      return store.getState()?.emojiSync || {};
    },
    persistState: async (nextState = {}) => {
      if (typeof store.setEmojiSyncState === 'function') {
        store.setEmojiSyncState(nextState);
      } else {
        store.getState().emojiSync = {
          ...(store.getState().emojiSync || {}),
          ...nextState,
          updatedAt: new Date().toISOString()
        };
        store.touchRunUpdatedAt();
      }
      await store.saveStateQueued();
    }
  });

  try {
    const persistedEmojiSyncState = typeof store.getEmojiSyncState === 'function'
      ? store.getEmojiSyncState()
      : (store.getState()?.emojiSync || {});
    const queuedDeleteCount = Array.isArray(persistedEmojiSyncState?.queuedDeleteOrder)
      ? persistedEmojiSyncState.queuedDeleteOrder.length
      : 0;
    const deferredCreateCount = Array.isArray(persistedEmojiSyncState?.deferredCreates)
      ? persistedEmojiSyncState.deferredCreates.length
      : 0;

    if (queuedDeleteCount <= 0 && deferredCreateCount <= 0) {
      return {
        applied: true,
        reason: 'no-pending-backlog',
        passes: 0,
        created: 0,
        deleted: 0,
        remainingDeferredCreates: 0,
        remainingQueuedDeletes: 0,
        errors: globalErrors
      };
    }

    const seedEntries = await readTopEmojiSeedFromOutput(outputPath, 100);
    const result = await syncer.drainPending({
      desiredPoolEntries: seedEntries,
      maxDurationMs: Math.max(10_000, Number(config.emojiSyncResumeMaxDurationMs || 120_000)),
      maxPasses: Math.max(25, Number(config.emojiSyncResumeMaxPasses || 400)),
      forceDelete: false
    });
    await syncer.persistQueueState();

    return {
      applied: true,
      reason: 'drained',
      ...result,
      errors: globalErrors
    };
  } finally {
    await store.close({ skipStateSave: true });
  }
}

module.exports = {
  runIdleEmojiSyncMaintenance
};
