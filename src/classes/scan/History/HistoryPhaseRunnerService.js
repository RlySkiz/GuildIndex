const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/history' });

async function runHistoryBackfillQueue(params = {}) {
  const {
    historyBackfillQueue,
    shouldCancelScan,
    consoleProgressLogger,
    historyBackfill,
    maybeLogConsoleProgress,
    scanChannel,
    threadMap,
    requestPacer,
    scanOptions,
    ignoredIds,
    channelsReport,
    channelsDoneState,
    store,
    phaseStatusUpdater
  } = params;

  for (const channel of historyBackfillQueue) {
    if (shouldCancelScan()) {
      break;
    }

    consoleProgressLogger.setActiveLocation('channel', {
      id: channel.id,
      name: channel.name
    });
    historyBackfill.setLocation('channel', {
      id: channel.id,
      name: channel.name,
      createdTimestamp: Number(channel.createdTimestamp || Date.now())
    });
    if (channelsDoneState.value === 0) {
      await phaseStatusUpdater.update({
        phase: historyBackfill.formatPhase(),
        force: true
      });
    }
    maybeLogConsoleProgress(historyBackfill.formatPhase(), channelsDoneState.value === 0);

    const report = await scanChannel(channel, threadMap, requestPacer, scanOptions);
    if (shouldCancelScan()) {
      throw new Error('__SCAN_CANCELLED__');
    }
    if (!ignoredIds.has(channel.id)) {
      channelsReport.push(report);
    }
    historyBackfill.markCompleted(channel.id);
    channelsDoneState.value += ignoredIds.has(channel.id) ? 0 : 1;
    store.touchRunUpdatedAt();
    await store.saveStateQueued();

    await phaseStatusUpdater.update({
      phase: historyBackfill.formatPhase()
    });
  }
}

async function runStartupDeltaAndPrepareQueue(params = {}) {
  const {
    initPhaseStatusService,
    history,
    guild,
    allChannels,
    threadMap,
    requestPacer,
    scanOptions,
    readRecentStoredMessageRecordsFromShards,
    flow,
    flowRuntimeFacadeService,
    ignoredIds,
    consoleProgressLogger,
    maybeLogConsoleProgress,
    liveCaptureState,
    store,
    onlyChannelId,
    globalErrors,
    historyBackfillChannelsTotalState,
    historyBackfill,
    activateBackfillChannel,
    startupBacklogRecords = [],
    phaseStatusUpdater
  } = params;

  let startupDelta = {
    channelDeltaMessages: 0,
    threadDeltaMessages: 0,
    totalDeltaMessages: 0,
    channelTargets: 0,
    channelProcessed: 0,
    threadTargets: 0,
    threadProcessed: 0,
    sweepChecked: 0,
    sweepDeleted: 0
  };

  if (Array.isArray(startupBacklogRecords) && startupBacklogRecords.length > 0) {
    await initPhaseStatusService.updateInitializationPhase('Running startup delta backfill');
    let lastStartupDeltaProgressAt = 0;
    startupDelta = await history.runStartupDeltaBackfill(guild, allChannels, threadMap, requestPacer, {
      ...scanOptions,
      getStoredHeadBoundaryIds: flow.getStoredHeadBoundaryIds,
      resolveCheckpointHeadBoundaryAnchorId: flow.resolveCheckpointHeadBoundaryAnchorId,
      readRecentStoredMessageRecordsFromShards,
      resolveCheckpointNewestSeenId: flow.resolveCheckpointNewestSeenId,
      loadFirstBoundaryForLocation: flowRuntimeFacadeService.loadFirstBoundaryForLocation,
      fetchMessagesAfter: flowRuntimeFacadeService.fetchMessagesAfter,
      fetchMessagesFromHeadUntilBoundary: flowRuntimeFacadeService.fetchMessagesFromHeadUntilBoundary,
      fetchMessageIfExists: flowRuntimeFacadeService.fetchMessageIfExists,
      recordDeltaBoundaryNewestCandidate: flow.recordDeltaBoundaryNewestCandidate,
      recordLastScannedCandidate: flow.recordLastScannedCandidate,
      persistFirstBoundaryForLocation: flowRuntimeFacadeService.persistFirstBoundaryForLocation,
      findLocationSnapshotFallbackBoundary: params.findLocationSnapshotFallbackBoundary,
      runQuickDeletionSweepForLocation: (locationRef, locationId, recentRecordsByLocation, storeRef, parentId = null) =>
        history.runQuickDeletionSweepForLocation(
          locationRef,
          locationId,
          recentRecordsByLocation,
          storeRef,
          parentId,
          { messagesRootPath: scanOptions.messagesRootPath }
        ),
      queueReadStateRecord: flow.queueReadStateRecord,
      getThreadApiMessageCount: history.getThreadApiMessageCount,
      tryJoinThread: flowRuntimeFacadeService.tryJoinThread,
      isMessageContainerChannel: flow.isMessageContainerChannel,
      startupBacklogRecords,
      ignoredIds,
      onProgress: async (progress = {}) => {
        const now = Date.now();
        if ((now - lastStartupDeltaProgressAt) < 1500) {
          return;
        }
        lastStartupDeltaProgressAt = now;

        const channelProcessed = Number(progress.channelProcessed || 0);
        const channelTargets = Number(progress.channelTargets || 0);
        const threadProcessed = Number(progress.threadProcessed || 0);
        const threadTargets = Number(progress.threadTargets || 0);
        const totalDelta = Number(progress.totalDeltaMessages || 0);

        const label = `Startup delta backfill (${channelProcessed}/${channelTargets} channels, ${threadProcessed}/${threadTargets} threads, +${totalDelta} msgs)`;
        await initPhaseStatusService.updateInitializationPhase(label);
      }
    });
  }

  consoleProgressLogger.setActiveLocation('queue-prep', {
    id: 'history-backfill',
    name: 'history-backfill-queue'
  });
  maybeLogConsoleProgress('Preparing history backfill queue', true);

  const historyBackfillQueue = history.buildHistoryBackfillQueue(allChannels, store, {
    ignoredIds,
    onlyChannelId,
    liveCaptureState,
    threadMap,
    startupBacklogRecords
  });
  const queueSummary = history.summarizeHistoryBackfillQueue(allChannels, store, {
    ignoredIds,
    onlyChannelId,
    liveCaptureState,
    threadMap,
    startupBacklogRecords
  });
  historyBackfillChannelsTotalState.value = Number(queueSummary.total || 0);

  await initPhaseStatusService.updateInitializationPhase(
    `Preparing history backfill queue (${queueSummary.full} new, ${queueSummary.incremental} unfinished, ${queueSummary.completed} already-complete)`,
    { logToConsole: false }
  );
  logger.info(
    `init backfill queue ready: total=${queueSummary.total}, incremental=${queueSummary.incremental}, ` +
    `full=${queueSummary.full}, completed=${queueSummary.completed}`
  );

  globalErrors.push(
    `Startup delta backfill applied messages: ${startupDelta.totalDeltaMessages} (channels=${startupDelta.channelDeltaMessages}, threads=${startupDelta.threadDeltaMessages}, deletion-sweep checked=${startupDelta.sweepChecked || 0}, deleted=${startupDelta.sweepDeleted || 0})`
  );

  const firstBackfillChannel = historyBackfillQueue.find((channel) => {
    if (!channel?.id || !flow.isMessageContainerChannel(channel)) {
      return false;
    }
    const channelId = String(channel.id || '').trim();
    if (!channelId) {
      return false;
    }
    if (onlyChannelId) {
      return channelId === String(onlyChannelId);
    }
    return !ignoredIds.has(channelId) && !ignoredIds.has(String(channel.parentId || ''));
  }) || null;

  if (firstBackfillChannel) {
    activateBackfillChannel(firstBackfillChannel);
    if (phaseStatusUpdater?.update) {
      await phaseStatusUpdater.update({
        phase: historyBackfill.formatPhase(),
        force: true
      });
    }
  }

  historyBackfill.startStatusLoop(() => {
    maybeLogConsoleProgress(historyBackfill.formatPhase(), false);
    void params.historyIncrementalStatusService.maybeUpdateIncrementalStatus(historyBackfill.formatPhase());
  }, 2000);

  return {
    startupDelta,
    historyBackfillQueue,
    queueSummary
  };
}

async function prepareHistoryPhase(params = {}) {
  const {
    history,
    store,
    threadMap,
    liveCaptureState,
    liveReportProjectionService,
    allChannels,
    ignoredIds,
    onlyChannelId,
    startupBacklogRecords = []
  } = params;

  const hadExistingHistoryBeforeSeed = (
    Number(store.getTotalStoredMessages?.() || 0) > 0 ||
    Number(store.getCheckpointCount?.() || 0) > 0
  );

  const seededThreadEstimateCheckpoints = history.seedThreadEstimateCheckpoints(threadMap, store);
  if (seededThreadEstimateCheckpoints > 0) {
    await store.saveStateQueued();
  }

  const hasExistingHistory = Boolean(hadExistingHistoryBeforeSeed);
  const hasStartupChannelUpdates = liveCaptureState.updatedLocationIds.size > 0;
  const hasStartupBacklogRecords = Array.isArray(startupBacklogRecords) && startupBacklogRecords.length > 0;
  let seededLocationCount = 0;
  if (!hasStartupChannelUpdates && hasExistingHistory && hasStartupBacklogRecords) {
    seededLocationCount = liveReportProjectionService.seedUpdatedLocationsForSafeguard(
      liveCaptureState,
      allChannels,
      threadMap,
      { ignoredIds, onlyChannelId }
    );
    if (seededLocationCount > 0) {
      logger.info(
        `init channel_updates empty with existing history; ` +
        `queued safeguard update checks for ${seededLocationCount} channel/thread locations.`
      );
    }
  }

  return {
    hadExistingHistoryBeforeSeed,
    seededThreadEstimateCheckpoints,
    hasExistingHistory,
    hasStartupChannelUpdates,
    seededLocationCount
  };
}

async function runRetryRounds(params = {}) {
  const {
    retryRounds,
    shouldCancelScan,
    collectRetryTargets,
    allChannels,
    threadMap,
    store,
    ignoredIds,
    globalErrors,
    consoleProgressLogger,
    maybeLogConsoleProgress,
    scanChannel,
    scanThread,
    requestPacer,
    scanOptions,
    upsertChannelReport,
    upsertThreadReport,
    channelsReport,
    phaseStatusUpdater
  } = params;

  for (let retryRound = 1; retryRound <= retryRounds; retryRound += 1) {
    if (shouldCancelScan()) {
      break;
    }

    let { channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds);
    if (!channelTargets.length && !threadTargets.length) {
      break;
    }

    globalErrors.push(
      `Retry round ${retryRound}: channels=${channelTargets.length}, threads=${threadTargets.length}`
    );

    for (const channelTarget of channelTargets) {
      if (shouldCancelScan()) {
        break;
      }

      if (ignoredIds.has(channelTarget.id)) {
        continue;
      }

      consoleProgressLogger.setActiveLocation('channel-retry', {
        id: channelTarget.id,
        name: channelTarget.name
      });
      maybeLogConsoleProgress(`Retry Round ${retryRound}`);

      const retriedReport = await scanChannel(channelTarget, threadMap, requestPacer, scanOptions);
      if (shouldCancelScan()) {
        throw new Error('__SCAN_CANCELLED__');
      }
      upsertChannelReport(channelsReport, retriedReport);
      store.touchRunUpdatedAt();

      ({ channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds));
      await phaseStatusUpdater.update({
        phase: `Retry Round ${retryRound}`,
        extra: {
          retryPendingChannels: channelTargets.length,
          retryPendingThreads: threadTargets.length
        }
      });
    }

    for (const threadTarget of threadTargets) {
      if (shouldCancelScan()) {
        break;
      }

      const parentChannel = allChannels.find((item) => item.id === threadTarget.parentId);
      if (!parentChannel) {
        continue;
      }
      if (ignoredIds.has(threadTarget.id) || ignoredIds.has(threadTarget.parentId)) {
        continue;
      }

      consoleProgressLogger.setActiveLocation('thread-retry', {
        id: threadTarget.id,
        name: threadTarget.name
      });
      maybeLogConsoleProgress(`Retry Round ${retryRound}`);

      const retriedThreadReport = await scanThread(threadTarget, requestPacer, scanOptions);
      if (shouldCancelScan()) {
        throw new Error('__SCAN_CANCELLED__');
      }
      upsertThreadReport(channelsReport, parentChannel, retriedThreadReport);
      store.touchRunUpdatedAt();

      ({ channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds));
      await phaseStatusUpdater.update({
        phase: `Retry Round ${retryRound}`,
        extra: {
          retryPendingChannels: channelTargets.length,
          retryPendingThreads: threadTargets.length
        }
      });
    }

    await store.saveStateQueued();
    await phaseStatusUpdater.update({
      phase: `Retry Round ${retryRound}`,
      force: true
    });
  }
}

module.exports = {
  prepareHistoryPhase,
  runStartupDeltaAndPrepareQueue,
  runHistoryBackfillQueue,
  runRetryRounds
};
