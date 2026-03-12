const { Helper } = require('../../../../util/Helper');

async function readFirstMatchingJson(candidates = [], match = null, select = null) {
  for (const filePath of candidates) {
    const parsed = await Helper.readJsonIfExists(filePath);
    if (!parsed || typeof parsed !== 'object') {
      continue;
    }
    if (typeof match === 'function' && !match(parsed, filePath)) {
      continue;
    }
    return typeof select === 'function' ? select(parsed, filePath) : parsed;
  }
  return null;
}

async function loadPrimaryState(statePath) {
  const parsed = await Helper.readJsonIfExists(statePath);
  if (parsed && typeof parsed === 'object') {
    return parsed;
  }
  throw new Error('state-not-found');
}

async function loadCheckpointsState(primaryParsed = {}, checkpointsPath, statePath) {
  const primary = primaryParsed && typeof primaryParsed === 'object'
    ? primaryParsed
    : {};

  const candidates = [checkpointsPath, statePath].filter(Boolean);
  const resolved = await readFirstMatchingJson(
    candidates,
    (parsed, filePath) => (
      (parsed.checkpoints && typeof parsed.checkpoints === 'object') ||
      (filePath === checkpointsPath && !Array.isArray(parsed))
    ),
    (parsed, filePath) => (
      parsed.checkpoints && typeof parsed.checkpoints === 'object'
        ? parsed.checkpoints
        : (filePath === checkpointsPath ? parsed : null)
    )
  );
  if (resolved && typeof resolved === 'object') {
    return resolved;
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
  const resolved = await readFirstMatchingJson(
    candidates,
    (parsed) => (
      (parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)) ||
      (parsed.emojiSync && typeof parsed.emojiSync === 'object')
    ),
    (parsed) => (
      parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)
        ? parsed
        : (parsed.emojiSync || null)
    )
  );
  if (resolved && typeof resolved === 'object') {
    return resolved;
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

module.exports = {
  loadPrimaryState,
  loadCheckpointsState,
  loadEmojiSyncState,
  saveCheckpointsState,
  saveEmojiSyncState,
  savePrimaryState
};
