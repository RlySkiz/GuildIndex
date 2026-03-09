const fs = require('fs/promises');
const path = require('path');
const {
  createDefaultState,
  recomputeDerivedCountersFromCheckpoints
} = require('./StateService');

async function ensurePersistentStoreDirectories(options = {}) {
  const {
    statePath,
    checkpointsPath,
    emojiSyncPath,
    messagesRootPath,
    enableSnapshots,
    snapshotDir
  } = options;

  await fs.mkdir(path.dirname(statePath), { recursive: true });
  if (checkpointsPath) {
    await fs.mkdir(path.dirname(checkpointsPath), { recursive: true });
  }
  if (emojiSyncPath) {
    await fs.mkdir(path.dirname(emojiSyncPath), { recursive: true });
  }
  if (messagesRootPath) {
    await fs.mkdir(messagesRootPath, { recursive: true });
  }
  if (enableSnapshots) {
    await fs.mkdir(snapshotDir, { recursive: true });
  }
}

function buildHydratedPersistentState(parsed = {}, checkpoints = {}, emojiSync = {}) {
  const nextState = {
    ...createDefaultState(),
    ...parsed,
    checkpoints,
    emojiSync: {
      ...createDefaultState().emojiSync,
      ...emojiSync
    }
  };
  nextState.counters = recomputeDerivedCountersFromCheckpoints(nextState);
  return nextState;
}

async function tryRestoreFromLatestSnapshot(options = {}) {
  const {
    enableSnapshots,
    snapshotDir
  } = options;

  if (!enableSnapshots) {
    return null;
  }

  try {
    const entries = await fs.readdir(snapshotDir);
    const snapshotFiles = entries
      .filter((name) => name.endsWith('.json'))
      .sort((a, b) => b.localeCompare(a));

    for (const fileName of snapshotFiles) {
      try {
        const raw = await fs.readFile(path.join(snapshotDir, fileName), 'utf8');
        const parsed = JSON.parse(raw);
        const checkpoints =
          parsed?.checkpoints && typeof parsed.checkpoints === 'object'
            ? parsed.checkpoints
            : {};
        return buildHydratedPersistentState(parsed, checkpoints, parsed?.emojiSync || {});
      } catch {
      }
    }
  } catch {
  }

  return null;
}

module.exports = {
  ensurePersistentStoreDirectories,
  buildHydratedPersistentState,
  tryRestoreFromLatestSnapshot
};
