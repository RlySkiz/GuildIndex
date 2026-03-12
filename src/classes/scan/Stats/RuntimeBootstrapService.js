const { createEmojiAssetSizeMap } = require('../../storage/Services/Persistent/RuntimeStateService');

function createRuntimeBootstrapService(context = {}) {
  const {
    createRunningStats,
    createRuntimeSnapshotService,
    hydrateRunningStatsFromPersistedData,
    createLiveCaptureState,
    createEmojiAssetSizeResolutionService,
    recalculateUniqueEmojiAssetTotals,
    extractUniqueCustomEmojiIds,
    parseCustomEmojiToken,
    resolveEmojiAssetSizeBytes
  } = context;

  const initialize = async (params = {}) => {
    const {
      store,
      config,
      shouldCancelScan
    } = params;

    const runningStats = createRunningStats();
    const runtimeSnapshotService = createRuntimeSnapshotService({ store, runningStats });
    const serializeRunningStatsForPersistence = () => runtimeSnapshotService.serializeRunningStatsForPersistence();
    const getPersistedRuntimeSnapshot = () => runtimeSnapshotService.getPersistedRuntimeSnapshot();
    const getDisplayStats = () => runtimeSnapshotService.getDisplayStats();
    const persistRuntimeSnapshot = async (options = {}) => runtimeSnapshotService.persistRuntimeSnapshot(options);

    const hasHistoricalState =
      Number(store.getTotalStoredMessages?.() || 0) > 0 ||
      Number(store.getCheckpointCount?.() || 0) > 0;

    if (hasHistoricalState) {
      await hydrateRunningStatsFromPersistedData(runningStats, {
        outputPath: config.outputPath,
        messagesRootPath: config.messagesRootPath
      });
      const checkpointBaselineMessages = Math.max(0, Number(store.getTotalStoredMessages?.() || 0));
      const hydratedMessages = Math.max(
        0,
        Number(runningStats.historyMessagesScanned || 0) + Number(runningStats.liveMessagesApplied || 0)
      );
      if (checkpointBaselineMessages > hydratedMessages) {
        runningStats.historyMessagesScanned = checkpointBaselineMessages;
        runningStats.liveMessagesApplied = 0;
      }
    }

    await persistRuntimeSnapshot({ force: true });

    const liveCaptureState = createLiveCaptureState(config.guildId, {
      includeContent: config.includeContent,
      initialRecords: config.initialLiveRecords || [],
      initialLiveMessagesApproximate: Boolean(config.initialLiveMessagesApproximate)
    });

    const persistedEmojiSyncAtStart = typeof store.getEmojiSyncState === 'function'
      ? (store.getEmojiSyncState() || {})
      : (store.getState()?.emojiSync || {});
    const initialEmojiAssetSizeById = createEmojiAssetSizeMap(persistedEmojiSyncAtStart);
    for (const [emojiId, sizeBytes] of initialEmojiAssetSizeById.entries()) {
      runningStats.customEmojiAssetSizeById.set(emojiId, sizeBytes);
    }
    if (runningStats.uniqueEmojiRefCounts.size > 0) {
      recalculateUniqueEmojiAssetTotals(runningStats);
    } else if (Number(runningStats.uniqueEmojiAssetBytes || 0) <= 0) {
      let knownEmojiAssetBytes = 0;
      for (const size of runningStats.customEmojiAssetSizeById.values()) {
        knownEmojiAssetBytes += Math.max(0, Number(size || 0));
      }
      runningStats.uniqueEmojiAssetBytes = Math.max(0, knownEmojiAssetBytes);
    }

    const emojiAssetSizeResolutionService = createEmojiAssetSizeResolutionService({
      store,
      runningStats,
      shouldCancel: shouldCancelScan,
      resolveEmojiAssetSizeBytes,
      recalculateUniqueEmojiAssetTotals,
      extractUniqueCustomEmojiIds,
      parseCustomEmojiToken
    });

    const enqueueEmojiAssetSizeResolutionFromArtifacts = (analysis = {}, reactions = null) => {
      emojiAssetSizeResolutionService.enqueueFromArtifacts(analysis, reactions);
    };
    const flushEmojiAssetSizeResolution = async () => {
      await emojiAssetSizeResolutionService.persistNow();
    };

    return {
      runningStats,
      runtimeSnapshotService,
      serializeRunningStatsForPersistence,
      getPersistedRuntimeSnapshot,
      getDisplayStats,
      persistRuntimeSnapshot,
      hasHistoricalState,
      liveCaptureState,
      enqueueEmojiAssetSizeResolutionFromArtifacts,
      flushEmojiAssetSizeResolution
    };
  };

  return {
    initialize
  };
}

module.exports = {
  createRuntimeBootstrapService
};
