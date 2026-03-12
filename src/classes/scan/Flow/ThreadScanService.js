function requiresFullHistoryBackfill(checkpoint = {}, resolveCheckpointNewestSeenId) {
  const newestSeenId = resolveCheckpointNewestSeenId(checkpoint);
  const resumeBeforeId = String(checkpoint?.resumeBeforeId || '').trim();

  if (!newestSeenId) {
    return true;
  }

  if (resumeBeforeId) {
    return true;
  }

  return false;
}

async function scanThread(thread, requestPacer, options = {}, deps = {}) {
  const {
    recoverCheckpointForLocation,
    requiresFullHistoryBackfill: requiresFullHistoryBackfillFn,
    tryJoinThread,
    loadFirstBoundaryForLocation,
    getThreadApiMessageCount,
    toChannelDescriptor,
    fetchAllMessages,
    snowflakeToBigInt,
    recordFirstBoundaryCandidate,
    recordLastScannedCandidate,
    queueReadStateRecord
  } = deps;

  const errors = [];
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const shouldSkipLocation = options.shouldSkipLocation;
  const rawCheckpoint = store.getCheckpoint(thread.id) || {};
  const checkpoint = typeof recoverCheckpointForLocation === 'function'
    ? await recoverCheckpointForLocation(store, rawCheckpoint, {
      channelId: thread.id,
      parentId: thread.parentId || null
    })
    : rawCheckpoint;
  const needsFullHistory = requiresFullHistoryBackfillFn(checkpoint);
  if (needsFullHistory) {
    await tryJoinThread(thread, errors, requestPacer, options);
  }

  let count = Number(checkpoint.messageCount || 0);
  let bytes = Number(checkpoint.estimatedBytes || 0);
  let newestSeenId = checkpoint.newestSeenId || null;
  let last10ScannedIds = Array.isArray(checkpoint.last10ScannedIds)
    ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
    : [];
  let firstBoundaryCandidates = await loadFirstBoundaryForLocation(store, checkpoint, {
    channelId: thread.id,
    parentId: thread.parentId || null
  });

  const checkpointPatchBase = {
    id: thread.id,
    type: 'thread',
    name: thread.name,
    parentId: thread.parentId || null,
    expectedTotalMessages: getThreadApiMessageCount(thread)
  };

  if (needsFullHistory) {
    if (typeof shouldSkipLocation === 'function' && shouldSkipLocation(thread.id, thread.parentId || null)) {
      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: false,
        lastError: null,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        last10ScannedIds
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();
      return {
        ...toChannelDescriptor(thread),
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        catchupMessageCount: 0,
        catchupEstimatedBytes: 0,
        errors
      };
    }

    try {
      const result = await fetchAllMessages(thread.messages, requestPacer, {
        ...options,
        requestLabel: `history thread ${thread.name || thread.id} (${thread.id})`,
        shouldSkipCurrent: () =>
          typeof shouldSkipLocation === 'function' && shouldSkipLocation(thread.id, thread.parentId || null),
        startBeforeId: checkpoint.resumeBeforeId || undefined,
        onBatchProgress: async ({ resumeBeforeId }) => {
          const nextCheckpoint = store.upsertCheckpoint(thread.id, {
            ...checkpointPatchBase,
            completed: false,
            needsRetry: false,
            lastError: null,
            resumeBeforeId: resumeBeforeId || checkpoint.resumeBeforeId || null,
            messageCount: count,
            estimatedBytes: bytes,
            newestSeenId,
            last10ScannedIds,
            first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
          });
          queueReadStateRecord(store, {
            locationId: thread.id,
            locationType: 'thread',
            parentId: thread.parentId || null,
            ...nextCheckpoint
          });
          await store.saveStateQueued();
        },
        shouldCancel,
        onMessageScanned: (msg) => {
          firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, msg, 10);
          last10ScannedIds = recordLastScannedCandidate(last10ScannedIds, msg, 10);
          if (typeof options.onMessageScanned === 'function') {
            options.onMessageScanned(msg);
          }
        }
      });

      count += result.count;
      bytes += result.bytes;
      const resultNewest = result.newestSeenId;
      const existingNewest = snowflakeToBigInt(newestSeenId);
      const incomingNewest = snowflakeToBigInt(resultNewest);
      if (!newestSeenId || incomingNewest > existingNewest) {
        newestSeenId = resultNewest || newestSeenId;
      }

      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: Boolean(result.exhausted),
        needsRetry: false,
        lastError: null,
        resumeBeforeId: result.exhausted ? null : (result.lastCursor || checkpoint.resumeBeforeId || null),
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        last10ScannedIds,
        first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();

      if (result.cancelled) {
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }
    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') {
        const latestCheckpoint = store.getCheckpoint(thread.id) || checkpoint;
        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          ...checkpointPatchBase,
          completed: false,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: latestCheckpoint.resumeBeforeId || checkpoint.resumeBeforeId || null,
          messageCount: Number(latestCheckpoint.messageCount || count),
          estimatedBytes: Number(latestCheckpoint.estimatedBytes || bytes),
          newestSeenId: latestCheckpoint.newestSeenId || newestSeenId,
          last10ScannedIds: Array.isArray(latestCheckpoint.last10ScannedIds) ? latestCheckpoint.last10ScannedIds : last10ScannedIds
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });
        await store.saveStateQueued();
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }
      if (error.message === '__SCAN_LOCATION_SKIPPED__') {
        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          ...checkpointPatchBase,
          completed: false,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          last10ScannedIds
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });
        await store.saveStateQueued();
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }

      errors.push(`Thread history scan failed: ${error.message}`);
      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: error.message,
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        last10ScannedIds,
        first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();
    }
  }

  return {
    ...toChannelDescriptor(thread),
    messageCount: count,
    estimatedBytes: bytes,
    newestSeenId,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    errors
  };
}

module.exports = {
  requiresFullHistoryBackfill,
  scanThread
};
