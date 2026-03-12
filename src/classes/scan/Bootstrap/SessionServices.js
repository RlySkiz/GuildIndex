const { Helper } = require('../../../util/Helper');
const storage = require('../../storage/Storage');
const { createDefaultStatusContentBuilderDependencies } = require('../Status/buildStatusContent');
const { createOptionsService } = require('./OptionsService');

function createSessionServices(context = {}) {
  const {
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
    historyBackfillChannelsState,
    channelState,
    scopeState,
    shared
  } = context;

  const {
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
    buildCustomEmojiUrl,
    createMessageRecord
  } = shared;
  const maxDynamicRps = Math.max(1, Number(config.maxDynamicRps || 40));
  const countThreadsInMap = (threadMap) => {
    let total = 0;
    for (const threads of threadMap?.values?.() || []) {
      total += Math.max(0, Number(threads?.size || 0));
    }
    return total;
  };

  const countCompletedThreadsInMap = (threadMap) => {
    let total = 0;
    for (const threads of threadMap?.values?.() || []) {
      for (const thread of threads?.values?.() || []) {
        const checkpoint = store.getCheckpoint(String(thread?.id || '').trim()) || {};
        if (checkpoint?.completed) {
          total += 1;
        }
      }
    }
    return total;
  };

  const runtimeState = flow.createScanRuntimeState({
    config,
    runningStats,
    scanLogger,
    ConsoleProgressLogger: observer.ConsoleProgressLogger,
    calculateDirectorySizeBytes: files.calculateDirectorySizeBytes,
    formatBytes: Helper.formatBytes,
    formatGroupedNumber: Helper.formatGroupedNumber,
    formatLocalizedDecimal: Helper.formatLocalizedDecimal
  });

  const topDisplayConfigService = top.createTopDisplayConfigService({
    config,
    runningStats,
    getTopPostedLocations: stats.getTopPostedLocations,
    getTopReactedMessages: stats.getTopReactedMessages
  });

  const topSnapshotWriteService = top.createTopSnapshotWriteService({
    runningStats,
    topEmojiPath: runtimeState.topEmojiPath,
    topChannelsPath: runtimeState.topChannelsPath,
    topReactedPath: runtimeState.topReactedPath,
    writeJsonAtomic: files.writeJsonAtomic,
    buildTopTempSnapshotPayload: (...args) => shared.runningStatsFacadeService.buildTopTempSnapshotPayload(...args),
    getCachedResolvedTopEmojis: () => []
  });

  const requestPacer = new RequestPacer({
    minIntervalMs: config.requestIntervalMs,
    retryBufferMs: config.retryBufferMs
  });

  const emojiSyncRequestPacer = new RequestPacer({
    minIntervalMs: config.requestIntervalMs,
    retryBufferMs: config.retryBufferMs
  });

  const statusRequestPacer = new RequestPacer({
    minIntervalMs: Math.max(250, Number(config.requestIntervalMs || 80)),
    retryBufferMs: config.retryBufferMs
  });

  const rateControlService = createRateControlService({
    RequestPacer,
    requestPacer,
    statusRequestPacer,
    config,
    maxDynamicRps,
    rateLimitEvents,
    getCancellationRequested
  });

  const maybeLogConsoleProgress = (phase = 'Running', force = false) => {
    const statsForDisplay = getDisplayStats();
    const totalMessages = Number(statsForDisplay.historyMessagesScanned || 0) + Number(statsForDisplay.liveMessagesApplied || 0);
    const channelsTotal = historyBackfillChannelsState.getTotal() > 0
      ? historyBackfillChannelsState.getTotal()
      : (channelState.getAllChannels().length || 0);
    void persistRuntimeSnapshot({ force });
    runtimeState.consoleProgressLogger.maybeLog({
      phase,
      force,
      cancellationRequested: getCancellationRequested(),
      onBeforeLog: () => rateControlService.maybeAdaptiveSpeedTune(false),
      currentRps: Number(requestPacer.getRequestsPerSecond() || 0),
      pressure: rateControlService.readRateLimitPressure(),
      channelsDone: channelState.getChannelsDone(),
      channelsTotal,
      liveQueueSize: liveCaptureState.queue.size,
      totalMessages
    });
  };

  const historyBackfill = history.createHistoryBackfillService({
    locationById: runtimeState.locationById,
    store,
    snowflakeToTimestampMs: Helper.snowflakeToTimestampMs
  });

  const statusService = status.createStatusService({
    persistRuntimeSnapshot,
    shouldSkipHeartbeat: getCancellationRequested,
    statusContentBuilderDependencies: createDefaultStatusContentBuilderDependencies({
      discordMessageMaxChars: config.discordMessageMaxChars
    }),
    statusReporterDependencies: {
      executeWithRateLimitRetry: shared.executeWithRateLimitRetry,
      canUseExternalEmojisInChannel: top.canUseExternalEmojisInChannel
    }
  });

  const buildScopedStatusContent = (params = {}) =>
    statusService.buildStatusContent({
      ...params,
      suppressTopChannels: Boolean(runtimeState.onlyChannelId),
      scopeChannelId: runtimeState.onlyChannelId,
      scopeCreatedAtMs: (scopeState?.scopeChannelCreatedAtMs > 0 ? scopeState.scopeChannelCreatedAtMs : null),
      topIgnoredIds: runtimeState.topIgnoredIds
    });

  const liveEventHandlers = live.createLiveEventHandlers({
    config,
    store,
    onlyChannelId: runtimeState.onlyChannelId,
    ignoredIds: runtimeState.ignoredIds,
    deletedLocationIds: runtimeState.deletedLocationIds,
    messageAccounting: runtimeState.messageAccounting,
    threadMap: channelState.getThreadMap(),
    liveCaptureState,
    getCancellationRequested,
    getAllChannels: () => channelState.getAllChannels(),
    setAllChannels: (next) => channelState.setAllChannels(next),
    getHistoryBackfillQueue: () => channelState.getHistoryBackfillQueue(),
    setHistoryBackfillQueue: (next) => channelState.setHistoryBackfillQueue(next),
    getChannelsReport: () => channelState.getChannelsReport(),
    setChannelsReport: (next) => channelState.setChannelsReport(next),
    getHistoryBackfillChannelsTotal: () => historyBackfillChannelsState.getTotal(),
    setHistoryBackfillChannelsTotal: (next) => historyBackfillChannelsState.setTotal(next),
    enqueueLiveMessage: live.enqueueLiveMessage,
    createMessageRecord,
    extractMessageReactions: (message) => emoji.extractMessageReactions(message, { buildCustomEmojiUrl }),
    pruneLiveCaptureByMessageId: live.pruneLiveCaptureByMessageId,
    pruneLiveCaptureByLocation: live.pruneLiveCaptureByLocation,
    removeLocationStorage: storage.removeLocationStorage,
    isScannableParentChannel: flow.isScannableParentChannel,
    decrementReportTargetFromRecord: shared.liveReportProjectionService.decrementReportTargetFromRecord,
    removeArtifactAnalysisFromStats: stats.removeArtifactAnalysisFromStats,
    updateTopLocationStats: stats.updateTopLocationStats,
    updateTopReactedMessages: stats.updateTopReactedMessages,
    decrementCheckpointFromRecord: shared.liveReportProjectionService.decrementCheckpointFromRecord,
    runningStats
  });

  const optionsService = createOptionsService({
    config,
    store,
    scanLogger,
    runningStats,
    requestPacer,
    rateControlService,
    historyBackfill,
    maybeLogConsoleProgress,
    runtimeState,
    shouldCancelScan: getCancellationRequested,
    emoji,
    stats,
    topSnapshotWriteService,
    liveReportProjectionService: shared.liveReportProjectionService,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    createMessageRecord,
    analyzeMessageArtifacts: shared.analyzeMessageArtifacts,
    buildCustomEmojiUrl
  });

  const createTopEmojiStatusService = (params = {}) => {
    const {
      fs,
      path,
      client,
      guild,
      statusReporter,
      applicationEmojiSyncer
    } = params;

    return top.createTopEmojiStatusService({
      fs,
      path,
      config,
      runningStats,
      client,
      guild,
      statusReporter,
      applicationEmojiSyncer,
      readTopEmojiSeedFromOutput: files.readTopEmojiSeedFromOutput,
      resolveTopEmojiEntries: top.resolveTopEmojiEntries,
      getTopEmojis: top.getTopEmojis,
      parseCustomEmojiToken: emoji.parseCustomEmojiToken,
      normalizeEmojiLookupName: emoji.normalizeEmojiLookupName,
      resolvePreferredTopEmojiDisplay: top.resolvePreferredTopEmojiDisplay,
      getStatusTopEmojiLimit: (minimum = 20) => topDisplayConfigService.getStatusTopEmojiLimit(minimum),
      readTopAmounts: () => topDisplayConfigService.readTopAmounts(),
      readTopCustomEmojiOnly: () => topDisplayConfigService.readTopCustomEmojiOnly(),
      sleep: Helper.sleep,
      writeTopSnapshots: (...args) => topSnapshotWriteService.write(...args)
    });
  };

  const createApplicationEmojiSyncer = (params = {}) => {
    const {
      client,
      scanOptions,
      globalErrors,
      requestPacer
    } = params;

    return emoji.createApplicationEmojiSyncer({
      client,
      requestPacer: emojiSyncRequestPacer,
      scanOptions: {
        ...scanOptions,
        onRateLimit: undefined,
        onRequestTimeout: undefined,
        logger: scanLogger.child('emoji-api')
      },
      globalErrors,
      enabled: config.syncTop20ApplicationEmojis !== false,
      maxManagedEmojis: config.appEmojiPoolLimit,
      token: config.token,
      loadPersistedState: () => {
        if (typeof store.getEmojiSyncState === 'function') {
          return store.getEmojiSyncState();
        }

        return store.getState()?.emojiSync || {};
      },
      persistState: async (nextState = {}) => {
        if (typeof store.setEmojiSyncState === 'function') {
          store.setEmojiSyncState(nextState);
        } else {
          store.getState().emojiSync = {
            ...(store.getState().emojiSync || {}),
            ...nextState,
            updatedAt: new Date().toISOString()
          };
          store.touchRunUpdatedAt();
        }
        await store.saveStateQueued();
      }
    });
  };

  const createInitializationPhaseStatusService = (params = {}) => {
    const {
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService
    } = params;

    return statusService.createInitializationPhaseStatusService({
      statusReporter,
      config,
      sleep: Helper.sleep,
      updateStatus: statusService.updateStatus,
      buildScopedStatusContent,
      calculateThreadRoughEstimate: history.calculateThreadRoughEstimate,
      threadMap: channelState.getThreadMap(),
      store,
      getAllChannels: () => channelState.getAllChannels(),
      getHistoryBackfillChannelsTotal: () => historyBackfillChannelsState.getTotal(),
      guild,
      guildCreatedAtMs,
      startedAtMs,
      runningStats,
      liveCaptureState,
      getLivePendingMessageCount: live.getLivePendingMessageCount,
      requestPacer,
      readRateLimitPressure: () => rateControlService.readRateLimitPressure(),
      getStatusTopEmojiEntriesForStatusUpdate: (...args) => topEmojiStatusService.getStatusTopEmojiEntriesForStatusUpdate(...args),
      getStatusTopLocationEntries: () => topDisplayConfigService.getStatusTopLocationEntries(),
      getStatusTopReactedEntries: () => topDisplayConfigService.getStatusTopReactedEntries(),
      onlyChannelId: runtimeState.onlyChannelId,
      calculateSummary: flow.calculateSummary,
      getChannelsReport: () => channelState.getChannelsReport(),
      scanOptions,
      ignoredIds: runtimeState.ignoredIds
    });
  };

  const createHistoryIncrementalStatusService = (params = {}) => {
    const {
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService,
      readRetryPending
    } = params;

    return history.createHistoryIncrementalStatusService({
      statusReporter,
      config,
      sleep: Helper.sleep,
      updateStatus: statusService.updateStatus,
      buildScopedStatusContent,
      readRetryPending,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      runningStats,
      getChannelsDone: () => channelState.getChannelsDone(),
      getChannelsTotal: () => historyBackfillChannelsState.getTotal() > 0
        ? historyBackfillChannelsState.getTotal()
        : channelState.getAllChannels().length,
      liveCaptureState,
      getLivePendingMessageCount: live.getLivePendingMessageCount,
      requestPacer,
      readRateLimitPressure: () => rateControlService.readRateLimitPressure(),
      readThreadEstimate: () => history.calculateThreadRoughEstimate(channelState.getThreadMap(), store),
      readThreadProgress: () => {
        return {
          threadsDone: countCompletedThreadsInMap(channelState.getThreadMap()),
          threadsTotal: countThreadsInMap(channelState.getThreadMap())
        };
      },
      getStatusTopEmojiEntriesForStatusUpdate: (...args) => topEmojiStatusService.getStatusTopEmojiEntriesForStatusUpdate(...args),
      getStatusTopLocationEntries: () => topDisplayConfigService.getStatusTopLocationEntries(),
      getStatusTopReactedEntries: () => topDisplayConfigService.getStatusTopReactedEntries(),
      onlyChannelId: runtimeState.onlyChannelId,
      calculateSummary: flow.calculateSummary,
      getChannelsReport: () => channelState.getChannelsReport(),
      scanOptions,
      ignoredIds: runtimeState.ignoredIds,
      writeTopSnapshots: (...args) => topSnapshotWriteService.write(...args)
    });
  };

  const createHistoryPhaseSetup = (params = {}) => {
    const {
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService,
      allChannelsRef,
      threadMapRef,
      channelsReportRef
    } = params;

    const readRetryPending = () =>
      history.getRetryPendingCounts(allChannelsRef(), threadMapRef(), store, runtimeState.ignoredIds);

    const phaseStatusUpdater = createPhaseStatusUpdater({
      statusReporter: params.statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService,
      readRetryPending,
      readThreadEstimate: () => history.calculateThreadRoughEstimate(threadMapRef(), store),
      readThreadProgress: () => {
        return {
          threadsDone: countCompletedThreadsInMap(threadMapRef()),
          threadsTotal: countThreadsInMap(threadMapRef())
        };
      },
      getReportSummary: () => flow.calculateSummary(channelsReportRef(), { ...scanOptions, ignoredIds: runtimeState.ignoredIds })
    });

    const historyIncrementalStatusService = createHistoryIncrementalStatusService({
      statusReporter: params.statusReporter,
      readRetryPending,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService
    });

    const attachHistoryBatchProgress = (scanOptionsRef, shouldCancelScan, historyBackfill) => {
      scanOptionsRef.onHistoryBatchProgress = async (progress = {}) => {
        if (shouldCancelScan()) {
          return;
        }
        historyBackfill.updateProgress(progress);
        void historyIncrementalStatusService.maybeUpdateIncrementalStatus(historyBackfill.formatPhase());
      };
    };

    const activateBackfillChannel = (channel, consoleProgressLogger, historyBackfill) => {
      consoleProgressLogger.setActiveLocation('channel', {
        id: channel.id,
        name: channel.name
      });
      historyBackfill.setLocation('channel', {
        id: channel.id,
        name: channel.name,
        createdTimestamp: Number(channel.createdTimestamp || Helper.snowflakeToTimestampMs(channel.id) || Date.now())
      });
    };

    return {
      readRetryPending,
      phaseStatusUpdater,
      historyIncrementalStatusService,
      attachHistoryBatchProgress,
      activateBackfillChannel
    };
  };

  const createPhaseStatusUpdater = (params = {}) => {
    const {
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService,
      readRetryPending = () => ({}),
      readThreadEstimate = () => ({ estimatedRemaining: 0, estimatedTotal: 0 }),
      readThreadProgress = () => ({ threadsDone: 0, threadsTotal: 0 }),
      getReportSummary
    } = params;

    const update = async (options = {}) => {
      const {
        phase,
        force = false,
        topEmojiEntries = null,
        topEmojiOptions = {},
        extra = {}
      } = options;

      const threadEstimate = readThreadEstimate();
      const threadProgress = readThreadProgress();
      const effectiveTopEmojiEntries = Array.isArray(topEmojiEntries)
        ? topEmojiEntries
        : await topEmojiStatusService.getStatusTopEmojiEntriesForStatusUpdate({
          allowApplicationSync: false,
          ...topEmojiOptions
        });

      await statusService.updateStatus(statusReporter, {
        content: buildScopedStatusContent({
          ...readRetryPending(),
          guildName: guild.name,
          guildCreatedAtMs,
          phase,
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone: channelState.getChannelsDone(),
          channelsTotal: historyBackfillChannelsState.getTotal() > 0
            ? historyBackfillChannelsState.getTotal()
            : channelState.getAllChannels().length,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: live.getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...rateControlService.readRateLimitPressure(),
          threadsDone: Math.max(0, Number(threadProgress?.threadsDone || 0)),
          threadsTotal: Math.max(0, Number(threadProgress?.threadsTotal || 0)),
          threadEstimatedRemaining: threadEstimate.estimatedRemaining,
          threadEstimatedTotal: threadEstimate.estimatedTotal,
          topEmojiEntries: effectiveTopEmojiEntries,
          topLocationEntries: topDisplayConfigService.getStatusTopLocationEntries(),
          topReactedMessageEntries: topDisplayConfigService.getStatusTopReactedEntries(),
          reportSummary: getReportSummary ? getReportSummary() : flow.calculateSummary(channelState.getChannelsReport(), { ...scanOptions, ignoredIds: runtimeState.ignoredIds }),
          ...extra
        })
      }, force);
    };

    return {
      update
    };
  };

  const initializeStatusRuntime = async (params = {}) => {
    const {
      fs,
      path,
      client,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      statusReporter,
      hasHistoricalState,
      topEmojiStatusService
    } = params;

    topEmojiStatusService.registerControlCallbacks();

    if (statusReporter.enabled) {
      const initialStatusPayload = {
        content: buildScopedStatusContent({
          guildName: guild.name,
          guildCreatedAtMs,
          phase: 'Initializing',
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone: 0,
          channelsTotal: 0,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: live.getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...rateControlService.readRateLimitPressure(),
          topEmojiEntries: await topEmojiStatusService.getStatusTopEmojiEntriesForStatusUpdate({
            allowApplicationSync: false,
            forceResolveApplicationSync: false
          }),
          topLocationEntries: topDisplayConfigService.getStatusTopLocationEntries(),
          topReactedMessageEntries: topDisplayConfigService.getStatusTopReactedEntries()
        })
      };

      const persistedStatusMessage =
        typeof config.getPersistedStatusMessage === 'function'
          ? (await config.getPersistedStatusMessage())
          : null;
      const reusableStatus =
        hasHistoricalState &&
        persistedStatusMessage &&
        (!persistedStatusMessage.guildId || persistedStatusMessage.guildId === guild.id) &&
        persistedStatusMessage.channelId === config.statusChannelId
          ? persistedStatusMessage
          : null;

      await statusReporter.init(initialStatusPayload, reusableStatus);
      statusService.setLatestStatusPayload(initialStatusPayload);
      statusService.startStatusHeartbeat(statusReporter);
      void topSnapshotWriteService.write(guild.id, true);
    }

    void topEmojiStatusService.runOneTimeEmojiRebuildIfRequested().catch((error) => {
      scanLogger.warn(`emoji-rebuild deferred rebuild failed: ${error.message}`);
    });

    return createInitializationPhaseStatusService({
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions: params.scanOptions,
      topEmojiStatusService
    });
  };

  return {
    runtimeState,
    topDisplayConfigService,
    topSnapshotWriteService,
    requestPacer,
    statusRequestPacer,
    rateControlService,
    maybeLogConsoleProgress,
    historyBackfill,
    statusService,
    buildScopedStatusContent,
    liveEventHandlers,
    createTopEmojiStatusService,
    createApplicationEmojiSyncer,
    createInitializationPhaseStatusService,
    createHistoryIncrementalStatusService,
    createHistoryPhaseSetup,
    createPhaseStatusUpdater,
    initializeStatusRuntime,
    createScanOptions: optionsService.createScanOptions,
    maxDynamicRps
  };
}

module.exports = {
  createSessionServices
};
