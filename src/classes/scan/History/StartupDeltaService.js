async function runStartupDeltaBackfill(guild, allChannels, threadMap, requestPacer, options = {}) {
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const ignoredIds = options.ignoredIds || new Set();
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const readRecentStoredMessageRecordsFromShards = options.readRecentStoredMessageRecordsFromShards;
  const resolveCheckpointNewestSeenId = options.resolveCheckpointNewestSeenId;
  const loadFirstBoundaryForLocation = options.loadFirstBoundaryForLocation;
  const fetchMessagesAfter = options.fetchMessagesAfter;
  const recordDeltaBoundaryNewestCandidate = options.recordDeltaBoundaryNewestCandidate;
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

  const startupBacklogByLocation = new Map();
  const exactResolvedBacklogByLocation = new Map();
  for (const record of startupBacklogRecords) {
    const locationId = String(record?.channelId || '').trim();
    if (!locationId) {
      continue;
    }
    startupBacklogByLocation.set(locationId, record);
    const boundaryIds = (Array.isArray(record?.lastMessageIds) ? record.lastMessageIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean);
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
    if (resolveCheckpointNewestSeenId(checkpoint)) {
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
      if (resolveCheckpointNewestSeenId(checkpoint)) {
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
    const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
    if (!checkpointNewestSeenId) {
      continue;
    }

    try {
      let deltaBoundaryNewest = [];
      const previousBoundaryEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
        channelId: channel.id,
        parentId: null
      });
      const delta = await fetchMessagesAfter(channel.messages, checkpointNewestSeenId, requestPacer, {
        ...options,
        requestLabel: `startup-delta channel ${channel.name || channel.id} (${channel.id})`,
        onMessageScanned: (message) => {
          deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
          if (typeof options.onMessageScanned === 'function') {
            options.onMessageScanned(message);
          }
        }
      });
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

      await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, mergedFirstBoundary);

      let sweep = { checked: 0, deleted: 0 };
      if (delta.count > 0) {
        sweep = await runQuickDeletionSweepForLocation(
          channel,
          channel.id,
          recentRecordsByLocation,
          store,
          null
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
        newestSeenId: delta.newestSeenId || checkpointNewestSeenId || null,
        first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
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
        newestSeenId: checkpoint.newestSeenId || null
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
      const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
      if (!checkpointNewestSeenId) {
        continue;
      }

      try {
        let deltaBoundaryNewest = [];
        const previousBoundaryEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
          channelId: thread.id,
          parentId: thread.parentId || null
        });
        if (!thread.joined && thread.joinable) {
          await tryJoinThread(thread, [], requestPacer, options);
        }

        const delta = await fetchMessagesAfter(thread.messages, checkpointNewestSeenId, requestPacer, {
          ...options,
          requestLabel: `startup-delta thread ${thread.name || thread.id} (${thread.id})`,
          onMessageScanned: (message) => {
            deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
            if (typeof options.onMessageScanned === 'function') {
              options.onMessageScanned(message);
            }
          }
        });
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
            thread.parentId || null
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
          newestSeenId: delta.newestSeenId || checkpointNewestSeenId || null,
          first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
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
          newestSeenId: checkpoint.newestSeenId || null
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
