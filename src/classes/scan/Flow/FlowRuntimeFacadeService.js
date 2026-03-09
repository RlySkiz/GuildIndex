function createFlowRuntimeFacadeService(context = {}) {
  const {
    fetchAllMessagesService,
    fetchMessagesAfterService,
    upsertThreadReportService,
    collectThreadsByParentService,
    requiresFullHistoryBackfillService,
    scanThreadService,
    recordFirstBoundaryCandidateService,
    recordRunBoundaryNewestCandidateService,
    scanChannelService,
    executeWithRateLimitRetry,
    estimateMessageSize,
    toChannelDescriptor,
    isThreadCapableParent,
    getOrCreateThreadCollection,
    resolveCheckpointNewestSeenId,
    getThreadApiMessageCount,
    queueReadStateRecord,
    snowflakeToBigInt,
    snowflakeToTimestampMs,
    sortSnowflakesAscending,
    sortLocationsByResumeOldestFirst,
    isMessageContainerChannel
  } = context;

  const fetchAllMessages = async (messageManager, requestPacer, options = {}) =>
    fetchAllMessagesService(messageManager, requestPacer, executeWithRateLimitRetry, {
      ...options,
      estimateMessageSize
    });

  const fetchMessagesAfter = async (messageManager, afterId, requestPacer, options = {}) =>
    fetchMessagesAfterService(messageManager, afterId, requestPacer, executeWithRateLimitRetry, {
      ...options,
      estimateMessageSize
    });

  const upsertThreadReport = (channelsReport, parentChannel, threadReport) =>
    upsertThreadReportService(channelsReport, parentChannel, threadReport, toChannelDescriptor);

  const collectThreadsByParent = async (guild, channels, errors, requestPacer, options = {}) =>
    collectThreadsByParentService(guild, channels, errors, requestPacer, options, {
      executeWithRateLimitRetry,
      isThreadCapableParent,
      getOrCreateThreadCollection
    });

  const tryJoinThread = async (thread, errors, requestPacer, options = {}) => {
    if (thread.joined || !thread.joinable) {
      return;
    }

    try {
      await executeWithRateLimitRetry(() => thread.join(), requestPacer, options);
    } catch (error) {
      errors.push(`Thread join failed for ${thread.name} (${thread.id}): ${error.message}`);
    }
  };

  const requiresFullHistoryBackfill = (checkpoint = {}) =>
    requiresFullHistoryBackfillService(checkpoint, resolveCheckpointNewestSeenId);

  const recordFirstBoundaryCandidate = (boundary = [], message = null, limit = 10) =>
    recordFirstBoundaryCandidateService(boundary, message, limit, snowflakeToTimestampMs);

  const recordRunBoundaryNewestCandidate = (boundary = [], message = null, limit = 10) =>
    recordRunBoundaryNewestCandidateService(boundary, message, limit, snowflakeToTimestampMs);

  const loadFirstBoundaryForLocation = async (store, checkpoint = {}, location = {}) => {
    void location;
    return Array.isArray(checkpoint?.first10MessageIds)
      ? checkpoint.first10MessageIds.map((id) => ({ id: String(id), createdTimestamp: null }))
      : [];
  };

  const persistFirstBoundaryForLocation = async (store, location = {}, boundary = []) => {
    const channelId = String(location?.channelId || '').trim();
    const parentId = String(location?.parentId || '').trim() || null;
    if (!store || !channelId) {
      return;
    }

    const nextFirst10 = Array.isArray(boundary)
      ? boundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean).slice(0, 10)
      : [];
    const checkpoint = store.getCheckpoint(channelId) || {};
    const type = String(checkpoint?.type || (parentId ? 'thread' : 'channel'));
    const name = String(checkpoint?.name || `${type}-${channelId}`);

    store.upsertCheckpoint(channelId, {
      id: channelId,
      type,
      name,
      parentId: parentId || checkpoint?.parentId || null,
      first10MessageIds: nextFirst10
    });
  };

  const persistFirstBoundaryTempForLocation = async (store, location = {}, boundary = []) => {
    void store;
    void location;
    void boundary;
  };

  const scanThread = async (thread, requestPacer, options = {}) =>
    scanThreadService(thread, requestPacer, options, {
      requiresFullHistoryBackfill,
      tryJoinThread,
      loadFirstBoundaryForLocation,
      getThreadApiMessageCount,
      toChannelDescriptor,
      fetchAllMessages,
      snowflakeToBigInt,
      recordFirstBoundaryCandidate,
      queueReadStateRecord
    });

  const scanChannel = async (channel, threadMap, requestPacer, options = {}) =>
    scanChannelService(channel, threadMap, requestPacer, options, {
      requiresFullHistoryBackfill,
      isMessageContainerChannel,
      loadFirstBoundaryForLocation,
      fetchAllMessages,
      recordFirstBoundaryCandidate,
      estimateMessageSize,
      snowflakeToBigInt,
      queueReadStateRecord,
      persistFirstBoundaryForLocation,
      sortSnowflakesAscending,
      scanThread,
      sortLocationsByResumeOldestFirst,
      snowflakeToTimestampMs,
      toChannelDescriptor
    });

  return {
    fetchAllMessages,
    fetchMessagesAfter,
    upsertThreadReport,
    collectThreadsByParent,
    tryJoinThread,
    requiresFullHistoryBackfill,
    scanThread,
    recordFirstBoundaryCandidate,
    recordRunBoundaryNewestCandidate,
    loadFirstBoundaryForLocation,
    persistFirstBoundaryForLocation,
    persistFirstBoundaryTempForLocation,
    scanChannel
  };
}

module.exports = {
  createFlowRuntimeFacadeService
};
