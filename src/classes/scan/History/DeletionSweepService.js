const {
  repairLocationSnapshotTrackedIds
} = require('../../storage/Services/Message/SnapshotService');
const {
  buildFixedDeletionSweepThreshold
} = require('../Flow/BoundaryService');

function removeTrackedDeletedId(values = [], deletedId = '') {
  const normalizedDeletedId = String(deletedId || '').trim();
  if (!normalizedDeletedId) {
    return Array.isArray(values) ? values : [];
  }

  return (Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim())
    .filter((value) => value && value !== normalizedDeletedId);
}

function mergeTrackedIds(values = [], replacementIds = [], limit = 10) {
  const output = [];
  const seen = new Set();
  for (const value of [...(Array.isArray(values) ? values : []), ...(Array.isArray(replacementIds) ? replacementIds : [])]) {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(normalized);
    if (output.length >= limit) {
      break;
    }
  }

  return output;
}

async function runQuickDeletionSweepForLocation(
  locationRef,
  locationId,
  recentRecordsByLocation,
  store,
  parentId = null,
  options = {}
) {
  const records = Array.isArray(recentRecordsByLocation?.get?.(String(locationId || '').trim()))
    ? recentRecordsByLocation.get(String(locationId || '').trim())
    : [];
  const threshold = buildFixedDeletionSweepThreshold(records.length);
  if (threshold.maxChecks <= 0) {
    return {
      checked: 0,
      deleted: 0
    };
  }

  const messagesRootPath = String(options.messagesRootPath || '').trim();

  let checked = 0;
  let deleted = 0;
  let existsStreak = 0;
  const survivingRecentIds = [];
  for (const record of records) {
    if (checked >= threshold.maxChecks) {
      break;
    }

    const messageId = String(record?.id || '').trim();
    if (!messageId) {
      continue;
    }

    checked += 1;
    try {
      await locationRef.messages.fetch(messageId, { cache: false });
      existsStreak += 1;
      if (!survivingRecentIds.includes(messageId)) {
        survivingRecentIds.push(messageId);
        if (survivingRecentIds.length > 10) {
          survivingRecentIds.length = 10;
        }
      }
    } catch (error) {
      const code = Number(error?.code || error?.rawError?.code || 0);
      if (code === 10008 || code === 10003) {
        deleted += 1;
        existsStreak = 0;
        const replacementIds = survivingRecentIds.slice(0, 10);
        if (store && typeof store.getCheckpoint === 'function' && typeof store.upsertCheckpoint === 'function') {
          const checkpoint = store.getCheckpoint(String(locationId || '').trim()) || {};
          const nextFirst10MessageIds = mergeTrackedIds(
            removeTrackedDeletedId(checkpoint?.first10MessageIds, messageId),
            replacementIds,
            10
          );
          const nextLast10ScannedIds = mergeTrackedIds(
            removeTrackedDeletedId(checkpoint?.last10ScannedIds, messageId),
            replacementIds,
            10
          );
          store.upsertCheckpoint(String(locationId || '').trim(), {
            id: String(locationId || '').trim(),
            type: checkpoint?.type || (parentId ? 'thread' : 'channel'),
            name: checkpoint?.name || `${parentId ? 'thread' : 'channel'}-${locationId}`,
            parentId: checkpoint?.parentId ?? (String(parentId || '').trim() || null),
            first10MessageIds: nextFirst10MessageIds,
            last10ScannedIds: nextLast10ScannedIds
          });
        }
        if (messagesRootPath) {
          try {
            await repairLocationSnapshotTrackedIds(messagesRootPath, {
              channelId: String(locationId || '').trim(),
              parentId: String(parentId || '').trim() || null
            }, messageId, {
              replacementIds
            });
          } catch {
          }
        }
        if (store && typeof store.queueMessage === 'function') {
          store.queueMessage({
            recordType: 'message-delete',
            at: new Date().toISOString(),
            id: messageId,
            channelId: String(locationId || '').trim(),
            parentId: String(parentId || '').trim() || null,
            source: 'startup-delta-boundary-sweep'
          });
        }
      } else {
        existsStreak += 1;
      }
    }

    if (checked >= threshold.minChecksBeforeStop && existsStreak >= threshold.existsStreakStop) {
      break;
    }
  }

  return {
    checked,
    deleted
  };
}

module.exports = {
  runQuickDeletionSweepForLocation
};
