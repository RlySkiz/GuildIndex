const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../util/Helper');
const {
  normalizeEmojiSyncState,
  emojiSyncFootprint
} = require('../../storage/Services/Persistent/RuntimeStateService');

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
  const parsed = await Helper.readJsonIfExists(checkpointsPath);
  if (!parsed || typeof parsed !== 'object') {
    return {};
  }
  if (parsed.checkpoints && typeof parsed.checkpoints === 'object') {
    return parsed.checkpoints;
  }
  return parsed;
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
  const normalizedEmojiPath = String(emojiSyncPath || '').trim();
  const legacyEmojiPath = normalizedEmojiPath
    ? normalizedEmojiPath.replace(/emoji\.json$/i, 'emoji_sync.json')
    : null;
  const candidates = [normalizedEmojiPath, legacyEmojiPath, statePath].filter(Boolean);
  for (const filePath of candidates) {
    const parsed = await Helper.readJsonIfExists(filePath);
    if (parsed && typeof parsed === 'object' && parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)) {
      return normalizeEmojiSyncState(parsed);
    }
    if (parsed && typeof parsed === 'object' && parsed.emojiSync && typeof parsed.emojiSync === 'object') {
      return normalizeEmojiSyncState(parsed.emojiSync || {});
    }
  }

  return normalizeEmojiSyncState({});
}

async function writeEmojiSyncState(emojiSyncPath, emojiSync = {}) {
  const normalizedPath = String(emojiSyncPath || '').trim();
  if (!normalizedPath) {
    return;
  }

  await fs.mkdir(path.dirname(normalizedPath), { recursive: true });
  await Helper.writeJsonAtomic(normalizedPath, normalizeEmojiSyncState(emojiSync));
}

async function writeScanState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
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
  await fs.mkdir(path.dirname(checkpointsPath), { recursive: true });
  await Helper.writeJsonAtomic(checkpointsPath, checkpoints);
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

async function readFirstKnownScanStartMs(statePath, snapshotDirPath = null) {
  const candidates = [];

  const collectFromRaw = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      const ms = Helper.parseIsoTimestampMs(parsed?.lastRunStartedAt);
      if (ms != null) {
        candidates.push(ms);
      }
    } catch {
    }
  };

  try {
    const raw = await fs.readFile(statePath, 'utf8');
    collectFromRaw(raw);
  } catch {
  }

  const snapshotDir = String(snapshotDirPath || '').trim() || `${statePath}.snapshots`;
  try {
    const entries = await fs.readdir(snapshotDir);
    const snapshotFiles = entries.filter((name) => name.endsWith('.json'));
    for (const name of snapshotFiles) {
      try {
        const raw = await fs.readFile(path.join(snapshotDir, name), 'utf8');
        collectFromRaw(raw);
      } catch {
      }
    }
  } catch {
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
