function createLiveReportProjectionService(context = {}) {
  const {
    LiveCaptureService,
    ChannelType,
    sortSnowflakesAscending,
    isMessageContainerChannel,
    executeWithRateLimitRetry,
    queueReadStateRecord,
    snowflakeToBigInt,
    applyArtifactAnalysisToStats,
    updateTopLocationStats,
    updateTopReactedMessages,
    buildReportIndex,
    decreaseLivePendingMessages,
    sleep,
    recordRunBoundaryNewestCandidate,
    createMessageRecord,
    extractMessageReactions,
    persistFirstBoundaryTempForLocation,
    persistFirstBoundaryForLocation,
    loadFirstBoundaryForLocation,
    resolveLocationUncertaintyBoundary
  } = context;

  const buildMessageUrl = (guildId, channelId, messageId) =>
    `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;

  const ensureParentChannelForThread = (record, channelsReport, reportIndex) =>
    LiveCaptureService.ensureParentChannelForThread(record, channelsReport, reportIndex, {
      ChannelType
    });

  const ensureReportTarget = (record, channelsReport, reportIndex) =>
    LiveCaptureService.ensureReportTarget(record, channelsReport, reportIndex, {
      ChannelType
    });

  const decrementReportTargetFromRecord = (record, channelsReport) => {
    for (const channel of channelsReport) {
      if (record.isThread) {
        const thread = (channel.threads || []).find((item) => item.id === record.channelId);
        if (!thread) {
          continue;
        }

        thread.messageCount = Math.max(0, Number(thread.messageCount || 0) - 1);
        thread.estimatedBytes = Math.max(0, Number(thread.estimatedBytes || 0) - Number(record.estimatedBytes || 0));
        thread.catchupMessageCount = Math.max(0, Number(thread.catchupMessageCount || 0) - 1);
        thread.catchupEstimatedBytes = Math.max(0, Number(thread.catchupEstimatedBytes || 0) - Number(record.estimatedBytes || 0));
        return;
      }

      if (channel.id !== record.channelId) {
        continue;
      }

      channel.messageCount = Math.max(0, Number(channel.messageCount || 0) - 1);
      channel.estimatedBytes = Math.max(0, Number(channel.estimatedBytes || 0) - Number(record.estimatedBytes || 0));
      channel.catchupMessageCount = Math.max(0, Number(channel.catchupMessageCount || 0) - 1);
      channel.catchupEstimatedBytes = Math.max(0, Number(channel.catchupEstimatedBytes || 0) - Number(record.estimatedBytes || 0));
      return;
    }
  };

  const getSortedUpdatedLocationIds = (liveCaptureState) =>
    LiveCaptureService.getSortedUpdatedLocationIds(liveCaptureState, sortSnowflakesAscending);

  const seedUpdatedLocationsForSafeguard = (liveCaptureState, allChannels, threadMap, options = {}) =>
    LiveCaptureService.seedUpdatedLocationsForSafeguard(liveCaptureState, allChannels, threadMap, {
      ...options,
      isMessageContainerChannel
    });

  const probeNewestMessagesAgainstCheckpointBoundaries = async (
    guild,
    liveCaptureState,
    allChannels,
    threadMap,
    store,
    requestPacer,
    scanOptions = {},
    options = {}
  ) =>
    LiveCaptureService.probeNewestMessagesAgainstCheckpointBoundaries(
      guild,
      liveCaptureState,
      allChannels,
      threadMap,
      store,
      requestPacer,
      scanOptions,
      {
        ...options,
        isMessageContainerChannel,
        executeWithRateLimitRetry
      }
    );

  const decrementCheckpointFromRecord = (store, record) => {
    const locationId = record.isThread ? record.channelId : record.channelId;
    const checkpoint = store.getCheckpoint(locationId);
    if (!checkpoint) {
      return;
    }

    const next = store.upsertCheckpoint(locationId, {
      id: locationId,
      type: record.isThread ? 'thread' : 'channel',
      parentId: record.parentId || null,
      messageCount: Math.max(0, Number(checkpoint.messageCount || 0) - 1),
      estimatedBytes: Math.max(0, Number(checkpoint.estimatedBytes || 0) - Number(record.estimatedBytes || 0))
    });

    queueReadStateRecord(store, {
      locationId,
      locationType: record.isThread ? 'thread' : 'channel',
      parentId: record.parentId || null,
      ...next
    });
  };

  const applyLiveRecordToReport = (
    record,
    channelsReport,
    reportIndex,
    liveCaptureState,
    runningStats,
    ignoredIds = new Set(),
    onlyChannelId = null,
    onEmojiAssetRefs = null
  ) =>
    LiveCaptureService.applyLiveRecordToReport(
      record,
      channelsReport,
      reportIndex,
      liveCaptureState,
      runningStats,
      ignoredIds,
      onlyChannelId,
      onEmojiAssetRefs,
      {
        ChannelType,
        snowflakeToBigInt,
        applyArtifactAnalysisToStats,
        updateTopLocationStats,
        updateTopReactedMessages,
        ensureReportTarget
      }
    );

  const drainLiveCaptureUntilSettled = async (channelsReport, liveCaptureState, runningStats, options = {}) =>
    LiveCaptureService.drainLiveCaptureUntilSettled(channelsReport, liveCaptureState, runningStats, {
      ...options,
      buildReportIndex,
      sortSnowflakesAscending,
      applyLiveRecordToReport,
      decreaseLivePendingMessages,
      sleep
    });

  const drainLiveChannelUpdates = async (channelsReport, liveCaptureState, runningStats, options = {}) => {
    const includeMessageText = Boolean(options.includeMessageText);
    const includeRawPayload = Boolean(options.includeRawPayload);
    return LiveCaptureService.drainLiveChannelUpdates(channelsReport, liveCaptureState, runningStats, {
      ...options,
      buildReportIndex,
      getSortedUpdatedLocationIds,
      ensureReportTarget,
      snowflakeToBigInt,
      executeWithRateLimitRetry,
      sortSnowflakesAscending,
      recordRunBoundaryNewestCandidate,
      decreaseLivePendingMessages,
      createMessageRecord,
      extractMessageReactions,
      applyLiveRecordToReport,
      persistFirstBoundaryTempForLocation,
      persistFirstBoundaryForLocation,
      loadFirstBoundaryForLocation,
      queueReadStateRecord,
      resolveLocationUncertaintyBoundary,
      isMessageContainerChannel,
      includeContent: liveCaptureState.includeContent,
      includeMessageText,
      includeRawPayload
    });
  };

  return {
    buildMessageUrl,
    ensureParentChannelForThread,
    ensureReportTarget,
    decrementReportTargetFromRecord,
    getSortedUpdatedLocationIds,
    seedUpdatedLocationsForSafeguard,
    probeNewestMessagesAgainstCheckpointBoundaries,
    decrementCheckpointFromRecord,
    applyLiveRecordToReport,
    drainLiveCaptureUntilSettled,
    drainLiveChannelUpdates
  };
}

module.exports = {
  createLiveReportProjectionService
};
