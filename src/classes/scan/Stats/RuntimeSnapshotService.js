function createRuntimeSnapshotService({ store, runningStats }) {
  let lastRuntimeSnapshotPersistAt = 0;

  const serializeRunningStatsForPersistence = () => ({
    historyMessagesScanned: Math.max(0, Number(runningStats.historyMessagesScanned || 0)),
    liveMessagesApplied: Math.max(0, Number(runningStats.liveMessagesApplied || 0)),
    totalEstimatedBytes: Math.max(0, Number(runningStats.totalEstimatedBytes || 0)),
    apiPayloadBytes: Math.max(0, Number(runningStats.apiPayloadBytes || 0)),
    attachmentCount: Math.max(0, Number(runningStats.attachmentCount || 0)),
    attachmentBytes: Math.max(0, Number(runningStats.attachmentBytes || 0)),
    attachmentImageCount: Math.max(0, Number(runningStats.attachmentImageCount || 0)),
    attachmentImageBytes: Math.max(0, Number(runningStats.attachmentImageBytes || 0)),
    attachmentVideoCount: Math.max(0, Number(runningStats.attachmentVideoCount || 0)),
    attachmentVideoBytes: Math.max(0, Number(runningStats.attachmentVideoBytes || 0)),
    attachmentOtherCount: Math.max(0, Number(runningStats.attachmentOtherCount || 0)),
    attachmentOtherBytes: Math.max(0, Number(runningStats.attachmentOtherBytes || 0)),
    gifCount: Math.max(0, Number(runningStats.gifCount || 0)),
    gifBytes: Math.max(0, Number(runningStats.gifBytes || 0)),
    emojiCount: Math.max(0, Number(runningStats.emojiCount || 0)),
    reactionEmojiCount: Math.max(0, Number(runningStats.reactionEmojiCount || 0)),
    uniqueEmojiCount: Math.max(0, Number(runningStats.uniqueEmojiCount || 0)),
    uniqueEmojiAssetBytes: Math.max(0, Number(runningStats.uniqueEmojiAssetBytes || 0)),
    stickerCount: Math.max(0, Number(runningStats.stickerCount || 0)),
    stickerBytes: Math.max(0, Number(runningStats.stickerBytes || 0))
  });

  const getPersistedRuntimeSnapshot = () => {
    if (typeof store.getRuntimeSnapshot === 'function') {
      return store.getRuntimeSnapshot();
    }
    return store.getState()?.runtime || null;
  };

  const getDisplayStats = () => {
    const persistedStats = getPersistedRuntimeSnapshot()?.stats;
    if (persistedStats && typeof persistedStats === 'object') {
      return persistedStats;
    }
    return serializeRunningStatsForPersistence();
  };

  const persistRuntimeSnapshot = async (options = {}) => {
    const force = Boolean(options.force);
    const now = Date.now();
    if (!force && now - lastRuntimeSnapshotPersistAt < 2_000) {
      return;
    }
    lastRuntimeSnapshotPersistAt = now;
    const nextRuntimeSnapshot = {
      stats: serializeRunningStatsForPersistence(),
      reportSummary: options.reportSummary || getPersistedRuntimeSnapshot()?.reportSummary || null
    };
    if (typeof store.setRuntimeSnapshot === 'function') {
      store.setRuntimeSnapshot(nextRuntimeSnapshot);
    } else {
      store.getState().runtime = {
        ...(store.getState().runtime || {}),
        ...nextRuntimeSnapshot,
        updatedAt: new Date().toISOString()
      };
    }
    await store.saveStateQueued();
  };

  return {
    serializeRunningStatsForPersistence,
    getPersistedRuntimeSnapshot,
    getDisplayStats,
    persistRuntimeSnapshot
  };
}

module.exports = {
  createRuntimeSnapshotService
};
