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

  const finalReportSummary = scanOutputService.buildPersistedSummary(summary, runningStats);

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

  await persistRuntimeSnapshot({
    force: true,
    reportSummary: finalReportSummary
  });

  if (!cancelled) {
    await scanOutputService.writeUpdaterOutput(config.outputPath, updaterOutput);
  }

  return output;
}

module.exports = {
  finalizeScanRun
};
