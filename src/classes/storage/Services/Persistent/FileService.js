const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../../util/Helper');

async function loadPrimaryState(statePath) {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
  }
  throw new Error('state-not-found');
}

async function loadCheckpointsState(primaryParsed = {}, checkpointsPath, statePath) {
  const primary = primaryParsed && typeof primaryParsed === 'object'
    ? primaryParsed
    : {};

  const candidates = [checkpointsPath, statePath].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.checkpoints && typeof parsed.checkpoints === 'object') {
        return parsed.checkpoints;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && filePath === checkpointsPath) {
        return parsed;
      }
    } catch {
    }
  }

  return primary?.checkpoints && typeof primary.checkpoints === 'object'
    ? primary.checkpoints
    : {};
}

async function loadEmojiSyncState(primaryParsed = {}, emojiSyncPath, statePath) {
  const primary = primaryParsed && typeof primaryParsed === 'object'
    ? primaryParsed
    : {};
  const normalizedEmojiPath = String(emojiSyncPath || '').trim();
  const legacyEmojiPath = normalizedEmojiPath
    ? normalizedEmojiPath.replace(/emoji\\.json$/i, 'emoji_sync.json')
    : null;
  const candidates = [normalizedEmojiPath, legacyEmojiPath, statePath].filter(Boolean);

  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)) {
        return parsed;
      }
      if (parsed && typeof parsed === 'object' && parsed.emojiSync && typeof parsed.emojiSync === 'object') {
        return parsed.emojiSync;
      }
    } catch {
    }
  }

  return primary?.emojiSync || {};
}

async function saveCheckpointsState(checkpointsPath, checkpoints = {}) {
  if (!checkpointsPath) {
    return;
  }
  await Helper.writeJsonAtomic(checkpointsPath, checkpoints);
}

async function saveEmojiSyncState(emojiSyncPath, emojiSyncState = {}) {
  if (!emojiSyncPath) {
    return;
  }
  await Helper.writeJsonAtomic(emojiSyncPath, emojiSyncState);
}

async function savePrimaryState(statePath, state = {}) {
  const baseState = { ...state };
  delete baseState.checkpoints;
  delete baseState.statusMessage;
  delete baseState.emojiSync;
  try {
    const existing = await loadPrimaryState(statePath);
    if (existing && typeof existing === 'object') {
      if (baseState.guild == null && existing.guild && typeof existing.guild === 'object') {
        baseState.guild = existing.guild;
      }
      if (baseState.summary == null && existing.summary && typeof existing.summary === 'object') {
        baseState.summary = existing.summary;
      }
      if (baseState.metadata == null && existing.metadata && typeof existing.metadata === 'object') {
        baseState.metadata = existing.metadata;
      }
      if (baseState.errors == null && Array.isArray(existing.errors)) {
        baseState.errors = existing.errors;
      }
      if (baseState.channelsWithUpdates == null && Array.isArray(existing.channelsWithUpdates)) {
        baseState.channelsWithUpdates = existing.channelsWithUpdates;
      }
    }
  } catch {
  }
  await Helper.writeJsonAtomic(statePath, baseState);
}

async function maybeCreateSnapshot(options = {}) {
  const {
    enableSnapshots,
    snapshotDir,
    state,
    lastSnapshotAt = 0,
    snapshotIntervalMs,
    maxSnapshots,
    force = false
  } = options;

  if (!enableSnapshots) {
    return lastSnapshotAt;
  }

  const now = Date.now();
  if (!force && now - lastSnapshotAt < snapshotIntervalMs) {
    return lastSnapshotAt;
  }

  await fs.mkdir(snapshotDir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(snapshotDir, `scan-state-${stamp}.json`);
  await fs.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');

  try {
    const entries = (await fs.readdir(snapshotDir))
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => b.localeCompare(a));
    const stale = entries.slice(Math.max(1, Number(maxSnapshots || 1)));
    for (const name of stale) {
      await fs.unlink(path.join(snapshotDir, name));
    }
  } catch {
  }

  return now;
}

module.exports = {
  loadPrimaryState,
  loadCheckpointsState,
  loadEmojiSyncState,
  saveCheckpointsState,
  saveEmojiSyncState,
  savePrimaryState,
  maybeCreateSnapshot
};
