const { Helper } = require('../../../util/Helper');
const {
  loadCheckpointsState,
  loadEmojiSyncState,
  saveCheckpointsState,
  saveEmojiSyncState
} = require('../../storage/Services/Persistent/FileService');
const {
  normalizeEmojiSyncState,
  emojiSyncFootprint
} = require('../../storage/Services/Persistent/RuntimeStateService');
const {
  readFirstKnownScanStartMsFromLocationSnapshots
} = require('../../storage/Services/Message/SnapshotService');

function createFreshScanState() {
  return {
    version: 4,
    appVersion: null,
    lastRunStartedAt: null,
    lastRunUpdatedAt: null,
    lastRunFinishedAt: null,
    interrupted: false,
    counters: {
      totalStoredMessages: 0,
      retryPendingChannels: 0,
      retryPendingThreads: 0,
      threadEstimatedTotal: 0,
      threadEstimatedRemaining: 0,
      threadCountWithEstimate: 0
    }
  };
}

async function readScanState(checkpointsPath) {
  return loadCheckpointsState({}, checkpointsPath, checkpointsPath);
}

async function sumCheckpointMessageCounts(checkpointsPath) {
  const parsed = await Helper.readJsonIfExists(checkpointsPath);
  const checkpoints = parsed?.checkpoints && typeof parsed.checkpoints === 'object'
    ? parsed.checkpoints
    : (parsed && typeof parsed === 'object' ? parsed : {});
  let total = 0;
  for (const checkpoint of Object.values(checkpoints || {})) {
    total += Math.max(0, Number(checkpoint?.messageCount || 0));
  }
  return Math.max(0, total);
}

async function readPersistedStatusMessage(statePath) {
  const parsed = await Helper.readJsonIfExists(statePath);
  const channelId = String(parsed?.statusUpdaterChannelId || parsed?.statusChannelId || parsed?.statusMessage?.channelId || '').trim();
  const messageId = String(parsed?.statusUpdaterMessageId || parsed?.statusMessage?.messageId || '').trim();
  if (!channelId || !messageId) {
    return null;
  }

  return {
    channelId,
    messageId
  };
}

async function readPersistedEmojiSyncState(statePath, emojiSyncPath = null) {
  const parsed = await loadEmojiSyncState({}, emojiSyncPath, statePath);
  return normalizeEmojiSyncState(parsed || {});
}

async function writeEmojiSyncState(emojiSyncPath, emojiSync = {}) {
  const normalizedPath = String(emojiSyncPath || '').trim();
  if (!normalizedPath) {
    return;
  }

  await saveEmojiSyncState(normalizedPath, normalizeEmojiSyncState(emojiSync));
}

async function writeScanState(statePath, state) {
  await Helper.ensureParentDirectory(statePath);
  await Helper.writeJsonAtomic(statePath, state);
}

async function persistStatusMessageToState(statePath, statusMessage) {
  let nextState = await Helper.readJsonIfExists(statePath);

  if (!nextState) {
    nextState = createFreshScanState();
  }

  nextState.statusMessage = statusMessage && typeof statusMessage === 'object'
    ? {
        ...statusMessage,
        updatedAt: new Date().toISOString()
      }
    : null;
  nextState.lastRunUpdatedAt = new Date().toISOString();
  await writeScanState(statePath, nextState);
}

async function writeCheckpointsState(checkpointsPath, checkpoints = {}) {
  await saveCheckpointsState(checkpointsPath, checkpoints);
}

async function writeStrictResetBaselineArtifacts(statePath, checkpointsPath) {
  await writeScanState(statePath, createFreshScanState());
  await writeCheckpointsState(checkpointsPath, {});
}

async function ensureFreshResetBaselineState(statePath, checkpointsPath) {
  const parsed = await Helper.readJsonIfExists(statePath);

  const counters = parsed?.counters && typeof parsed.counters === 'object'
    ? parsed.counters
    : {};

  const checkpoints = await readScanState(checkpointsPath);
  const checkpointCount = Object.keys(checkpoints || {}).length;
  const totalStoredMessages = Math.max(0, Number(counters.totalStoredMessages || 0));
  const retryPendingChannels = Math.max(0, Number(counters.retryPendingChannels || 0));
  const retryPendingThreads = Math.max(0, Number(counters.retryPendingThreads || 0));
  const threadEstimatedTotal = Math.max(0, Number(counters.threadEstimatedTotal || 0));
  const threadEstimatedRemaining = Math.max(0, Number(counters.threadEstimatedRemaining || 0));
  const threadCountWithEstimate = Math.max(0, Number(counters.threadCountWithEstimate || 0));
  const interrupted = Boolean(parsed?.interrupted);
  const hasRunMarkers = Boolean(parsed?.lastRunStartedAt || parsed?.lastRunFinishedAt);

  const needsRewrite =
    !parsed ||
    checkpointCount > 0 ||
    totalStoredMessages > 0 ||
    retryPendingChannels > 0 ||
    retryPendingThreads > 0 ||
    threadEstimatedTotal > 0 ||
    threadEstimatedRemaining > 0 ||
    threadCountWithEstimate > 0 ||
    interrupted ||
    hasRunMarkers;

  if (needsRewrite) {
    await writeScanState(statePath, createFreshScanState());
  }
  await writeCheckpointsState(checkpointsPath, {});

  return {
    rewritten: needsRewrite,
    checkpointCount,
    totalStoredMessages
  };
}

async function readFirstKnownScanStartMs(statePath, messagesRootPath = null) {
  const candidates = [];
  const parsedState = await Helper.readJsonIfExists(statePath);
  const persistedStartedAtMs = Helper.parseIsoTimestampMs(parsedState?.lastRunStartedAt);
  if (persistedStartedAtMs != null) {
    candidates.push(persistedStartedAtMs);
  }

  if (messagesRootPath) {
    try {
      const locationSnapshotMs = await readFirstKnownScanStartMsFromLocationSnapshots(messagesRootPath);
      if (locationSnapshotMs != null) {
        candidates.push(locationSnapshotMs);
      }
    } catch {
    }
  }

  if (!candidates.length) {
    return null;
  }

  return Math.min(...candidates);
}

module.exports = {
  normalizeEmojiSyncState,
  emojiSyncFootprint,
  createFreshScanState,
  readScanState,
  sumCheckpointMessageCounts,
  readPersistedStatusMessage,
  readPersistedEmojiSyncState,
  writeEmojiSyncState,
  writeScanState,
  persistStatusMessageToState,
  writeCheckpointsState,
  writeStrictResetBaselineArtifacts,
  ensureFreshResetBaselineState,
  readFirstKnownScanStartMs
};
