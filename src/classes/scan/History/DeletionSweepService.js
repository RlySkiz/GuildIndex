const {
  buildFixedDeletionSweepThreshold
} = require('../Flow/BoundaryService');

async function runQuickDeletionSweepForLocation(locationRef, locationId, recentRecordsByLocation, store, parentId = null) {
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

  let checked = 0;
  let deleted = 0;
  let existsStreak = 0;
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
    } catch (error) {
      const code = Number(error?.code || error?.rawError?.code || 0);
      if (code === 10008 || code === 10003) {
        deleted += 1;
        existsStreak = 0;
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
