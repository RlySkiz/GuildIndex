const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../../util/Helper');
const {
  resolveLocationDirectoryRelativePath
} = require('./PathService');

function normalizeIdList(values = [], limit = 10) {
  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const output = [];
  const seen = new Set();

  for (const value of Array.isArray(values) ? values : []) {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(normalized);
    if (output.length >= normalizedLimit) {
      break;
    }
  }

  return output;
}

function mergeTrackedIds(values = [], replacementIds = [], limit = 10) {
  return normalizeIdList([
    ...(Array.isArray(values) ? values : []),
    ...(Array.isArray(replacementIds) ? replacementIds : [])
  ], limit);
}

function mergeCheckpointWithSnapshotFallback(checkpoint = {}, snapshotCheckpoint = {}) {
  const baseCheckpoint = checkpoint && typeof checkpoint === 'object' ? checkpoint : {};
  const fallbackCheckpoint = snapshotCheckpoint && typeof snapshotCheckpoint === 'object'
    ? snapshotCheckpoint
    : {};
  if (!Object.keys(fallbackCheckpoint).length) {
    return { ...baseCheckpoint };
  }

  const nextCheckpoint = {
    ...fallbackCheckpoint,
    ...baseCheckpoint
  };

  const checkpointFirst10 = normalizeIdList(baseCheckpoint?.first10MessageIds || [], 10);
  const snapshotFirst10 = normalizeIdList(fallbackCheckpoint?.first10MessageIds || [], 10);
  if (!checkpointFirst10.length && snapshotFirst10.length) {
    nextCheckpoint.first10MessageIds = snapshotFirst10;
  }

  const checkpointLast10 = normalizeIdList(baseCheckpoint?.last10ScannedIds || [], 10);
  const snapshotLast10 = normalizeIdList(fallbackCheckpoint?.last10ScannedIds || [], 10);
  if (!checkpointLast10.length && snapshotLast10.length) {
    nextCheckpoint.last10ScannedIds = snapshotLast10;
  }

  if (!String(baseCheckpoint?.newestSeenId || '').trim() && String(fallbackCheckpoint?.newestSeenId || '').trim()) {
    nextCheckpoint.newestSeenId = fallbackCheckpoint.newestSeenId;
  }
  if (!String(baseCheckpoint?.resumeBeforeId || '').trim() && String(fallbackCheckpoint?.resumeBeforeId || '').trim()) {
    nextCheckpoint.resumeBeforeId = fallbackCheckpoint.resumeBeforeId;
  }
  if (Math.max(0, Number(baseCheckpoint?.messageCount || 0)) === 0 && Math.max(0, Number(fallbackCheckpoint?.messageCount || 0)) > 0) {
    nextCheckpoint.messageCount = Math.max(0, Number(fallbackCheckpoint.messageCount || 0));
  }
  if (Math.max(0, Number(baseCheckpoint?.estimatedBytes || 0)) === 0 && Math.max(0, Number(fallbackCheckpoint?.estimatedBytes || 0)) > 0) {
    nextCheckpoint.estimatedBytes = Math.max(0, Number(fallbackCheckpoint.estimatedBytes || 0));
  }
  if (!baseCheckpoint?.completed && fallbackCheckpoint?.completed) {
    nextCheckpoint.completed = true;
  }
  if (!baseCheckpoint?.needsRetry && fallbackCheckpoint?.needsRetry) {
    nextCheckpoint.needsRetry = true;
    nextCheckpoint.retryCount = Math.max(
      Number(baseCheckpoint?.retryCount || 0),
      Number(fallbackCheckpoint?.retryCount || 0)
    );
    if (!String(baseCheckpoint?.lastError || '').trim() && String(fallbackCheckpoint?.lastError || '').trim()) {
      nextCheckpoint.lastError = fallbackCheckpoint.lastError;
    }
  }
  if (Number(baseCheckpoint?.expectedTotalMessages || 0) <= 0 && Number(fallbackCheckpoint?.expectedTotalMessages || 0) > 0) {
    nextCheckpoint.expectedTotalMessages = Math.max(0, Number(fallbackCheckpoint.expectedTotalMessages || 0));
  }

  return nextCheckpoint;
}

function listsEqual(left = [], right = []) {
  const leftIds = normalizeIdList(left, 20);
  const rightIds = normalizeIdList(right, 20);
  if (leftIds.length !== rightIds.length) {
    return false;
  }

  for (let index = 0; index < leftIds.length; index += 1) {
    if (leftIds[index] !== rightIds[index]) {
      return false;
    }
  }

  return true;
}

function buildSnapshotProgressMilestones(checkpoint = {}) {
  const expectedTotalMessages = Math.max(0, Number(checkpoint?.expectedTotalMessages || 0));
  if (expectedTotalMessages > 0) {
    return [0.05, 0.10, 0.20, 0.35, 0.55, 0.80, 1.0].map((ratio) =>
      Math.max(1, Math.ceil(expectedTotalMessages * ratio))
    );
  }

  return [1, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
}

function crossesAnySnapshotMilestone(previousCount = 0, nextCount = 0, checkpoint = {}) {
  const previous = Math.max(0, Number(previousCount || 0));
  const next = Math.max(0, Number(nextCount || 0));
  if (next <= previous) {
    return false;
  }

  return buildSnapshotProgressMilestones(checkpoint).some((milestone) => previous < milestone && next >= milestone);
}

function shouldPersistLocationSnapshotCheckpoint(current = null, next = null) {
  if (!next || typeof next !== 'object') {
    return false;
  }

  const previous = current && typeof current === 'object' ? current : {};
  const previousMessageCount = Math.max(0, Number(previous?.messageCount || 0));
  const nextMessageCount = Math.max(0, Number(next?.messageCount || 0));

  if (Boolean(next?.completed) && !Boolean(previous?.completed)) {
    return true;
  }

  if (Boolean(next?.needsRetry) && (
    !Boolean(previous?.needsRetry) ||
    Number(next?.retryCount || 0) !== Number(previous?.retryCount || 0) ||
    String(next?.lastError || '').trim() !== String(previous?.lastError || '').trim()
  )) {
    return true;
  }

  if (!listsEqual(previous?.first10MessageIds, next?.first10MessageIds) && normalizeIdList(next?.first10MessageIds || [], 10).length > 0) {
    return true;
  }

  if (!listsEqual(previous?.last10ScannedIds, next?.last10ScannedIds) && normalizeIdList(next?.last10ScannedIds || [], 10).length > 0) {
    return true;
  }

  if (crossesAnySnapshotMilestone(previousMessageCount, nextMessageCount, next)) {
    return true;
  }

  return false;
}

function resolveLocationSnapshotFile(messagesRootPath, record = {}) {
  const root = String(messagesRootPath || '').trim();
  if (!root) {
    throw new Error('messagesRootPath is required');
  }

  const relativeDir = resolveLocationDirectoryRelativePath(record);
  if (!relativeDir) {
    throw new Error('location snapshot path requires channelId or parentId');
  }

  return path.join(root, relativeDir, 'snapshot.json');
}

async function readLocationSnapshot(messagesRootPath, record = {}) {
  const snapshotFile = resolveLocationSnapshotFile(messagesRootPath, record);
  const parsed = await Helper.readJsonIfExists(snapshotFile);
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  return parsed;
}

function createCheckpointSnapshotEntry(checkpoint = {}, state = {}, stamp = null) {
  return {
    at: String(stamp || new Date().toISOString()),
    completed: Boolean(checkpoint?.completed),
    resumeBeforeId: String(checkpoint?.resumeBeforeId || '').trim() || null,
    messageCount: Math.max(0, Number(checkpoint?.messageCount || 0)),
    estimatedBytes: Math.max(0, Number(checkpoint?.estimatedBytes || 0)),
    newestSeenId: String(checkpoint?.newestSeenId || '').trim() || null,
    needsRetry: Boolean(checkpoint?.needsRetry),
    retryCount: Math.max(0, Number(checkpoint?.retryCount || 0)),
    lastError: String(checkpoint?.lastError || '').trim() || null,
    expectedTotalMessages: Number.isFinite(Number(checkpoint?.expectedTotalMessages))
      ? Math.max(0, Number(checkpoint.expectedTotalMessages))
      : null,
    deletedSweepCount: Math.max(0, Number(checkpoint?.deletedSweepCount || 0)),
    last10ScannedIds: normalizeIdList(checkpoint?.last10ScannedIds || [], 10),
    lastRunStartedAt: String(state?.lastRunStartedAt || '').trim() || null,
    lastRunUpdatedAt: String(state?.lastRunUpdatedAt || '').trim() || null,
    lastRunFinishedAt: String(state?.lastRunFinishedAt || '').trim() || null,
    interrupted: Boolean(state?.interrupted),
    appVersion: String(state?.appVersion || '').trim() || null
  };
}

function buildLocationSnapshotDocument(existing = {}, checkpoint = {}, state = {}, stamp = null) {
  const checkpointsByTime =
    existing?.checkpointsByTime && typeof existing.checkpointsByTime === 'object' && !Array.isArray(existing.checkpointsByTime)
      ? { ...existing.checkpointsByTime }
      : {};
  const normalizedStamp = String(stamp || state?.lastRunUpdatedAt || new Date().toISOString());

  checkpointsByTime[normalizedStamp] = createCheckpointSnapshotEntry(checkpoint, state, normalizedStamp);

  const sortedStamps = Object.keys(checkpointsByTime).sort((a, b) => a.localeCompare(b));
  const maxSnapshots = Math.max(1, Number(state?.maxLocationSnapshots || 48));
  const staleStamps = sortedStamps.slice(0, Math.max(0, sortedStamps.length - maxSnapshots));
  for (const staleStamp of staleStamps) {
    delete checkpointsByTime[staleStamp];
  }

  const firstKnownRunStartedAt = String(existing?.firstKnownRunStartedAt || state?.lastRunStartedAt || '').trim() || null;

  return {
    version: 1,
    locationId: String(checkpoint?.id || existing?.locationId || '').trim() || null,
    parentId: String(checkpoint?.parentId || existing?.parentId || '').trim() || null,
    type: String(checkpoint?.type || existing?.type || '').trim() || null,
    name: String(checkpoint?.name || existing?.name || '').trim() || null,
    messageShardPath: String(checkpoint?.messageShardPath || existing?.messageShardPath || '').trim() || null,
    first10MessageIds: normalizeIdList(checkpoint?.first10MessageIds || existing?.first10MessageIds || [], 10),
    firstKnownRunStartedAt,
    lastRunStartedAt: String(state?.lastRunStartedAt || existing?.lastRunStartedAt || '').trim() || null,
    lastRunUpdatedAt: String(state?.lastRunUpdatedAt || existing?.lastRunUpdatedAt || '').trim() || null,
    lastRunFinishedAt: String(state?.lastRunFinishedAt || existing?.lastRunFinishedAt || '').trim() || null,
    checkpointsByTime
  };
}

async function persistLocationCheckpointSnapshots(messagesRootPath, checkpoints = {}, state = {}, options = {}) {
  const snapshotStamp = String(options.snapshotStamp || state?.lastRunUpdatedAt || new Date().toISOString());
  const maxLocationSnapshots = Math.max(1, Number(options.maxSnapshots || 48));
  const nextState = {
    ...state,
    maxLocationSnapshots
  };

  for (const checkpoint of Object.values(checkpoints || {})) {
    if (!checkpoint || typeof checkpoint !== 'object') {
      continue;
    }

    const locationId = String(checkpoint?.id || '').trim();
    if (!locationId) {
      continue;
    }

    const snapshotFile = resolveLocationSnapshotFile(messagesRootPath, {
      channelId: locationId,
      parentId: checkpoint?.parentId || null
    });
    const existing = await Helper.readJsonIfExists(snapshotFile);
    const nextDocument = buildLocationSnapshotDocument(existing, checkpoint, nextState, snapshotStamp);
    await Helper.ensureParentDirectory(snapshotFile);
    await Helper.writeJsonAtomic(snapshotFile, nextDocument);
  }
}

async function listLocationSnapshotFiles(messagesRootPath) {
  const root = String(messagesRootPath || '').trim();
  if (!root) {
    return [];
  }

  const files = [];

  async function walk(dirPath) {
    let entries = [];
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const absolutePath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (entry.isFile() && entry.name === 'snapshot.json') {
        files.push(absolutePath);
      }
    }
  }

  await walk(root);
  return files;
}

function listCheckpointSnapshotEntries(snapshot = {}, options = {}) {
  const checkpointsByTime =
    snapshot?.checkpointsByTime && typeof snapshot.checkpointsByTime === 'object' && !Array.isArray(snapshot.checkpointsByTime)
      ? snapshot.checkpointsByTime
      : {};
  const sortOldestFirst = options.oldestFirst !== false;
  const stamps = Object.keys(checkpointsByTime).sort((a, b) =>
    sortOldestFirst ? a.localeCompare(b) : b.localeCompare(a)
  );

  return stamps
    .map((stamp) => {
      const checkpoint = checkpointsByTime[stamp];
      if (!checkpoint || typeof checkpoint !== 'object') {
        return null;
      }

      return {
        at: String(stamp || '').trim() || null,
        ...checkpoint,
        last10ScannedIds: normalizeIdList(checkpoint?.last10ScannedIds || [], 10)
      };
    })
    .filter(Boolean);
}

function pickNewestPresentValue(entries = [], projectValue = null, isPresent = null) {
  if (typeof projectValue !== 'function') {
    return null;
  }

  const present = typeof isPresent === 'function'
    ? isPresent
    : (value) => Boolean(value);

  for (const entry of Array.isArray(entries) ? entries : []) {
    const value = projectValue(entry);
    if (present(value, entry)) {
      return value;
    }
  }

  return null;
}

function extractLatestCheckpointEntryFromLocationSnapshot(snapshot = {}) {
  const checkpointsByTime =
    snapshot?.checkpointsByTime && typeof snapshot.checkpointsByTime === 'object' && !Array.isArray(snapshot.checkpointsByTime)
      ? snapshot.checkpointsByTime
      : {};
  const latestStamp = Object.keys(checkpointsByTime).sort((a, b) => b.localeCompare(a))[0];
  if (!latestStamp) {
    return null;
  }

  const latest = checkpointsByTime[latestStamp];
  if (!latest || typeof latest !== 'object') {
    return null;
  }

  const locationId = String(snapshot?.locationId || '').trim();
  if (!locationId) {
    return null;
  }

  return {
    locationId,
    latestStamp,
    latest
  };
}

function extractLatestCheckpointFromLocationSnapshot(snapshot = {}) {
  const latestEntry = extractLatestCheckpointEntryFromLocationSnapshot(snapshot);
  if (!latestEntry) {
    return null;
  }

  const {
    locationId,
    latestStamp,
    latest
  } = latestEntry;
  const entries = listCheckpointSnapshotEntries(snapshot, { oldestFirst: false });
  const latestLast10ScannedIds = normalizeIdList(latest?.last10ScannedIds || [], 10);

  const nextCheckpoint = {
    id: locationId,
    type: String(snapshot?.type || '').trim() || null,
    name: String(snapshot?.name || '').trim() || null,
    parentId: String(snapshot?.parentId || '').trim() || null,
    messageShardPath: String(snapshot?.messageShardPath || '').trim() || null,
    first10MessageIds: normalizeIdList(snapshot?.first10MessageIds || [], 10),
    last10ScannedIds: latestLast10ScannedIds,
    completed: Boolean(latest?.completed),
    resumeBeforeId: String(latest?.resumeBeforeId || '').trim() || null,
    messageCount: Math.max(0, Number(latest?.messageCount || 0)),
    estimatedBytes: Math.max(0, Number(latest?.estimatedBytes || 0)),
    newestSeenId: String(latest?.newestSeenId || '').trim() || null,
    needsRetry: Boolean(latest?.needsRetry),
    retryCount: Math.max(0, Number(latest?.retryCount || 0)),
    lastError: String(latest?.lastError || '').trim() || null,
    expectedTotalMessages: Number.isFinite(Number(latest?.expectedTotalMessages))
      ? Math.max(0, Number(latest.expectedTotalMessages))
      : null,
    deletedSweepCount: Math.max(0, Number(latest?.deletedSweepCount || 0)),
    updatedAt: String(latest?.at || latestStamp || '').trim() || null,
    snapshotAt: String(latestStamp || '').trim() || null,
    snapshotFirstKnownRunStartedAt: String(snapshot?.firstKnownRunStartedAt || '').trim() || null
  };

  if (!nextCheckpoint.last10ScannedIds.length) {
    nextCheckpoint.last10ScannedIds =
      pickNewestPresentValue(
        entries,
        (entry) => normalizeIdList(entry?.last10ScannedIds || [], 10),
        (value) => Array.isArray(value) && value.length > 0
      ) || [];
  }
  if (!nextCheckpoint.resumeBeforeId) {
    nextCheckpoint.resumeBeforeId =
      pickNewestPresentValue(
        entries,
        (entry) => String(entry?.resumeBeforeId || '').trim() || null,
        Boolean
      ) || null;
  }
  if (nextCheckpoint.messageCount <= 0) {
    nextCheckpoint.messageCount =
      pickNewestPresentValue(
        entries,
        (entry) => Math.max(0, Number(entry?.messageCount || 0)),
        (value) => Number(value) > 0
      ) || 0;
  }
  if (nextCheckpoint.estimatedBytes <= 0) {
    nextCheckpoint.estimatedBytes =
      pickNewestPresentValue(
        entries,
        (entry) => Math.max(0, Number(entry?.estimatedBytes || 0)),
        (value) => Number(value) > 0
      ) || 0;
  }
  if (!nextCheckpoint.newestSeenId) {
    nextCheckpoint.newestSeenId =
      pickNewestPresentValue(
        entries,
        (entry) => String(entry?.newestSeenId || '').trim() || null,
        Boolean
      ) || null;
  }
  if (Number(nextCheckpoint.expectedTotalMessages || 0) <= 0) {
    nextCheckpoint.expectedTotalMessages =
      pickNewestPresentValue(
        entries,
        (entry) => {
          const value = Number(entry?.expectedTotalMessages);
          return Number.isFinite(value) ? Math.max(0, value) : null;
        },
        (value) => Number(value) > 0
      ) || null;
  }
  if (nextCheckpoint.deletedSweepCount <= 0) {
    nextCheckpoint.deletedSweepCount =
      pickNewestPresentValue(
        entries,
        (entry) => Math.max(0, Number(entry?.deletedSweepCount || 0)),
        (value) => Number(value) > 0
      ) || 0;
  }
  if (nextCheckpoint.needsRetry) {
    if (nextCheckpoint.retryCount <= 0) {
      nextCheckpoint.retryCount =
        pickNewestPresentValue(
          entries,
          (entry) => Boolean(entry?.needsRetry)
            ? Math.max(0, Number(entry?.retryCount || 0))
            : 0,
          (value) => Number(value) > 0
        ) || 0;
    }
    if (!nextCheckpoint.lastError) {
      nextCheckpoint.lastError =
        pickNewestPresentValue(
          entries,
          (entry) => Boolean(entry?.needsRetry)
            ? String(entry?.lastError || '').trim() || null
            : null,
          Boolean
        ) || null;
    }
  }

  return nextCheckpoint;
}

async function findLocationSnapshotFallbackBoundary(messagesRootPath, record = {}, probeMessageId, options = {}) {
  if (typeof probeMessageId !== 'function') {
    return {
      anchorId: null,
      boundaryIds: [],
      source: 'snapshot-last10',
      snapshotAt: null
    };
  }

  const snapshot = await readLocationSnapshot(messagesRootPath, record);
  if (!snapshot) {
    return {
      anchorId: null,
      boundaryIds: [],
      source: 'snapshot-last10',
      snapshotAt: null
    };
  }

  const entries = listCheckpointSnapshotEntries(snapshot, {
    oldestFirst: options.oldestFirst !== false
  });

  for (const entry of entries) {
    const resolvedIds = [];
    for (const messageId of normalizeIdList(entry?.last10ScannedIds || [], 10)) {
      const exists = await probeMessageId(messageId, {
        checkpointAt: entry?.at || null,
        source: 'snapshot-last10'
      });
      if (exists) {
        resolvedIds.push(messageId);
      }
    }

    if (resolvedIds.length > 0) {
      return {
        anchorId: resolvedIds[0],
        boundaryIds: resolvedIds,
        source: 'snapshot-last10',
        snapshotAt: String(entry?.at || '').trim() || null
      };
    }
  }

  return {
    anchorId: null,
    boundaryIds: [],
    source: 'snapshot-last10',
    snapshotAt: null
  };
}

async function repairLocationSnapshotTrackedIds(messagesRootPath, record = {}, deletedId = '', options = {}) {
  const normalizedDeletedId = String(deletedId || '').trim();
  const replacementIds = normalizeIdList(options.replacementIds || [], 10);
  if (!normalizedDeletedId) {
    return {
      updated: false,
      removedTopLevel: 0,
      removedCheckpointEntries: 0
    };
  }

  const snapshotFile = resolveLocationSnapshotFile(messagesRootPath, record);
  const existing = await Helper.readJsonIfExists(snapshotFile);
  if (!existing || typeof existing !== 'object') {
    return {
      updated: false,
      removedTopLevel: 0,
      removedCheckpointEntries: 0
    };
  }

  const nextFirst10MessageIds = mergeTrackedIds(
    (Array.isArray(existing?.first10MessageIds) ? existing.first10MessageIds : []).filter(
      (value) => String(value || '').trim() !== normalizedDeletedId
    ),
    replacementIds,
    10
  );

  let removedCheckpointEntries = 0;
  const checkpointsByTime =
    existing?.checkpointsByTime && typeof existing.checkpointsByTime === 'object' && !Array.isArray(existing.checkpointsByTime)
      ? existing.checkpointsByTime
      : {};
  const nextCheckpointsByTime = {};

  for (const [stamp, checkpoint] of Object.entries(checkpointsByTime)) {
    const nextLast10ScannedIds = mergeTrackedIds(
      (Array.isArray(checkpoint?.last10ScannedIds) ? checkpoint.last10ScannedIds : []).filter(
        (value) => String(value || '').trim() !== normalizedDeletedId
      ),
      replacementIds,
      10
    );
    removedCheckpointEntries += Math.max(
      0,
      (Array.isArray(checkpoint?.last10ScannedIds) ? checkpoint.last10ScannedIds.length : 0) - nextLast10ScannedIds.length
    );
    nextCheckpointsByTime[stamp] = {
      ...checkpoint,
      last10ScannedIds: nextLast10ScannedIds
    };
  }

  const removedTopLevel = Math.max(
    0,
    (Array.isArray(existing?.first10MessageIds) ? existing.first10MessageIds.length : 0) - nextFirst10MessageIds.length
  );

  if (removedTopLevel <= 0 && removedCheckpointEntries <= 0) {
    return {
      updated: false,
      removedTopLevel,
      removedCheckpointEntries
    };
  }

  await Helper.writeJsonAtomic(snapshotFile, {
    ...existing,
    first10MessageIds: nextFirst10MessageIds,
    checkpointsByTime: nextCheckpointsByTime
  });

  return {
    updated: true,
    removedTopLevel,
    removedCheckpointEntries
  };
}

async function collectLatestCheckpointSnapshots(messagesRootPath) {
  const files = await listLocationSnapshotFiles(messagesRootPath);
  const checkpoints = {};
  const startedAtCandidates = [];

  for (const filePath of files) {
    const parsed = await Helper.readJsonIfExists(filePath);
    if (!parsed || typeof parsed !== 'object') {
      continue;
    }

    const latestCheckpoint = extractLatestCheckpointFromLocationSnapshot(parsed);
    if (!latestCheckpoint?.id) {
      continue;
    }

    checkpoints[latestCheckpoint.id] = latestCheckpoint;
    const firstKnownMs = Helper.parseIsoTimestampMs(parsed?.firstKnownRunStartedAt);
    if (firstKnownMs != null) {
      startedAtCandidates.push(firstKnownMs);
    }
  }

  return {
    checkpoints,
    firstKnownRunStartedAtMs: startedAtCandidates.length ? Math.min(...startedAtCandidates) : null
  };
}

async function readFirstKnownScanStartMsFromLocationSnapshots(messagesRootPath) {
  const result = await collectLatestCheckpointSnapshots(messagesRootPath);
  return result.firstKnownRunStartedAtMs;
}

module.exports = {
  normalizeIdList,
  mergeCheckpointWithSnapshotFallback,
  shouldPersistLocationSnapshotCheckpoint,
  resolveLocationSnapshotFile,
  readLocationSnapshot,
  persistLocationCheckpointSnapshots,
  listLocationSnapshotFiles,
  listCheckpointSnapshotEntries,
  findLocationSnapshotFallbackBoundary,
  repairLocationSnapshotTrackedIds,
  extractLatestCheckpointEntryFromLocationSnapshot,
  extractLatestCheckpointFromLocationSnapshot,
  collectLatestCheckpointSnapshots,
  readFirstKnownScanStartMsFromLocationSnapshots
};
