function createOptionsService(context = {}) {
  const {
    config,
    store,
    scanLogger,
    runningStats,
    requestPacer,
    rateControlService,
    historyBackfill,
    maybeLogConsoleProgress,
    runtimeState,
    shouldCancelScan,
    emoji,
    stats,
    topSnapshotWriteService,
    liveReportProjectionService,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    createMessageRecord,
    analyzeMessageArtifacts,
    buildCustomEmojiUrl
  } = context;

  const createHistoryMessageScannedHandler = () => (message) => {
    runtimeState.consoleProgressLogger.setActiveLocation(message.channel?.isThread?.() ? 'thread' : 'channel', {
      id: message.channelId,
      name: message.channel?.name || null
    });

    const analysis = analyzeMessageArtifacts(message);
    const reactions = emoji.extractMessageReactions(message, { buildCustomEmojiUrl });
    stats.StatsAggregationService.applyArtifactAnalysisToStats(runningStats, analysis, 'history', reactions);
    enqueueEmojiAssetSizeResolutionFromArtifacts(analysis, reactions);

    stats.StatsAggregationService.updateTopLocationStats(runningStats, {
      locationId: message.channelId,
      name: message.channel?.name || null,
      parentId: message.channel?.parentId || null,
      parentName: message.channel?.parent?.name || null,
      isThread: Boolean(message.channel?.isThread?.()),
      messageDelta: 1,
      emojiDelta: Number(analysis.emojiCount || 0),
      gifDelta: Number(analysis.gifCount || 0)
    });

    stats.StatsAggregationService.updateTopReactedMessages(runningStats, {
      messageId: message.id,
      messageUrl: liveReportProjectionService.buildMessageUrl(message.guildId, message.channelId, message.id),
      channelId: message.channelId,
      channelName: message.channel?.name || null,
      parentId: message.channel?.parentId || null,
      parentName: message.channel?.parent?.name || null,
      isThread: Boolean(message.channel?.isThread?.()),
      reactionCount: reactions.totalReactions
    });

    const persisted = createMessageRecord(message, {
      includeContent: config.includeContent,
      includeMessageText: config.includeMessageText,
      includeRawPayload: config.includeRawPayload,
      extractMessageReactions: (messageRecord) => emoji.extractMessageReactions(messageRecord, { buildCustomEmojiUrl })
    });

    runningStats.totalEstimatedBytes += Number(persisted.estimatedBytes || 0);
    persisted.source = 'history';
    runtimeState.messageAccounting.set(persisted.id, {
      source: 'history',
      record: persisted
    });
    store.queueMessage(persisted);
    store.touchRunUpdatedAt();
    void topSnapshotWriteService.write(message.guildId, false);
    maybeLogConsoleProgress(historyBackfill.formatPhase());
  };

  const createScanOptions = () => ({
    includeContent: config.includeContent,
    maxRetriesPerRequest: config.maxRetriesPerRequest,
    requestOperationTimeoutMs: Math.max(1_000, Number(config.requestOperationTimeoutMs || 20_000)),
    timeoutRetriesPerRequest: Math.max(0, Number(config.timeoutRetriesPerRequest || 1)),
    logger: scanLogger.child('api'),
    shouldCancel: () => shouldCancelScan(),
    ignoredIds: runtimeState.ignoredIds,
    shouldSkipLocation: (locationId, parentId) => (
      (runtimeState.onlyChannelId
        ? (String(locationId || '') !== runtimeState.onlyChannelId && String(parentId || '') !== runtimeState.onlyChannelId)
        : false) ||
      (!runtimeState.onlyChannelId && runtimeState.ignoredIds.has(locationId)) ||
      (!runtimeState.onlyChannelId && runtimeState.ignoredIds.has(parentId)) ||
      runtimeState.deletedLocationIds.has(String(locationId || '')) ||
      runtimeState.deletedLocationIds.has(String(parentId || ''))
    ),
    store,
    onPostScanGapClosed: config.onPostScanGapClosed,
    messagesRootPath: config.messagesRootPath,
    onRateLimit: (event) => rateControlService.recordRateLimitEvent(event, 'scan'),
    onRequestTimeout: (event) => rateControlService.recordRequestTimeoutEvent(event, 'scan'),
    batchProgressTimeoutMs: Math.max(200, Number(config.historyBatchProgressTimeoutMs || 1500)),
    onMessageScanned: createHistoryMessageScannedHandler(),
    onScanLocationChange: (kind, location) => {
      runtimeState.consoleProgressLogger.setActiveLocation(kind, location);
      historyBackfill.setLocation(kind, location);
      maybeLogConsoleProgress(historyBackfill.formatPhase());
    }
  });

  return {
    createScanOptions
  };
}

module.exports = {
  createOptionsService
};
