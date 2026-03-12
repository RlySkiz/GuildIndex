const { bootstrapGuildScan } = require('./BootstrapService');
const { Helper } = require('../../../util/Helper');

async function runScanPhases(params = {}) {
  const {
    config,
    client,
    ownsClient,
    requestPacerReady,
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
    readRecentStoredMessageRecordsFromShards,
    scanRunState,
    runtimeState,
    sessionServices,
    shared
  } = params;

  const {
    storage,
    live,
    top,
    flow,
    history,
    stats,
    files,
    flowRuntimeFacadeService,
    liveReportProjectionService
  } = shared;

  const {
    topDisplayConfigService,
    topSnapshotWriteService,
    requestPacer,
    statusRequestPacer,
    rateControlService,
    maybeLogConsoleProgress,
    historyBackfill,
    statusService,
    liveEventHandlers,
    createTopEmojiStatusService,
    createApplicationEmojiSyncer,
    createInitializationPhaseStatusService,
    createHistoryPhaseSetup,
    initializeStatusRuntime,
    createScanOptions,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    flushEmojiAssetSizeResolution,
    liveCaptureState,
    runningStats
  } = sessionServices;

  if (typeof requestPacerReady === 'function') {
    requestPacerReady(requestPacer);
  }

  const startupBacklogRecords = Array.isArray(config.initialLiveRecords)
    ? config.initialLiveRecords
    : [];
  const throwIfCancelled = () => {
    if (getCancellationRequested()) {
      throw new Error('__SCAN_CANCELLED__');
    }
  };

  const detachRateLimitListener = flow.attachRestRateLimitListener({
    client,
    requestPacer,
    recordRateLimitEvent: (event, source) => rateControlService.recordRateLimitEvent(event, source)
  });

  try {
    if (ownsClient) {
      await client.login(config.token);
    }

    const scanOptions = createScanOptions();

    if (store.getState().interrupted) {
      globalErrors.push('Previous run was interrupted. Resuming from checkpoints.');
    }

    const bootstrapResult = await bootstrapGuildScan({
      executeWithRateLimitRetry: shared.executeWithRateLimitRetry,
      client,
      config,
      requestPacer,
      scanOptions,
      onlyChannelId: runtimeState.onlyChannelId,
      scopeChannelState: {
        get value() { return scanRunState.scopeState.scopeChannelCreatedAtMs; },
        set value(next) { scanRunState.scopeState.scopeChannelCreatedAtMs = next; }
      },
      statusService,
      statusRequestPacer,
      rateControlService,
      startedAtMs,
      createApplicationEmojiSyncer,
      createTopEmojiStatusService,
      initializeStatusRuntime,
      createInitializationPhaseStatusService,
      hasHistoricalState,
      globalErrors,
      fs,
      path,
      liveEventHandlers,
      flow,
      store,
      locationById: runtimeState.locationById,
      files,
      readSnowflakeTimestampMs: Helper.snowflakeToTimestampMs,
      flowRuntimeFacadeService
    });

    const {
      guild,
      guildCreatedAtMs,
      statusReporter,
      applicationEmojiSyncer,
      topEmojiStatusService,
      initPhaseStatusService
    } = bootstrapResult;
    scanRunState.applyBootstrapResult(bootstrapResult);

    await history.prepareHistoryPhase({
      history,
      store,
      threadMap: scanRunState.channelState.getThreadMap(),
      liveCaptureState,
      liveReportProjectionService,
      allChannels: scanRunState.channelState.getAllChannels(),
      ignoredIds: runtimeState.ignoredIds,
      onlyChannelId: runtimeState.onlyChannelId,
      startupBacklogRecords
    });
    throwIfCancelled();

    const historyPhaseSetup = createHistoryPhaseSetup({
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService,
      allChannelsRef: scanRunState.channelState.getAllChannels,
      threadMapRef: scanRunState.channelState.getThreadMap,
      channelsReportRef: scanRunState.channelState.getChannelsReport
    });
    const { phaseStatusUpdater, historyIncrementalStatusService } = historyPhaseSetup;
    historyPhaseSetup.attachHistoryBatchProgress(scanOptions, params.shouldCancelScan, historyBackfill);

    const startupPhaseResult = await history.runStartupDeltaAndPrepareQueue({
      initPhaseStatusService,
      history,
      guild,
      allChannels: scanRunState.channelState.getAllChannels(),
      threadMap: scanRunState.channelState.getThreadMap(),
      requestPacer,
      scanOptions,
      readRecentStoredMessageRecordsFromShards,
      flow,
      flowRuntimeFacadeService,
      ignoredIds: runtimeState.ignoredIds,
      consoleProgressLogger: runtimeState.consoleProgressLogger,
      maybeLogConsoleProgress,
      liveCaptureState,
      store,
      onlyChannelId: runtimeState.onlyChannelId,
      globalErrors,
      historyBackfillChannelsTotalState: scanRunState.createHistoryBackfillChannelsTotalState(),
      historyBackfill,
      startupBacklogRecords,
      findLocationSnapshotFallbackBoundary: storage.findLocationSnapshotFallbackBoundary,
      activateBackfillChannel: (channel) =>
        historyPhaseSetup.activateBackfillChannel(channel, runtimeState.consoleProgressLogger, historyBackfill),
      historyIncrementalStatusService,
      phaseStatusUpdater
    });
    const startupDelta = startupPhaseResult.startupDelta;
    scanRunState.applyStartupPhaseResult(startupPhaseResult);
    scanRunState.resetHistoryBackfillProgress();
    await params.persistRuntimeSnapshot({
      force: true,
      reportSummary: flow.calculateSummary(scanRunState.channelState.getChannelsReport(), {
        ...scanOptions,
        ignoredIds: runtimeState.ignoredIds
      })
    });
    throwIfCancelled();

    void historyIncrementalStatusService.maybeUpdateIncrementalStatus(historyBackfill.formatPhase());
    maybeLogConsoleProgress(historyBackfill.formatPhase(), true);

    await history.runHistoryBackfillQueue({
      historyBackfillQueue: scanRunState.channelState.getHistoryBackfillQueue(),
      shouldCancelScan: params.shouldCancelScan,
      consoleProgressLogger: runtimeState.consoleProgressLogger,
      historyBackfill,
      maybeLogConsoleProgress,
      scanChannel: flowRuntimeFacadeService.scanChannel,
      threadMap: scanRunState.channelState.getThreadMap(),
      requestPacer,
      scanOptions,
      ignoredIds: runtimeState.ignoredIds,
      channelsReport: scanRunState.channelState.getChannelsReport(),
      channelsDoneState: scanRunState.createChannelsDoneState(),
      store,
      phaseStatusUpdater
    });
    throwIfCancelled();

    historyBackfill.stopStatusLoop();

    await history.runRetryRounds({
      retryRounds: Math.max(0, Number(config.errorRetryRounds || 0)),
      shouldCancelScan: params.shouldCancelScan,
      collectRetryTargets: history.collectRetryTargets,
      allChannels: scanRunState.channelState.getAllChannels(),
      threadMap: scanRunState.channelState.getThreadMap(),
      store,
      ignoredIds: runtimeState.ignoredIds,
      globalErrors,
      consoleProgressLogger: runtimeState.consoleProgressLogger,
      maybeLogConsoleProgress,
      scanChannel: flowRuntimeFacadeService.scanChannel,
      scanThread: flowRuntimeFacadeService.scanThread,
      requestPacer,
      scanOptions,
      upsertChannelReport: flow.upsertChannelReport,
      upsertThreadReport: flowRuntimeFacadeService.upsertThreadReport,
      channelsReport: scanRunState.channelState.getChannelsReport(),
      phaseStatusUpdater
    });
    throwIfCancelled();

    const catchup = await live.runLiveCatchupPhase({
      liveReportProjectionService,
      channelsReport: scanRunState.channelState.getChannelsReport(),
      liveCaptureState,
      runningStats,
      guild,
      requestPacer,
      scanOptions,
      store,
      config,
      shouldCancelScan: params.shouldCancelScan,
      ignoredIds: runtimeState.ignoredIds,
      onlyChannelId: runtimeState.onlyChannelId,
      enqueueEmojiAssetSizeResolutionFromArtifacts,
      messageAccounting: runtimeState.messageAccounting,
      maybeLogConsoleProgress,
      getCancellationRequested,
      phaseStatusUpdater,
      top,
      topDisplayConfigService
    });
    throwIfCancelled();

    const summary = flow.calculateSummary(scanRunState.channelState.getChannelsReport(), {
      ...scanOptions,
      ignoredIds: runtimeState.ignoredIds
    });
    const finalThreadEstimate = history.calculateThreadRoughEstimate(scanRunState.channelState.getThreadMap(), store);
    const scanOutputService = files.createOutputService({
      fs,
      path,
      PermissionsBitField,
      writeJsonAtomic: files.writeJsonAtomic,
      normalizeAttachmentTotals: stats.normalizeAttachmentTotals,
      getTopEmojis: top.getTopEmojis,
      getTopPostedLocations: stats.getTopPostedLocations,
      getTopReactedMessages: stats.getTopReactedMessages
    });

    return await files.finalizeScanRun({
      getCancellationRequested,
      maybeLogConsoleProgress,
      startedAtMs,
      liveCaptureState,
      config,
      requestPacer,
      flow,
      channelsReport: scanRunState.channelState.getChannelsReport(),
      store,
      topEmojiStatusService,
      phaseStatusUpdater,
      topSnapshotWriteService,
      guild,
      applicationEmojiSyncer,
      flushEmojiAssetSizeResolution,
      markCancellationRequested,
      summary,
      runningStats,
      finalThreadEstimate,
      catchup,
      scanOutputService,
      topDisplayConfigService,
      outputContext: {
        config,
        store,
        client,
        guild,
        statusReporter,
        startupDelta,
        requestPacer,
        statusRequestPacer,
        rateLimitEvents,
        runningStats,
        globalErrors,
        getCancelled,
        startedAt,
        liveCaptureState,
        liveReportProjectionService
      },
      persistRuntimeSnapshot: params.persistRuntimeSnapshot
    });
  } finally {
    await flow.teardownScanRuntime({
      historyBackfill,
      stopStatusHeartbeat: statusService.stopStatusHeartbeat,
      config,
      removeSignalListeners: params.removeSignalListeners,
      store,
      client,
      onMessageCreate: liveEventHandlers.onMessageCreate,
      onMessageDelete: liveEventHandlers.onMessageDelete,
      onChannelCreate: liveEventHandlers.onChannelCreate,
      onChannelDelete: liveEventHandlers.onChannelDelete,
      onThreadCreate: liveEventHandlers.onThreadCreate,
      onThreadDelete: liveEventHandlers.onThreadDelete,
      ownsClient,
      detachRateLimitListener
    });
  }
}

module.exports = {
  runScanPhases
};
