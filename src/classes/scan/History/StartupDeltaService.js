const {
  collectChannelUpdateBoundaryIds,
  indexChannelUpdateRecords
} = require('../../storage/Services/Control/StateService');
const {
  currentHeadMatchesStoredBoundary
} = require('../Flow/BoundaryService');

function toBoundaryEntries(ids = []) {
  return (Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean)
    .map((id) => ({
      id,
      createdTimestamp: null
    }));
}

const normalizeStartupBacklogBoundaryIds = collectChannelUpdateBoundaryIds;

function pickNewestBoundaryId(ids = []) {
  const normalizedIds = (Array.isArray(ids) ? ids : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (!normalizedIds.length) {
    return '';
  }

  let newestId = normalizedIds[0];
  for (const candidate of normalizedIds.slice(1)) {
    try {
      if (BigInt(candidate) > BigInt(newestId)) {
        newestId = candidate;
      }
    } catch {
      if (candidate > newestId) {
        newestId = candidate;
      }
    }
  }

  return newestId;
}

async function resolveExistingBoundaryIds(messageManager, candidateIds = [], requestPacer, fetchMessageIfExists, options = {}) {
  const normalizedIds = (Array.isArray(candidateIds) ? candidateIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  const survivors = [];

  for (const messageId of normalizedIds) {
    const resolved = await fetchMessageIfExists(messageManager, messageId, requestPacer, options);
    if (resolved?.id) {
      survivors.push(String(resolved.id || '').trim());
    }
  }

  return survivors.filter(Boolean);
}

async function resolveTrustedDeltaBoundary(messageManager, location = {}, checkpoint = {}, requestPacer, helpers = {}) {
  const {
    getStoredHeadBoundaryIds,
    resolveCheckpointNewestSeenId,
    fetchMessageIfExists,
    findLocationSnapshotFallbackBoundary,
    messagesRootPath
  } = helpers;

  const storedHeadBoundaryIds = typeof getStoredHeadBoundaryIds === 'function'
    ? getStoredHeadBoundaryIds(checkpoint)
    : [];
  if (typeof fetchMessageIfExists !== 'function') {
    const checkpointNewestSeenId = typeof resolveCheckpointNewestSeenId === 'function'
      ? resolveCheckpointNewestSeenId(checkpoint)
      : '';
    return {
      anchorId: String(checkpointNewestSeenId || '').trim(),
      boundaryIds: storedHeadBoundaryIds,
      boundaryEntries: toBoundaryEntries(storedHeadBoundaryIds),
      source: checkpointNewestSeenId ? 'newestSeenId' : 'none',
      storedBoundaryFailed: false
    };
  }
  const verifiedStoredHeadBoundaryIds = storedHeadBoundaryIds.length > 0
    ? await resolveExistingBoundaryIds(messageManager, storedHeadBoundaryIds, requestPacer, fetchMessageIfExists, helpers)
    : [];

  if (verifiedStoredHeadBoundaryIds.length > 0) {
    return {
      anchorId: pickNewestBoundaryId(verifiedStoredHeadBoundaryIds),
      boundaryIds: verifiedStoredHeadBoundaryIds,
      boundaryEntries: toBoundaryEntries(verifiedStoredHeadBoundaryIds),
      source: 'checkpoint-first10',
      storedBoundaryFailed: false
    };
  }

  if (storedHeadBoundaryIds.length > 0 && typeof findLocationSnapshotFallbackBoundary === 'function' && messagesRootPath) {
    const snapshotFallback = await findLocationSnapshotFallbackBoundary(
      messagesRootPath,
      location,
      async (messageId) => Boolean(
        await fetchMessageIfExists(messageManager, messageId, requestPacer, helpers)
      ),
      { oldestFirst: true }
    );

    if (Array.isArray(snapshotFallback?.boundaryIds) && snapshotFallback.boundaryIds.length > 0) {
      return {
        anchorId: pickNewestBoundaryId(snapshotFallback.boundaryIds),
        boundaryIds: snapshotFallback.boundaryIds,
        boundaryEntries: toBoundaryEntries(snapshotFallback.boundaryIds),
        source: snapshotFallback.source || 'snapshot-last10',
        storedBoundaryFailed: true
      };
    }
  }

  const checkpointNewestSeenId = typeof resolveCheckpointNewestSeenId === 'function'
    ? resolveCheckpointNewestSeenId(checkpoint)
    : '';

  return {
    anchorId: String(checkpointNewestSeenId || '').trim(),
    boundaryIds: [],
    boundaryEntries: [],
    source: checkpointNewestSeenId ? 'newestSeenId' : 'none',
    storedBoundaryFailed: storedHeadBoundaryIds.length > 0
  };
}

async function runStartupDeltaBackfill(guild, allChannels, threadMap, requestPacer, options = {}) {
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const ignoredIds = options.ignoredIds || new Set();
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const readRecentStoredMessageRecordsFromShards = options.readRecentStoredMessageRecordsFromShards;
  const getStoredHeadBoundaryIds = typeof options.getStoredHeadBoundaryIds === 'function'
    ? options.getStoredHeadBoundaryIds
    : () => [];
  const resolveCheckpointHeadBoundaryAnchorId = typeof options.resolveCheckpointHeadBoundaryAnchorId === 'function'
    ? options.resolveCheckpointHeadBoundaryAnchorId
    : () => '';
  const resolveCheckpointNewestSeenId = options.resolveCheckpointNewestSeenId;
  const loadFirstBoundaryForLocation = options.loadFirstBoundaryForLocation;
  const fetchMessagesAfter = options.fetchMessagesAfter;
  const fetchMessagesFromHeadUntilBoundary = options.fetchMessagesFromHeadUntilBoundary;
  const fetchMessageIfExists = options.fetchMessageIfExists;
  const findLocationSnapshotFallbackBoundary = options.findLocationSnapshotFallbackBoundary;
  const recordDeltaBoundaryNewestCandidate = options.recordDeltaBoundaryNewestCandidate;
  const recordLastScannedCandidate = typeof options.recordLastScannedCandidate === 'function'
    ? options.recordLastScannedCandidate
    : (boundary = [], message = null) => {
      const nextId = String(message?.id || '').trim();
      if (!nextId) {
        return Array.isArray(boundary) ? boundary : [];
      }
      return [
        ...(Array.isArray(boundary) ? boundary.map((id) => String(id || '').trim()).filter(Boolean) : []),
        nextId
      ].slice(-10);
    };
  const persistFirstBoundaryForLocation = options.persistFirstBoundaryForLocation;
  const runQuickDeletionSweepForLocation = options.runQuickDeletionSweepForLocation;
  const queueReadStateRecord = options.queueReadStateRecord;
  const getThreadApiMessageCount = options.getThreadApiMessageCount;
  const tryJoinThread = options.tryJoinThread;
  const startupBacklogRecords = Array.isArray(options.startupBacklogRecords) ? options.startupBacklogRecords : [];

  let channelDeltaMessages = 0;
  let threadDeltaMessages = 0;
  let channelTargets = 0;
  let channelProcessed = 0;
  let threadTargets = 0;
  let threadProcessed = 0;
  let sweepChecked = 0;
  let sweepDeleted = 0;

  const startupBacklogByLocation = indexChannelUpdateRecords(startupBacklogRecords);
  const exactResolvedBacklogByLocation = new Map();
  for (const record of startupBacklogByLocation.values()) {
    const locationId = String(record?.channelId || '').trim();
    if (!locationId) {
      continue;
    }
    const boundaryIds = normalizeStartupBacklogBoundaryIds(record);
    if (!boundaryIds.length) {
      exactResolvedBacklogByLocation.set(locationId, Math.max(0, Number(record?.totalNewMessages || 0)));
    }
  }
  const hasStartupBacklogRecords = startupBacklogByLocation.size > 0;
  const shouldInspectLocation = (locationId) => {
    const normalized = String(locationId || '').trim();
    if (!normalized) {
      return false;
    }
    if (!hasStartupBacklogRecords) {
      return true;
    }
    return startupBacklogByLocation.has(normalized);
  };
  const isExactZeroBacklogLocation = (locationId) =>
    exactResolvedBacklogByLocation.get(String(locationId || '').trim()) === 0;

  const recentRecordsByLocation = new Map();
  try {
    const recentRecordsLimit = Math.max(2000, Number(options.startupDeltaDeleteSweepRecordsLimit || 20000));
    const recentRecords = await readRecentStoredMessageRecordsFromShards(options.messagesRootPath, recentRecordsLimit);
    for (const record of recentRecords) {
      const locationId = String(record?.channelId || '').trim();
      if (!locationId) {
        continue;
      }
      const current = recentRecordsByLocation.get(locationId) || [];
      current.push(record);
      recentRecordsByLocation.set(locationId, current);
    }
  } catch {
  }

  for (const channel of allChannels) {
    if (ignoredIds.has(channel.id)) {
      continue;
    }
    if (!shouldInspectLocation(channel.id) || isExactZeroBacklogLocation(channel.id)) {
      continue;
    }
    const checkpoint = store.getCheckpoint(channel.id) || {};
    const hasStoredHeadBoundary = getStoredHeadBoundaryIds(checkpoint).length > 0;
    const hasFastCursor = Boolean(resolveCheckpointNewestSeenId(checkpoint));
    const hasLastScannedFallback = Array.isArray(checkpoint?.last10ScannedIds) && checkpoint.last10ScannedIds.length > 0;
    if (hasStoredHeadBoundary || hasFastCursor || hasLastScannedFallback) {
      channelTargets += 1;
    }
  }

  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
        continue;
      }
      if (!shouldInspectLocation(thread.id) || isExactZeroBacklogLocation(thread.id)) {
        continue;
      }
      const checkpoint = store.getCheckpoint(thread.id) || {};
      const hasStoredHeadBoundary = getStoredHeadBoundaryIds(checkpoint).length > 0;
      const hasFastCursor = Boolean(resolveCheckpointNewestSeenId(checkpoint));
      const hasLastScannedFallback = Array.isArray(checkpoint?.last10ScannedIds) && checkpoint.last10ScannedIds.length > 0;
      if (hasStoredHeadBoundary || hasFastCursor || hasLastScannedFallback) {
        threadTargets += 1;
      }
    }
  }

  for (const channel of allChannels) {
    if (ignoredIds.has(channel.id)) {
      continue;
    }
    if (!shouldInspectLocation(channel.id) || isExactZeroBacklogLocation(channel.id)) {
      continue;
    }

    if (typeof shouldCancel === 'function' && shouldCancel()) {
      break;
    }

    if (typeof options.isMessageContainerChannel === 'function' && !options.isMessageContainerChannel(channel)) {
      continue;
    }

    const checkpoint = store.getCheckpoint(channel.id) || {};
    const trustedBoundary = await resolveTrustedDeltaBoundary(channel.messages, {
      channelId: channel.id,
      parentId: null
    }, checkpoint, requestPacer, {
      ...options,
      messagesRootPath: options.messagesRootPath,
      getStoredHeadBoundaryIds,
      resolveCheckpointNewestSeenId,
      fetchMessageIfExists,
      findLocationSnapshotFallbackBoundary
    });
    const checkpointHeadBoundaryIds = trustedBoundary.boundaryIds.length > 0
      ? trustedBoundary.boundaryIds
      : (trustedBoundary.storedBoundaryFailed ? [] : getStoredHeadBoundaryIds(checkpoint));
    const checkpointHeadBoundaryAnchorId = trustedBoundary.anchorId || resolveCheckpointHeadBoundaryAnchorId(checkpoint);
    const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
    const checkpointDeltaCursorId = checkpointHeadBoundaryAnchorId || checkpointNewestSeenId;
    if (!checkpointDeltaCursorId) {
      continue;
    }

    try {
      let deltaBoundaryNewest = [];
      let deltaLast10ScannedIds = [];
      const previousBoundaryEntries = trustedBoundary.boundaryEntries.length > 0
        ? trustedBoundary.boundaryEntries
        : (
          trustedBoundary.storedBoundaryFailed
            ? []
            : await loadFirstBoundaryForLocation(store, checkpoint, {
              channelId: channel.id,
              parentId: null
            })
        );
      const deltaRequestOptions = {
        ...options,
        requestLabel: `startup-delta channel ${channel.name || channel.id} (${channel.id})`,
        onMessageScanned: (message) => {
          deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
          deltaLast10ScannedIds = recordLastScannedCandidate(deltaLast10ScannedIds, message, 10);
          if (typeof options.onMessageScanned === 'function') {
            options.onMessageScanned(message);
          }
        }
      };
      const delta = currentHeadMatchesStoredBoundary(channel, {
        ...checkpoint,
        first10MessageIds: checkpointHeadBoundaryIds
      })
        ? {
          count: 0,
          bytes: 0,
          newestSeenId: currentHeadId,
          boundaryMatched: true
        }
        : (
          checkpointHeadBoundaryIds.length > 0 && typeof fetchMessagesFromHeadUntilBoundary === 'function'
            ? await fetchMessagesFromHeadUntilBoundary(channel.messages, checkpointHeadBoundaryIds, requestPacer, deltaRequestOptions)
            : await fetchMessagesAfter(channel.messages, checkpointDeltaCursorId, requestPacer, deltaRequestOptions)
        );
      if (delta.count > 0) {
        channelDeltaMessages += delta.count;
      }

      const mergedFirstBoundary =
        deltaBoundaryNewest.length > 0
          ? [
            ...deltaBoundaryNewest,
            ...previousBoundaryEntries.filter((entry) => !deltaBoundaryNewest.some((next) => String(next?.id || '') === String(entry?.id || '')))
          ].slice(0, 10)
          : previousBoundaryEntries.slice(0, 10);
      const nextLast10ScannedIds = Array.isArray(deltaLast10ScannedIds) && deltaLast10ScannedIds.length > 0
        ? deltaLast10ScannedIds
        : (
          Array.isArray(checkpoint?.last10ScannedIds)
            ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
            : []
        );

      await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, mergedFirstBoundary);

      let sweep = { checked: 0, deleted: 0 };
        if (delta.count > 0) {
          sweep = await runQuickDeletionSweepForLocation(
            channel,
            channel.id,
            recentRecordsByLocation,
            store,
            null,
            { messagesRootPath: options.messagesRootPath }
          );
        sweepChecked += Number(sweep.checked || 0);
        sweepDeleted += Number(sweep.deleted || 0);
      }

      const nextCheckpoint = store.upsertCheckpoint(channel.id, {
        id: channel.id,
        type: 'channel',
        name: channel.name,
        parentId: null,
        completed: checkpoint.completed,
        needsRetry: false,
        lastError: null,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: Math.max(0, Number(checkpoint.messageCount || 0) + delta.count - Number(sweep.deleted || 0)),
        estimatedBytes: Number(checkpoint.estimatedBytes || 0) + delta.bytes,
        newestSeenId: delta.newestSeenId || checkpointNewestSeenId || checkpointHeadBoundaryAnchorId || null,
        first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean),
        last10ScannedIds: nextLast10ScannedIds
      });
      queueReadStateRecord(store, {
        locationId: channel.id,
        locationType: 'channel',
        ...nextCheckpoint
      });

      channelProcessed += 1;
      if (onProgress) {
        await onProgress({
          phase: 'channels',
          channelProcessed,
          channelTargets,
          threadProcessed,
          threadTargets,
          channelDeltaMessages,
          threadDeltaMessages,
          totalDeltaMessages: channelDeltaMessages + threadDeltaMessages
        });
      }
    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') {
        return {
          channelDeltaMessages,
          threadDeltaMessages,
          totalDeltaMessages: channelDeltaMessages + threadDeltaMessages,
          channelTargets,
          channelProcessed,
          threadTargets,
          threadProcessed
        };
      }

      store.upsertCheckpoint(channel.id, {
        id: channel.id,
        type: 'channel',
        name: channel.name,
        parentId: null,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: `Startup delta backfill failed: ${error.message}`,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: Number(checkpoint.messageCount || 0),
        estimatedBytes: Number(checkpoint.estimatedBytes || 0),
        newestSeenId: checkpointNewestSeenId || checkpointHeadBoundaryAnchorId || null,
        first10MessageIds: checkpointHeadBoundaryIds,
        last10ScannedIds: Array.isArray(checkpoint?.last10ScannedIds)
          ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
          : []
      });
    }
  }

  for (const threads of threadMap.values()) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      break;
    }

    for (const thread of threads.values()) {
      if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
        continue;
      }
      if (!shouldInspectLocation(thread.id) || isExactZeroBacklogLocation(thread.id)) {
        continue;
      }

      if (typeof shouldCancel === 'function' && shouldCancel()) {
        break;
      }

      const checkpoint = store.getCheckpoint(thread.id) || {};
      if (!thread.joined && thread.joinable) {
        await tryJoinThread(thread, [], requestPacer, options);
      }

      const trustedBoundary = await resolveTrustedDeltaBoundary(thread.messages, {
        channelId: thread.id,
        parentId: thread.parentId || null
      }, checkpoint, requestPacer, {
        ...options,
        messagesRootPath: options.messagesRootPath,
        getStoredHeadBoundaryIds,
        resolveCheckpointNewestSeenId,
        fetchMessageIfExists,
        findLocationSnapshotFallbackBoundary
      });
      const checkpointHeadBoundaryIds = trustedBoundary.boundaryIds.length > 0
        ? trustedBoundary.boundaryIds
        : (trustedBoundary.storedBoundaryFailed ? [] : getStoredHeadBoundaryIds(checkpoint));
      const checkpointHeadBoundaryAnchorId = trustedBoundary.anchorId || resolveCheckpointHeadBoundaryAnchorId(checkpoint);
      const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
      const checkpointDeltaCursorId = checkpointHeadBoundaryAnchorId || checkpointNewestSeenId;
      if (!checkpointDeltaCursorId) {
        continue;
      }

      try {
        let deltaBoundaryNewest = [];
        let deltaLast10ScannedIds = [];
        const previousBoundaryEntries = trustedBoundary.boundaryEntries.length > 0
          ? trustedBoundary.boundaryEntries
          : (
            trustedBoundary.storedBoundaryFailed
              ? []
              : await loadFirstBoundaryForLocation(store, checkpoint, {
                channelId: thread.id,
                parentId: thread.parentId || null
              })
          );

        const deltaRequestOptions = {
          ...options,
          requestLabel: `startup-delta thread ${thread.name || thread.id} (${thread.id})`,
          onMessageScanned: (message) => {
            deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
            deltaLast10ScannedIds = recordLastScannedCandidate(deltaLast10ScannedIds, message, 10);
            if (typeof options.onMessageScanned === 'function') {
              options.onMessageScanned(message);
            }
          }
        };
        const delta = currentHeadMatchesStoredBoundary(thread, {
          ...checkpoint,
          first10MessageIds: checkpointHeadBoundaryIds
        })
          ? {
            count: 0,
            bytes: 0,
            newestSeenId: currentHeadId,
            boundaryMatched: true
          }
          : (
            checkpointHeadBoundaryIds.length > 0 && typeof fetchMessagesFromHeadUntilBoundary === 'function'
              ? await fetchMessagesFromHeadUntilBoundary(thread.messages, checkpointHeadBoundaryIds, requestPacer, deltaRequestOptions)
              : await fetchMessagesAfter(thread.messages, checkpointDeltaCursorId, requestPacer, deltaRequestOptions)
          );
        if (delta.count > 0) {
          threadDeltaMessages += delta.count;
        }

        const mergedFirstBoundary =
          deltaBoundaryNewest.length > 0
            ? [
              ...deltaBoundaryNewest,
              ...previousBoundaryEntries.filter((entry) => !deltaBoundaryNewest.some((next) => String(next?.id || '') === String(entry?.id || '')))
            ].slice(0, 10)
            : previousBoundaryEntries.slice(0, 10);
        const nextLast10ScannedIds = Array.isArray(deltaLast10ScannedIds) && deltaLast10ScannedIds.length > 0
          ? deltaLast10ScannedIds
          : (
            Array.isArray(checkpoint?.last10ScannedIds)
              ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
              : []
          );

        await persistFirstBoundaryForLocation(store, {
          channelId: thread.id,
          parentId: thread.parentId || null
        }, mergedFirstBoundary);

        let sweep = { checked: 0, deleted: 0 };
        if (delta.count > 0) {
          sweep = await runQuickDeletionSweepForLocation(
            thread,
            thread.id,
            recentRecordsByLocation,
            store,
            thread.parentId || null,
            { messagesRootPath: options.messagesRootPath }
          );
          sweepChecked += Number(sweep.checked || 0);
          sweepDeleted += Number(sweep.deleted || 0);
        }

        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          id: thread.id,
          type: 'thread',
          name: thread.name,
          parentId: thread.parentId || null,
          expectedTotalMessages: getThreadApiMessageCount(thread),
          completed: checkpoint.completed,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: Math.max(0, Number(checkpoint.messageCount || 0) + delta.count - Number(sweep.deleted || 0)),
          estimatedBytes: Number(checkpoint.estimatedBytes || 0) + delta.bytes,
          newestSeenId: delta.newestSeenId || checkpointNewestSeenId || checkpointHeadBoundaryAnchorId || null,
          first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean),
          last10ScannedIds: nextLast10ScannedIds
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });

        threadProcessed += 1;
        if (onProgress) {
          await onProgress({
            phase: 'threads',
            channelProcessed,
            channelTargets,
            threadProcessed,
            threadTargets,
            channelDeltaMessages,
            threadDeltaMessages,
            totalDeltaMessages: channelDeltaMessages + threadDeltaMessages
          });
        }
      } catch (error) {
        if (error.message === '__SCAN_CANCELLED__') {
          throw error;
        }

        store.upsertCheckpoint(thread.id, {
          id: thread.id,
          type: 'thread',
          name: thread.name,
          parentId: thread.parentId || null,
          expectedTotalMessages: getThreadApiMessageCount(thread),
          completed: false,
          needsRetry: true,
          retryCount: Number(checkpoint.retryCount || 0) + 1,
          lastError: `Startup delta backfill failed: ${error.message}`,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: Number(checkpoint.messageCount || 0),
          estimatedBytes: Number(checkpoint.estimatedBytes || 0),
          newestSeenId: checkpointNewestSeenId || checkpointHeadBoundaryAnchorId || null,
          first10MessageIds: checkpointHeadBoundaryIds,
          last10ScannedIds: Array.isArray(checkpoint?.last10ScannedIds)
            ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
            : []
        });
      }
    }
  }

  await store.saveStateQueued();
  return {
    channelDeltaMessages,
    threadDeltaMessages,
    totalDeltaMessages: channelDeltaMessages + threadDeltaMessages,
    sweepChecked,
    sweepDeleted
  };
}

module.exports = {
  runStartupDeltaBackfill
};
