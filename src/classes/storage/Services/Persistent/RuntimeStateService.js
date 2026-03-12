const { createDefaultState } = require('./StateService');

function createDefaultCheckpoint(id) {
  return {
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
    first10MessageIds: [],
    last10ScannedIds: [],
    updatedAt: null
  };
}

function getEmojiSyncState(state = {}) {
  const value = state?.emojiSync;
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

function createEmojiAssetSizeMap(syncState = {}) {
  const normalized = getEmojiSyncState({ emojiSync: syncState });
  return new Map(
    normalized.emojiAssetSizePairs
      .map((item) => (
        Array.isArray(item) && item.length >= 2
          ? [String(item[0] || '').trim(), Math.max(0, Number(item[1] || 0))]
          : null
      ))
      .filter((item) => item && item[0] && Number.isFinite(item[1]))
  );
}

function normalizeEmojiSyncState(next = {}, previous = null) {
  const fallbackPrevious = previous && typeof previous === 'object'
    ? previous
    : createDefaultState().emojiSync;
  return {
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
      : (Array.isArray(fallbackPrevious?.emojiAssetSizePairs) ? fallbackPrevious.emojiAssetSizePairs : []),
    updatedAt: new Date().toISOString()
  };
}

function emojiSyncFootprint(syncState = {}) {
  const normalized = normalizeEmojiSyncState(syncState);
  return {
    queuedDeletes: normalized.queuedDeleteOrder.length,
    deferredCreates: normalized.deferredCreates.length,
    mappings: normalized.sourceToAppEmojiPairs.length
  };
}

function getRuntimeSnapshot(state = {}) {
  const value = state?.runtime;
  if (!value || typeof value !== 'object') {
    return {
      ...createDefaultState().runtime
    };
  }
  return {
    ...createDefaultState().runtime,
    ...value
  };
}

function normalizeRuntimeSnapshot(next = {}, previous = null) {
  const fallbackPrevious = previous && typeof previous === 'object'
    ? previous
    : createDefaultState().runtime;
  return {
    ...fallbackPrevious,
    ...(next && typeof next === 'object' ? next : {}),
    updatedAt: new Date().toISOString()
  };
}

module.exports = {
  createDefaultCheckpoint,
  getEmojiSyncState,
  createEmojiAssetSizeMap,
  normalizeEmojiSyncState,
  emojiSyncFootprint,
  getRuntimeSnapshot,
  normalizeRuntimeSnapshot
};
