const { Helper } = require('../../../../util/Helper');
const {
  createDefaultState,
  recomputeDerivedCountersFromCheckpoints
} = require('./StateService');
const {
  collectLatestCheckpointSnapshots
} = require('../Message/SnapshotService');

async function ensurePersistentStoreDirectories(options = {}) {
  const {
    statePath,
    checkpointsPath,
    emojiSyncPath,
    messagesRootPath
  } = options;

  await Helper.ensureParentDirectory(statePath);
  if (checkpointsPath) {
    await Helper.ensureParentDirectory(checkpointsPath);
  }
  if (emojiSyncPath) {
    await Helper.ensureParentDirectory(emojiSyncPath);
  }
  if (messagesRootPath) {
    await Helper.ensureDirectory(messagesRootPath);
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
    messagesRootPath
  } = options;

  if (!enableSnapshots) {
    return null;
  }

  const locationSnapshotRestore = await collectLatestCheckpointSnapshots(messagesRootPath);
  if (Object.keys(locationSnapshotRestore?.checkpoints || {}).length > 0) {
    const nextState = buildHydratedPersistentState(
      {
        ...createDefaultState(),
        lastRunStartedAt: locationSnapshotRestore.firstKnownRunStartedAtMs
          ? new Date(locationSnapshotRestore.firstKnownRunStartedAtMs).toISOString()
          : null
      },
      locationSnapshotRestore.checkpoints,
      {}
    );
    return nextState;
  }

  return null;
}

module.exports = {
  ensurePersistentStoreDirectories,
  buildHydratedPersistentState,
  tryRestoreFromLatestSnapshot
};
