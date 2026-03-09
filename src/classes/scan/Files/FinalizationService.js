async function finalizeScanRun(params = {}) {
  const {
    getCancellationRequested,
    maybeLogConsoleProgress,
    startedAtMs,
    liveCaptureState,
    config,
    requestPacer,
    flow,
    channelsReport,
    store,
    topEmojiStatusService,
    phaseStatusUpdater,
    topSnapshotWriteService,
    guild,
    applicationEmojiSyncer,
    flushEmojiAssetSizeResolution,
    markCancellationRequested,
    summary,
    finalThreadEstimate,
    catchup,
    scanOutputService,
    topDisplayConfigService,
    outputContext,
    persistRuntimeSnapshot,
    runningStats
  } = params;

  const finalReportSummary = {
    ...summary,
    totalMessages: Math.max(
      Number(summary?.totalMessages || 0),
      Number(runningStats?.historyMessagesScanned || 0) + Number(runningStats?.liveMessagesApplied || 0)
    ),
    totalEstimatedBytes: Math.max(
      Number(summary?.totalEstimatedBytes || 0),
      Number(runningStats?.totalEstimatedBytes || 0),
      Number(runningStats?.apiPayloadBytes || 0) +
        Number(runningStats?.attachmentBytes || 0) +
        Number(runningStats?.uniqueEmojiAssetBytes || 0)
    ),
    attachmentCount: Math.max(Number(summary?.attachmentCount || 0), Number(runningStats?.attachmentCount || 0)),
    attachmentBytes: Math.max(Number(summary?.attachmentBytes || 0), Number(runningStats?.attachmentBytes || 0)),
    attachmentImageCount: Math.max(Number(summary?.attachmentImageCount || 0), Number(runningStats?.attachmentImageCount || 0)),
    attachmentImageBytes: Math.max(Number(summary?.attachmentImageBytes || 0), Number(runningStats?.attachmentImageBytes || 0)),
    attachmentVideoCount: Math.max(Number(summary?.attachmentVideoCount || 0), Number(runningStats?.attachmentVideoCount || 0)),
    attachmentVideoBytes: Math.max(Number(summary?.attachmentVideoBytes || 0), Number(runningStats?.attachmentVideoBytes || 0)),
    attachmentOtherCount: Math.max(Number(summary?.attachmentOtherCount || 0), Number(runningStats?.attachmentOtherCount || 0)),
    attachmentOtherBytes: Math.max(Number(summary?.attachmentOtherBytes || 0), Number(runningStats?.attachmentOtherBytes || 0)),
    gifCount: Math.max(Number(summary?.gifCount || 0), Number(runningStats?.gifCount || 0)),
    gifBytes: Math.max(Number(summary?.gifBytes || 0), Number(runningStats?.gifBytes || 0)),
    stickerCount: Math.max(Number(summary?.stickerCount || 0), Number(runningStats?.stickerCount || 0)),
    stickerBytes: Math.max(Number(summary?.stickerBytes || 0), Number(runningStats?.stickerBytes || 0)),
    emojiCount: Math.max(Number(summary?.emojiCount || 0), Number(runningStats?.emojiCount || 0)),
    reactionEmojiCount: Math.max(Number(summary?.reactionEmojiCount || 0), Number(runningStats?.reactionEmojiCount || 0)),
    uniqueEmojiCount: Math.max(Number(summary?.uniqueEmojiCount || 0), Number(runningStats?.uniqueEmojiCount || 0)),
    uniqueEmojiAssetBytes: Math.max(
      Number(summary?.uniqueEmojiAssetBytes || summary?.uniqueEmojiBytes || 0),
      Number(runningStats?.uniqueEmojiAssetBytes || 0)
    ),
    apiPayloadBytes: Math.max(Number(summary?.apiPayloadBytes || 0), Number(runningStats?.apiPayloadBytes || 0))
  };

  if (!getCancellationRequested()) {
    maybeLogConsoleProgress('Finalizing', true);
  }

  if (!getCancellationRequested()) {
    const elapsedMinutesForIdle = Math.max(1 / 60, (Date.now() - startedAtMs) / 60_000);
    const liveMessagesPerMinuteAvg = Number(liveCaptureState.totalEnqueued || 0) / elapsedMinutesForIdle;
    const adaptiveIdleRps = Math.max(
      1,
      Math.min(Math.max(1, Number(config.maxDynamicRps || 40)), (liveMessagesPerMinuteAvg / 60) + 1)
    );
    requestPacer.setRequestsPerSecond(adaptiveIdleRps);
  }

  const cancelled = Boolean(getCancellationRequested());
  if (!cancelled) {
    await flow.persistReportTotalsToCheckpoints(channelsReport, store);
  }

  const finalTopEmojiEntries = cancelled
    ? []
    : await topEmojiStatusService.getCachedStatusTopEmojiEntries({
      force: true,
      forceReconcile: true,
      resolveApplicationSync: true
    });

  if (!cancelled) {
    await phaseStatusUpdater.update({
      phase: 'Idle - Check documentation',
      force: true,
      topEmojiEntries: finalTopEmojiEntries,
      extra: {
        threadEstimatedRemaining: finalThreadEstimate.estimatedRemaining,
        threadEstimatedTotal: finalThreadEstimate.estimatedTotal,
        reportSummary: finalReportSummary,
        targetRps: null,
        rateLimitPressurePct: null
      }
    });
    await topSnapshotWriteService.write(guild.id, true);
  }

  await applicationEmojiSyncer.persistQueueState();
  await flushEmojiAssetSizeResolution();

  if (!cancelled) {
    store.markRunFinished();
  } else {
    markCancellationRequested();
    store.markInterrupted();
  }
  await store.flushMessages();
  await store.saveStateQueued();

  const persistedTopAmounts = topDisplayConfigService.readTopAmounts();
  const { output, updaterOutput } = scanOutputService.buildOutputArtifacts({
    ...outputContext,
    catchup,
    finalTopEmojiEntries,
    persistedTopAmounts,
    summary: finalReportSummary,
    finalThreadEstimate,
    channelsReport
  });

  if (!cancelled) {
    await scanOutputService.writeUpdaterOutput(config.outputPath, updaterOutput);
    await persistRuntimeSnapshot({
      force: true,
      reportSummary: finalReportSummary
    });
  }

  return output;
}

module.exports = {
  finalizeScanRun
};
