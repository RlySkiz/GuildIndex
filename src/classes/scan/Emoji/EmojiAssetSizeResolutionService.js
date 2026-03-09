function createEmojiAssetSizeResolutionService(context = {}) {
  const {
    store,
    runningStats,
    shouldCancel,
    resolveEmojiAssetSizeBytes,
    recalculateUniqueEmojiAssetTotals,
    extractUniqueCustomEmojiIds,
    parseCustomEmojiToken
  } = context;

  const pendingEmojiSizeIds = new Set();
  const pendingEmojiAnimatedHints = new Map();
  let emojiSizeResolveInFlight = 0;
  let emojiSizePersistQueued = false;
  let emojiSizePersistTimer = null;
  const maxEmojiSizeResolveConcurrency = 3;

  const persistNow = async () => {
    if (emojiSizePersistQueued) {
      return;
    }
    emojiSizePersistQueued = true;
    try {
      const current = typeof store.getEmojiSyncState === 'function'
        ? store.getEmojiSyncState()
        : (store.getState()?.emojiSync || {});
      const mergedPairs = [...runningStats.customEmojiAssetSizeById.entries()]
        .map(([id, size]) => [String(id), Math.max(0, Number(size || 0))])
        .filter((pair) => pair[0] && Number.isFinite(pair[1]) && pair[1] > 0);
      if (typeof store.setEmojiSyncState === 'function') {
        store.setEmojiSyncState({
          ...(current || {}),
          emojiAssetSizePairs: mergedPairs
        });
      } else {
        store.getState().emojiSync = {
          ...(current || {}),
          emojiAssetSizePairs: mergedPairs,
          updatedAt: new Date().toISOString()
        };
      }
      await store.saveStateQueued();
    } catch {
    } finally {
      emojiSizePersistQueued = false;
    }
  };

  const queuePersist = () => {
    if (emojiSizePersistTimer) {
      return;
    }
    emojiSizePersistTimer = setTimeout(async () => {
      emojiSizePersistTimer = null;
      await persistNow();
    }, 1000);
  };

  const drainQueue = async () => {
    while (!shouldCancel() && emojiSizeResolveInFlight < maxEmojiSizeResolveConcurrency && pendingEmojiSizeIds.size > 0) {
      const [emojiId] = pendingEmojiSizeIds;
      pendingEmojiSizeIds.delete(emojiId);
      const animatedHint = pendingEmojiAnimatedHints.get(emojiId);
      pendingEmojiAnimatedHints.delete(emojiId);
      if (runningStats.customEmojiAssetSizeById.has(emojiId)) {
        continue;
      }

      emojiSizeResolveInFlight += 1;
      void (async () => {
        try {
          const sizeBytes = await resolveEmojiAssetSizeBytes(emojiId, animatedHint);
          if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
            runningStats.customEmojiAssetSizeById.set(String(emojiId), Number(sizeBytes));
            recalculateUniqueEmojiAssetTotals(runningStats);
            queuePersist();
          }
        } catch {
        } finally {
          emojiSizeResolveInFlight = Math.max(0, emojiSizeResolveInFlight - 1);
          void drainQueue();
        }
      })();
    }
  };

  const enqueueFromArtifacts = (analysis = {}, reactions = null) => {
    const ids = extractUniqueCustomEmojiIds(analysis, reactions);
    for (const emojiId of ids) {
      if (!emojiId || runningStats.customEmojiAssetSizeById.has(emojiId) || pendingEmojiSizeIds.has(emojiId)) {
        continue;
      }
      let animatedHint = null;
      for (const ref of (analysis?.emojiRefs || [])) {
        if (String(ref?.id || '').trim() === emojiId) {
          const parsed = parseCustomEmojiToken(ref?.token);
          if (parsed) {
            animatedHint = Boolean(parsed.animated);
            break;
          }
        }
      }
      if (animatedHint == null) {
        for (const entry of (reactions?.entries || [])) {
          if (String(entry?.id || '').trim() === emojiId) {
            animatedHint = Boolean(entry?.animated);
            break;
          }
        }
      }
      pendingEmojiSizeIds.add(emojiId);
      pendingEmojiAnimatedHints.set(emojiId, animatedHint);
    }
    if (pendingEmojiSizeIds.size > 0) {
      void drainQueue();
    }
  };

  return {
    enqueueFromArtifacts,
    persistNow
  };
}

module.exports = {
  createEmojiAssetSizeResolutionService
};
