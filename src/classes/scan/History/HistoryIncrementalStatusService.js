function createHistoryIncrementalStatusService(context = {}) {
  const {
    statusReporter,
    config,
    sleep,
    updateStatus,
    buildScopedStatusContent,
    readRetryPending,
    guild,
    guildCreatedAtMs,
    startedAtMs,
    runningStats,
    getChannelsDone,
    getChannelsTotal,
    liveCaptureState,
    getLivePendingMessageCount,
    requestPacer,
    readRateLimitPressure,
    readThreadEstimate,
    getStatusTopEmojiEntriesForStatusUpdate,
    getStatusTopLocationEntries,
    getStatusTopReactedEntries,
    onlyChannelId,
    calculateSummary,
    getChannelsReport,
    scanOptions,
    ignoredIds,
    writeTopSnapshots
  } = context;

  let incrementalStatusInFlight = false;
  let lastIncrementalStatusAt = 0;
  const historyStatusUpdateTimeoutMs = Math.max(
    500,
    Number(config.historyStatusUpdateTimeoutMs || config.historyBatchProgressTimeoutMs || 1500)
  );

  const updateHistoryStatusBestEffort = async (content, force = false) => {
    if (!statusReporter?.enabled || !statusReporter?.messageId) {
      return;
    }

    try {
      await Promise.race([
        updateStatus(statusReporter, { content }, force),
        sleep(historyStatusUpdateTimeoutMs)
      ]);
    } catch {
    }
  };

  const maybeUpdateIncrementalStatus = async (phase) => {
    if (!statusReporter?.enabled || !statusReporter?.messageId || incrementalStatusInFlight) {
      return;
    }

    const now = Date.now();
    if ((now - lastIncrementalStatusAt) < 1500) {
      return;
    }

    incrementalStatusInFlight = true;
    try {
      const threadEstimate = readThreadEstimate();
      const topEmojiEntries = await getStatusTopEmojiEntriesForStatusUpdate({
        allowApplicationSync: false
      });
      await updateHistoryStatusBestEffort(buildScopedStatusContent({
        ...readRetryPending(),
        guildName: guild.name,
        guildCreatedAtMs,
        phase,
        startedAt: startedAtMs,
        stats: runningStats,
        channelsDone: getChannelsDone(),
        channelsTotal: getChannelsTotal(),
        queueSize: liveCaptureState.queue.size,
        liveSentMessages: getLivePendingMessageCount(liveCaptureState),
        targetRps: requestPacer.getRequestsPerSecond(),
        ...readRateLimitPressure(),
        threadEstimatedRemaining: threadEstimate.estimatedRemaining,
        threadEstimatedTotal: threadEstimate.estimatedTotal,
        topEmojiEntries,
        topLocationEntries: getStatusTopLocationEntries(),
        topReactedMessageEntries: getStatusTopReactedEntries(),
        suppressTopChannels: Boolean(onlyChannelId),
        scopeChannelId: onlyChannelId,
        reportSummary: calculateSummary(getChannelsReport(), { ...scanOptions, ignoredIds })
      }));
      void writeTopSnapshots(guild.id, false);
    } finally {
      incrementalStatusInFlight = false;
      lastIncrementalStatusAt = Date.now();
    }
  };

  return {
    maybeUpdateIncrementalStatus
  };
}

module.exports = {
  createHistoryIncrementalStatusService
};
