const fs = require('fs/promises');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  PermissionsBitField
} = require('discord.js');
const storage = require('./classes/storage/Storage');
const { DebugLogger } = require('./util/DebugLogger');
const { Helper } = require('./util/Helper');
const { buildStatusContent } = require('./classes/scan/Status/buildStatusContent');
const { createServiceHub } = require('./classes/scan/Bootstrap/ServiceHub');
const { createSessionServices } = require('./classes/scan/Bootstrap/SessionServices');
const { createRunStateService } = require('./classes/scan/Bootstrap/RunStateService');
const { runScanPhases } = require('./classes/scan/Bootstrap/RunScanPhasesService');

const {
  flow,
  emoji,
  files,
  RequestPacer,
  runtimeBootstrapService,
  sessionShared,
  phaseShared,
} = createServiceHub();

async function runGuildScan(config) {
  const {
    ownsClient,
    client,
    startedAtMs,
    startedAt,
    globalErrors,
    scanLogger,
    rateLimitEvents,
    store,
    shouldCancelScan,
    getCancellationRequested,
    getCancelled,
    markCancellationRequested,
    removeSignalListeners
  } = await flow.createScanExecutionContext(config, {
    Client,
    GatewayIntentBits,
    PersistentScanStore: storage.PersistentScanStore
  });

  if (typeof config.onScanStoreReady === 'function') {
    config.onScanStoreReady(store);
  }

  const {
    runningStats,
    getDisplayStats,
    persistRuntimeSnapshot,
    hasHistoricalState,
    liveCaptureState,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    flushEmojiAssetSizeResolution
  } = await runtimeBootstrapService.initialize({
    store,
    config,
    shouldCancelScan
  });

  const scanRunState = createRunStateService();
  const sessionServices = createSessionServices({
    config,
    store,
    runningStats,
    scanLogger,
    liveCaptureState,
    getCancellationRequested,
    rateLimitEvents,
    getDisplayStats,
    persistRuntimeSnapshot,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    historyBackfillChannelsState: scanRunState.historyBackfillChannelsState,
    channelState: scanRunState.channelState,
    scopeState: scanRunState.scopeState,
    shared: sessionShared
  });
  return runScanPhases({
    config,
    client,
    ownsClient,
    requestPacerReady: config.onRequestPacerReady,
    store,
    fs,
    path,
    PermissionsBitField,
    startedAtMs,
    startedAt,
    hasHistoricalState,
    getCancellationRequested,
    getCancelled,
    markCancellationRequested,
    globalErrors,
    rateLimitEvents,
    readRecentStoredMessageRecordsFromShards: storage.readRecentStoredMessageRecordsFromShards,
    scanRunState,
    runtimeState: sessionServices.runtimeState,
    sessionServices: {
      ...sessionServices,
      liveCaptureState,
      runningStats,
      enqueueEmojiAssetSizeResolutionFromArtifacts,
      flushEmojiAssetSizeResolution
    },
    shared: phaseShared,
    shouldCancelScan,
    persistRuntimeSnapshot,
    removeSignalListeners
  });
}

async function runIdleEmojiSyncMaintenance(config = {}) {
  return emoji.runIdleEmojiSyncMaintenance(config, {
    PersistentScanStore: storage.PersistentScanStore,
    RequestPacer,
    DebugLogger,
    createApplicationEmojiSyncer: emoji.createApplicationEmojiSyncer,
    readTopEmojiSeedFromOutput: files.readTopEmojiSeedFromOutput
  });
}

module.exports = {
  runGuildScan,
  runIdleEmojiSyncMaintenance,
  buildStatusContent
};
