function summarizeCatchup(catchupByLocation = {}, catchupFromQueue = {}) {
  return {
    catchupMessages: Number(catchupByLocation.catchupMessages || 0) + Number(catchupFromQueue.catchupMessages || 0),
    catchupBytes: Number(catchupByLocation.catchupBytes || 0) + Number(catchupFromQueue.catchupBytes || 0),
    queueIterations: Number(catchupByLocation.queueIterations || 0) + Number(catchupFromQueue.queueIterations || 0),
    channelsWithUpdates: Array.isArray(catchupByLocation.channelsWithUpdates) ? catchupByLocation.channelsWithUpdates : [],
    enqueuedMessages: Math.max(
      Number(catchupByLocation.enqueuedMessages || 0),
      Number(catchupFromQueue.enqueuedMessages || 0)
    ),
    dedupedMessages: Math.max(
      Number(catchupByLocation.dedupedMessages || 0),
      Number(catchupFromQueue.dedupedMessages || 0)
    ),
    processedMessages: Number(catchupByLocation.processedMessages || 0) + Number(catchupFromQueue.processedMessages || 0),
    skippedAlreadyScanned: Number(catchupByLocation.skippedAlreadyScanned || 0) + Number(catchupFromQueue.skippedAlreadyScanned || 0),
    skippedIgnored: Number(catchupByLocation.skippedIgnored || 0) + Number(catchupFromQueue.skippedIgnored || 0),
    appliedMessages: Number(catchupByLocation.appliedMessages || 0) + Number(catchupFromQueue.appliedMessages || 0),
    remainingQueue: Number(catchupFromQueue.remainingQueue || catchupByLocation.remainingQueue || 0)
  };
}

async function runLiveCatchupPhase(params = {}) {
  const {
    liveReportProjectionService,
    channelsReport,
    liveCaptureState,
    runningStats,
    guild,
    requestPacer,
    scanOptions,
    store,
    config,
    shouldCancelScan,
    ignoredIds,
    onlyChannelId,
    enqueueEmojiAssetSizeResolutionFromArtifacts,
    messageAccounting,
    maybeLogConsoleProgress,
    getCancellationRequested,
    phaseStatusUpdater,
    top,
    topDisplayConfigService
  } = params;

  const recordApplied = (record) => {
    messageAccounting.set(record.id, {
      source: 'live',
      record
    });
  };

  const catchupByLocation = await liveReportProjectionService.drainLiveChannelUpdates(
    channelsReport,
    liveCaptureState,
    runningStats,
    {
      guild,
      requestPacer,
      requestOptions: scanOptions,
      store,
      firstBoundaryReplaceThreshold: Math.max(10, Number(config.firstBoundaryReplaceThreshold || 2000)),
      shouldCancel: shouldCancelScan,
      ignoredIds,
      onlyChannelId,
      includeMessageText: config.includeMessageText,
      includeRawPayload: config.includeRawPayload,
      onEmojiAssetRefs: enqueueEmojiAssetSizeResolutionFromArtifacts,
      onRecordApplied: recordApplied,
      onProgress: async () => {
        store.touchRunUpdatedAt();
        maybeLogConsoleProgress(getCancellationRequested() ? 'Stopping...' : 'Live Channel Catch-up');
        const stopping = Boolean(getCancellationRequested());
        await phaseStatusUpdater.update({
          phase: stopping ? 'Stopping...' : 'Live Catch-up Convergence',
          topEmojiEntries: stopping
            ? top.getTopEmojis(runningStats, topDisplayConfigService.getStatusTopEmojiLimit(20))
            : null
        });
      }
    }
  );

  const catchupFromQueue = !getCancellationRequested()
    ? await liveReportProjectionService.drainLiveCaptureUntilSettled(
      channelsReport,
      liveCaptureState,
      runningStats,
      {
        ignoredIds,
        onlyChannelId,
        onEmojiAssetRefs: enqueueEmojiAssetSizeResolutionFromArtifacts,
        catchupIdleMs: Math.max(200, Number(config.catchupIdleMs || 3000)),
        catchupPollMs: Math.max(100, Number(config.catchupPollMs || 500)),
        onRecordApplied: recordApplied,
        onProgress: async () => {
          store.touchRunUpdatedAt();
          maybeLogConsoleProgress('Live Catch-up Final Pass');
          await phaseStatusUpdater.update({
            phase: 'Live Catch-up Final Pass'
          });
        }
      }
    )
    : {
      catchupMessages: 0,
      catchupBytes: 0,
      queueIterations: 0,
      enqueuedMessages: liveCaptureState.totalEnqueued,
      dedupedMessages: liveCaptureState.totalDeduped,
      processedMessages: 0,
      skippedAlreadyScanned: 0,
      skippedIgnored: 0,
      appliedMessages: 0,
      remainingQueue: liveCaptureState.queue.size
    };

  return summarizeCatchup(catchupByLocation, catchupFromQueue);
}

module.exports = {
  summarizeCatchup,
  runLiveCatchupPhase
};
