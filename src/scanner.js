const fs = require('fs/promises');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  PermissionsBitField
} = require('discord.js');
const { Storage } = require('./classes/storage/Storage');
const { DebugLogger } = require('./util/DebugLogger');
const { Helper } = require('./util/Helper');
const { buildStatusContent } = require('./classes/scan/Status/buildStatusContent');
const { createServiceHub } = require('./classes/scan/Bootstrap/ServiceHub');
const { createSessionServices } = require('./classes/scan/Bootstrap/SessionServices');
const { createRunStateService } = require('./classes/scan/Bootstrap/RunStateService');
const { runScanPhases } = require('./classes/scan/Bootstrap/RunScanPhasesService');

const {
  pacing,
  observer,
  status,
  live,
  top,
  flow,
  history,
  emoji,
  stats,
  files,
  RequestPacer,
  executeWithRateLimitRetry,
  createRateControlService,
  flowRuntimeFacadeService,
  runningStatsFacadeService,
  runtimeBootstrapService,
  liveReportProjectionService,
  analyzeMessageArtifacts,
  createMessageRecord,
  buildCustomEmojiUrl
} = createServiceHub();
const storage = new Storage();

async function runGuildScan(config) {
  const scanExecutionContext = await flow.createScanExecutionContext(config, {
    Client,
    GatewayIntentBits,
    PersistentScanStore: storage.PersistentScanStore
  });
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
  } = scanExecutionContext;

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
    shared: {
      observer,
      status,
      live,
      top,
      flow,
      history,
      emoji,
      stats,
      files,
      RequestPacer,
      createRateControlService,
      executeWithRateLimitRetry,
      runningStatsFacadeService,
      liveReportProjectionService,
      analyzeMessageArtifacts,
      buildCustomEmojiUrl,
      createMessageRecord
    }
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
    shared: {
      live,
      top,
      flow,
      history,
      stats,
      files,
      executeWithRateLimitRetry,
      flowRuntimeFacadeService,
      liveReportProjectionService
    },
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
    readTopEmojiSeedFromOutput: files.FileService.readTopEmojiSeedFromOutput
  });
}

module.exports = {
  runGuildScan,
  runIdleEmojiSyncMaintenance,
  buildStatusContent
};
