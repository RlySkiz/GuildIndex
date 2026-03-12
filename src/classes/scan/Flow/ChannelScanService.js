const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/channel' });

async function scanChannel(channel, threadMap, requestPacer, options = {}, deps = {}) {
  const {
    recoverCheckpointForLocation,
    requiresFullHistoryBackfill,
    isMessageContainerChannel,
    loadFirstBoundaryForLocation,
    fetchAllMessages,
    recordFirstBoundaryCandidate,
    recordLastScannedCandidate,
    estimateMessageSize,
    snowflakeToBigInt,
    queueReadStateRecord,
    persistFirstBoundaryForLocation,
    sortSnowflakesAscending,
    scanThread,
    sortLocationsByResumeOldestFirst,
    snowflakeToTimestampMs,
    toChannelDescriptor
  } = deps;

  const channelErrors = [];
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const shouldSkipLocation = options.shouldSkipLocation;
  const rawCheckpoint = store.getCheckpoint(channel.id) || {};
  const checkpoint = typeof recoverCheckpointForLocation === 'function'
    ? await recoverCheckpointForLocation(store, rawCheckpoint, {
      channelId: channel.id,
      parentId: null
    })
    : rawCheckpoint;
  const needsFullHistory = requiresFullHistoryBackfill(checkpoint);
  let messageCount = Number(checkpoint.messageCount || 0);
  let estimatedBytes = Number(checkpoint.estimatedBytes || 0);
  let newestSeenId = checkpoint.newestSeenId || null;
  let last10ScannedIds = Array.isArray(checkpoint.last10ScannedIds)
    ? checkpoint.last10ScannedIds.map((id) => String(id || '').trim()).filter(Boolean).slice(-10)
    : [];
  let scannedDeltaCount = 0;
  let scannedDeltaBytes = 0;
  let scannedDeltaNewestSeenId = null;
  const checkpointPatchBase = {
    id: channel.id,
    type: 'channel',
    name: channel.name,
    parentId: null
  };

  if (isMessageContainerChannel(channel) && needsFullHistory) {
    const previousFirstEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
      channelId: channel.id,
      parentId: null
    });
    const previousFirst10 = previousFirstEntries.map((entry) => String(entry?.id || '')).filter(Boolean);
    let foundPrevious = false;
    let scannedMessagesCount = 0;
    let firstBoundaryCandidates = [];
    let inferredDeletedCount = 0;
    const boundaryDeletedIds = new Set();
    try {
      const previousFirst10Empty = !Array.isArray(previousFirst10) || previousFirst10.length === 0;
      const treatAsFreshChannel =
        previousFirst10Empty ||
        Math.max(0, Number(checkpoint?.messageCount || 0)) === 0;
      if (treatAsFreshChannel) {
        const startBeforeId = checkpoint.resumeBeforeId || undefined;
        const fetchResult = await fetchAllMessages(channel.messages, requestPacer, {
          ...options,
          requestLabel: `history channel ${channel.name || channel.id} (${channel.id})`,
          startBeforeId,
          shouldCancel,
          onMessageScanned: (msg) => {
            try {
              scannedMessagesCount += 1;
              firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, msg, 10);
              last10ScannedIds = recordLastScannedCandidate(last10ScannedIds, msg, 10);
              scannedDeltaCount += 1;
              scannedDeltaBytes += estimateMessageSize(msg, { includeContent: options.includeContent });
              const msgId = String(msg?.id || '').trim();
              if (msgId) {
                const currentNewest = snowflakeToBigInt(scannedDeltaNewestSeenId);
                const incoming = snowflakeToBigInt(msgId);
                if (!scannedDeltaNewestSeenId || incoming > currentNewest) {
                  scannedDeltaNewestSeenId = msgId;
                }
              }
              if (typeof options.onMessageScanned === 'function') {
                options.onMessageScanned(msg);
              }
            } catch (e) {
            }
          }
        });

        messageCount += Number(fetchResult.count || 0);
        estimatedBytes += Number(fetchResult.bytes || 0);
        if (fetchResult.newestSeenId) {
          const existingNewest = snowflakeToBigInt(newestSeenId);
          const incomingNewest = snowflakeToBigInt(fetchResult.newestSeenId);
          if (!newestSeenId || incomingNewest > existingNewest) {
            newestSeenId = fetchResult.newestSeenId;
          }
        }

        const first10 = firstBoundaryCandidates.map((entry) => entry.id);

        if (fetchResult.cancelled) {
          const cancelledCheckpoint = store.upsertCheckpoint(channel.id, {
            ...checkpointPatchBase,
            first10MessageIds: first10,
            messageCount,
            estimatedBytes,
            newestSeenId,
            completed: false,
            needsRetry: false,
            lastError: null,
            resumeBeforeId: fetchResult.lastCursor || startBeforeId || null,
            deletedSweepCount: 0,
            last10ScannedIds
          });

          queueReadStateRecord(store, {
            locationId: channel.id,
            locationType: 'channel',
            ...cancelledCheckpoint
          });
          await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, firstBoundaryCandidates);
          await store.saveStateQueued();
          throw new Error('__SCAN_CANCELLED__');
        }

        const nextCheckpoint = store.upsertCheckpoint(channel.id, {
          ...checkpointPatchBase,
          first10MessageIds: first10,
          messageCount,
          estimatedBytes,
          newestSeenId,
          completed: Boolean(fetchResult.exhausted),
          needsRetry: false,
          lastError: null,
          resumeBeforeId: fetchResult.exhausted ? null : (fetchResult.lastCursor || null),
          deletedSweepCount: 0,
          last10ScannedIds
        });

        queueReadStateRecord(store, {
          locationId: channel.id,
          locationType: 'channel',
          ...checkpointPatchBase,
          first10MessageIds: first10,
          deletedSweepCount: 0
        });
        await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, firstBoundaryCandidates);
        await store.saveStateQueued();
      } else {
        const previousFirstIndexById = new Map(previousFirst10.map((id, index) => [String(id), index]));
        const foundPreviousIds = new Set();
        let matchedPreviousIndex = null;
        let beforeId = undefined;
        let done = false;
        while (!done) {
          const batch = await channel.messages.fetch({ limit: 100, before: beforeId, cache: false });
          if (!batch.size) break;
          const ordered = sortSnowflakesAscending([...batch.values()]);
          for (const message of ordered) {
            if (typeof shouldCancel === 'function' && shouldCancel()) throw new Error('__SCAN_CANCELLED__');
            scannedMessagesCount += 1;
            firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, message, 10);
            last10ScannedIds = recordLastScannedCandidate(last10ScannedIds, message, 10);
            scannedDeltaCount += 1;
            scannedDeltaBytes += estimateMessageSize(message, { includeContent: options.includeContent });
            const messageId = String(message?.id || '').trim();
            if (messageId) {
              const currentNewest = snowflakeToBigInt(scannedDeltaNewestSeenId);
              const incoming = snowflakeToBigInt(messageId);
              if (!scannedDeltaNewestSeenId || incoming > currentNewest) {
                scannedDeltaNewestSeenId = messageId;
              }
            }
            if (typeof options.onMessageScanned === 'function') {
              options.onMessageScanned(message);
            }

            const boundaryIndex = previousFirstIndexById.get(String(message.id));
            if (boundaryIndex != null) {
              foundPreviousIds.add(String(message.id));
              foundPrevious = true;
              matchedPreviousIndex = boundaryIndex;
              done = true;
              break;
            }
          }
          beforeId = ordered.length ? ordered[ordered.length - 1].id : undefined;
          if (!beforeId) break;
        }

        if (matchedPreviousIndex != null) {
          const inferredDeleted = previousFirst10
            .slice(0, matchedPreviousIndex)
            .filter((id) => !foundPreviousIds.has(String(id)));
          if (inferredDeleted.length) {
            inferredDeletedCount = inferredDeleted.length;
            for (const deletedId of inferredDeleted) {
              boundaryDeletedIds.add(String(deletedId));
              store.queueMessage({
                recordType: 'message-delete',
                at: new Date().toISOString(),
                id: String(deletedId),
                channelId: channel.id,
                parentId: null,
                source: 'first-boundary-reconcile'
              });
            }
          }
          channelErrors.push(
            inferredDeleted.length
              ? `Boundary reconcile removed ${inferredDeleted.length} missing checkpoint boundary id(s).`
              : 'Boundary reconcile completed with no missing checkpoint boundary ids.'
          );
        }
      }

      const resolvedFirstBoundary = firstBoundaryCandidates.length
        ? firstBoundaryCandidates
        : previousFirstEntries.slice(0, 10);
      const first10 = resolvedFirstBoundary.map((entry) => String(entry?.id || '')).filter(Boolean);
      await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, resolvedFirstBoundary);

      let deletedCount = inferredDeletedCount;
      let continuationCount = 0;
      let continuationBytes = 0;
      let continuationResumeBeforeId = checkpoint.resumeBeforeId || null;
      let continuationExhausted = Boolean(checkpoint.completed);
      try {
        if (typeof options.onPostScanGapClosed === 'function') {
          const scanState = {
            summary: { totalMessages: messageCount + scannedMessagesCount },
            channels: []
          };
          await options.onPostScanGapClosed(scanState);
        } else {
          for (const msgId of previousFirst10) {
            if (boundaryDeletedIds.has(String(msgId))) {
              continue;
            }
            try {
              await channel.messages.fetch(msgId, { cache: false });
            } catch (err) {
              if (err && err.code === 10008) {
                deletedCount++;
                boundaryDeletedIds.add(String(msgId));
              }
            }
          }

          const resumeCursor = String(checkpoint.resumeBeforeId || '').trim();
          if (resumeCursor) {
            const continuationResult = await fetchAllMessages(channel.messages, requestPacer, {
              ...options,
              requestLabel: `history channel ${channel.name || channel.id} (${channel.id})`,
              startBeforeId: resumeCursor,
              shouldCancel,
              onBatchProgress: async ({ resumeBeforeId }) => {
                const progressCheckpoint = store.upsertCheckpoint(channel.id, {
                  ...checkpointPatchBase,
                  first10MessageIds: first10,
                  messageCount: Math.max(0, messageCount + scannedDeltaCount + continuationCount - deletedCount),
                  estimatedBytes: Math.max(0, estimatedBytes + scannedDeltaBytes + continuationBytes),
                  newestSeenId: scannedDeltaNewestSeenId || newestSeenId,
                  completed: false,
                  needsRetry: false,
                  lastError: null,
                  resumeBeforeId: resumeBeforeId || continuationResumeBeforeId || null,
                  deletedSweepCount: deletedCount,
                  last10ScannedIds
                });
                queueReadStateRecord(store, {
                  locationId: channel.id,
                  locationType: 'channel',
                  ...progressCheckpoint
                });
                await store.saveStateQueued();
              },
              onMessageScanned: (msg) => {
                continuationCount += 1;
                continuationBytes += estimateMessageSize(msg, { includeContent: options.includeContent });
                last10ScannedIds = recordLastScannedCandidate(last10ScannedIds, msg, 10);
                if (typeof options.onMessageScanned === 'function') {
                  options.onMessageScanned(msg);
                }
              }
            });
            continuationResumeBeforeId = continuationResult.exhausted
              ? null
              : (continuationResult.lastCursor || resumeCursor || null);
            continuationExhausted = Boolean(continuationResult.exhausted);
          } else {
            continuationExhausted = Boolean(foundPrevious || checkpoint.completed);
            continuationResumeBeforeId = null;
          }

          store.upsertCheckpoint(channel.id, {
            ...checkpointPatchBase,
            first10MessageIds: first10,
            messageCount: Math.max(0, messageCount + scannedDeltaCount + continuationCount - deletedCount),
            estimatedBytes: Math.max(0, estimatedBytes + scannedDeltaBytes + continuationBytes),
            newestSeenId: scannedDeltaNewestSeenId || newestSeenId,
            completed: continuationExhausted,
            needsRetry: false,
            lastError: null,
            resumeBeforeId: continuationResumeBeforeId,
            deletedSweepCount: deletedCount,
            last10ScannedIds
          });
          queueReadStateRecord(store, {
            locationId: channel.id,
            locationType: 'channel',
            ...checkpointPatchBase,
            first10MessageIds: first10,
            deletedSweepCount: deletedCount
          });
          await store.saveStateQueued();
        }
      } catch (err) {
        throw err;
      }
    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') throw error;
      channelErrors.push(`Channel history scan failed: ${error.message}`);
      const nextCheckpoint = store.upsertCheckpoint(channel.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: error.message,
        messageCount,
        estimatedBytes,
        newestSeenId,
        last10ScannedIds
      });
      queueReadStateRecord(store, {
        locationId: channel.id,
        locationType: 'channel',
        ...nextCheckpoint
      });
      await store.saveStateQueued();
    }
  }

  const threadReports = [];
  const threadCollection = threadMap.get(channel.id);
  const ignoredIds = options.ignoredIds || new Set();

  if (threadCollection?.size) {
    const sortedThreads = sortLocationsByResumeOldestFirst(
      [...threadCollection.values()].filter(
        (thread) => !ignoredIds.has(thread.id) && !ignoredIds.has(thread.parentId)
      ),
      store
    );

    const threadScanPlan = { full: 0, resumeOrAlreadyComplete: 0 };
    for (const thread of sortedThreads) {
      const rawThreadCheckpoint = store.getCheckpoint(thread.id) || {};
      const threadCheckpoint = typeof recoverCheckpointForLocation === 'function'
        ? await recoverCheckpointForLocation(store, rawThreadCheckpoint, {
          channelId: thread.id,
          parentId: thread.parentId || null
        })
        : rawThreadCheckpoint;
      if (requiresFullHistoryBackfill(threadCheckpoint)) {
        threadScanPlan.full += 1;
      } else {
        threadScanPlan.resumeOrAlreadyComplete += 1;
      }
    }

    if (sortedThreads.length > 0) {
      logger.info(
        `channel-threads #${channel.name || channel.id} (${channel.id}) planned threads=${sortedThreads.length} ` +
        `(full=${threadScanPlan.full}, incremental-or-complete=${threadScanPlan.resumeOrAlreadyComplete})`
      );
    }

    for (const thread of sortedThreads) {
      if (typeof options.onScanLocationChange === 'function') {
        options.onScanLocationChange('thread', {
          id: thread.id,
          name: thread.name,
          createdTimestamp: Number(thread.createdTimestamp || snowflakeToTimestampMs(thread.id) || Date.now())
        });
      }
      const threadReport = await scanThread(thread, requestPacer, options);
      threadReports.push(threadReport);
    }

    if (sortedThreads.length > 0) {
      const completedCount = threadReports.filter((report) => !(report?.errors || []).length).length;
      const erroredCount = Math.max(0, threadReports.length - completedCount);
      logger.info(
        `channel-threads #${channel.name || channel.id} (${channel.id}) finished threads=${threadReports.length} ` +
        `(ok=${completedCount}, errors=${erroredCount})`
      );
    }
  }

  return {
    ...toChannelDescriptor(channel),
    messageCount,
    estimatedBytes,
    newestSeenId,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    threads: threadReports,
    errors: channelErrors
  };
}

module.exports = {
  scanChannel
};
