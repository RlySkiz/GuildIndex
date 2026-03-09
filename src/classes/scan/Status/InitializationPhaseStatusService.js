const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/init' });

function createInitializationPhaseStatusService(context = {}) {
  const {
    statusReporter,
    config,
    sleep,
    updateStatus,
    buildScopedStatusContent,
    calculateThreadRoughEstimate,
    threadMap,
    store,
    getAllChannels,
    getHistoryBackfillChannelsTotal,
    guild,
    guildCreatedAtMs,
    startedAtMs,
    runningStats,
    liveCaptureState,
    getLivePendingMessageCount,
    requestPacer,
    readRateLimitPressure,
    getStatusTopEmojiEntriesForStatusUpdate,
    getStatusTopLocationEntries,
    getStatusTopReactedEntries,
    onlyChannelId,
    calculateSummary,
    getChannelsReport,
    scanOptions,
    ignoredIds
  } = context;

  let inFlight = false;
  const initDiscoveryProgress = {
    active: false,
    channelsDone: 0,
    channelsTotal: 0,
    threadEligibleTotal: 0,
    otherChannels: 0,
    threadsDone: 0,
    threadsTotal: 0
  };

  const updateInitStatusBestEffort = async (content, force = true) => {
    if (!statusReporter?.enabled || !statusReporter?.messageId || inFlight) {
      return;
    }

    inFlight = true;
    const maxWaitMs = Math.max(500, Number(config.initStatusUpdateTimeoutMs || 1500));
    try {
      await Promise.race([
        updateStatus(statusReporter, { content }, force),
        sleep(maxWaitMs)
      ]);
    } catch {
    } finally {
      inFlight = false;
    }
  };

  const updateInitializationPhase = async (phaseLabel, options = {}) => {
    const logToConsole = options.logToConsole !== false;
    if (logToConsole) {
      logger.info(phaseLabel);
    }
    if (!statusReporter?.enabled || !statusReporter?.messageId) {
      return;
    }

    const threadEstimate = calculateThreadRoughEstimate(threadMap, store);
    const initChannelsDone = initDiscoveryProgress.active
      ? Math.max(0, Number(initDiscoveryProgress.channelsDone || 0))
      : 0;
    const initChannelsTotal = initDiscoveryProgress.active
      ? Math.max(0, Number(initDiscoveryProgress.channelsTotal || 0))
      : (getHistoryBackfillChannelsTotal() > 0 ? getHistoryBackfillChannelsTotal() : getAllChannels().length);
    const initThreadsDone = initDiscoveryProgress.active
      ? Math.max(0, Number(initDiscoveryProgress.threadsDone || 0))
      : undefined;
    const initThreadsTotal = initDiscoveryProgress.active
      ? Math.max(0, Number(initDiscoveryProgress.threadsTotal || 0))
      : undefined;
    await updateInitStatusBestEffort(buildScopedStatusContent({
      guildName: guild.name,
      guildCreatedAtMs,
      phase: `Initializing - ${phaseLabel}`,
      startedAt: startedAtMs,
      stats: runningStats,
      channelsDone: initChannelsDone,
      channelsTotal: initChannelsTotal,
      threadsDone: initThreadsDone,
      threadsTotal: initThreadsTotal,
      queueSize: liveCaptureState.queue.size,
      liveSentMessages: getLivePendingMessageCount(liveCaptureState),
      retryPendingChannels: 0,
      retryPendingThreads: 0,
      targetRps: requestPacer.getRequestsPerSecond(),
      ...readRateLimitPressure(),
      threadEstimatedRemaining: threadEstimate.estimatedRemaining,
      threadEstimatedTotal: threadEstimate.estimatedTotal,
      topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate({
        allowApplicationSync: false,
        forceResolveApplicationSync: false
      }),
      topLocationEntries: getStatusTopLocationEntries(),
      topReactedMessageEntries: getStatusTopReactedEntries(),
      suppressTopChannels: Boolean(onlyChannelId),
      scopeChannelId: onlyChannelId,
      reportSummary: calculateSummary(getChannelsReport(), { ...scanOptions, ignoredIds })
    }), true);
  };

  return {
    initDiscoveryProgress,
    updateInitializationPhase
  };
}

module.exports = {
  createInitializationPhaseStatusService
};
