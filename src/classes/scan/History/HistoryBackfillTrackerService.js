function createHistoryBackfillTrackerService({ locationById, store, snowflakeToTimestampMs }) {
  let historyBackfillLocation = null;

  const clampPercent = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return 0;
    }
    return Math.max(0, Math.min(100, numeric));
  };

  const setLocation = (kind, location) => {
    const locationId = String(location?.id || '').trim();
    if (!locationId) {
      return;
    }

    const reference = locationById.get(locationId) || {};
    const checkpoint = store.getCheckpoint(locationId) || {};
    const createdAtMs = Math.max(
      0,
      Number(location?.createdTimestamp || reference.createdTimestamp || snowflakeToTimestampMs(locationId) || Date.now())
    );
    const checkpointNewestTs = checkpoint.newestSeenId ? snowflakeToTimestampMs(checkpoint.newestSeenId) : null;
    const newestBoundaryTs = Math.max(createdAtMs + 1, Number(checkpointNewestTs || Date.now()));
    const checkpointCursorTs = checkpoint.resumeBeforeId ? snowflakeToTimestampMs(checkpoint.resumeBeforeId) : null;
    const cursorTs = Math.max(createdAtMs, Number(checkpointCursorTs || newestBoundaryTs));

    historyBackfillLocation = {
      kind,
      id: locationId,
      name: String(location?.name || reference.name || `${kind}-${locationId}`),
      createdAtMs,
      newestBoundaryTs,
      cursorTs,
      completed: Boolean(checkpoint.completed)
    };
  };

  const updateProgress = (progress = {}) => {
    if (!historyBackfillLocation) {
      return;
    }

    if (progress?.resumeBeforeId) {
      const nextCursorTs = snowflakeToTimestampMs(progress.resumeBeforeId);
      historyBackfillLocation.cursorTs = Math.max(historyBackfillLocation.createdAtMs, Number(nextCursorTs || historyBackfillLocation.cursorTs));
    }
  };

  const markCompleted = (locationId) => {
    const normalizedId = String(locationId || '').trim();
    if (!historyBackfillLocation || !normalizedId || historyBackfillLocation.id !== normalizedId) {
      return;
    }
    historyBackfillLocation.completed = true;
  };

  const getCoveragePercent = () => {
    if (!historyBackfillLocation) {
      return null;
    }

    if (historyBackfillLocation.completed) {
      return 100;
    }

    const denominator = Number(historyBackfillLocation.newestBoundaryTs || 0) - Number(historyBackfillLocation.createdAtMs || 0);
    if (!Number.isFinite(denominator) || denominator <= 0) {
      return null;
    }

    const numerator = Number(historyBackfillLocation.newestBoundaryTs || 0) - Number(historyBackfillLocation.cursorTs || historyBackfillLocation.newestBoundaryTs || 0);
    return clampPercent((numerator / denominator) * 100);
  };

  const formatPhase = () => {
    if (!historyBackfillLocation?.id) {
      return 'History Backfill';
    }

    const coverage = getCoveragePercent();
    const coverageLabel = Number.isFinite(Number(coverage))
      ? String(Math.round(Number(coverage)))
      : '0';
    return `History Backfill - <#${historyBackfillLocation.id}> (History ${coverageLabel}%)`;
  };

  return {
    setLocation,
    updateProgress,
    markCompleted,
    getCoveragePercent,
    formatPhase
  };
}

function createHistoryBackfillService(context = {}) {
  const {
    locationById,
    store,
    snowflakeToTimestampMs
  } = context;

  const trackerService = createHistoryBackfillTrackerService({
    locationById,
    store,
    snowflakeToTimestampMs
  });

  let statusInterval = null;

  const setLocation = trackerService.setLocation.bind(trackerService);
  const updateProgress = trackerService.updateProgress.bind(trackerService);
  const markCompleted = trackerService.markCompleted.bind(trackerService);
  const getCoveragePercent = trackerService.getCoveragePercent.bind(trackerService);
  const formatPhase = trackerService.formatPhase.bind(trackerService);

  const stopStatusLoop = () => {
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
    }
  };

  const startStatusLoop = (onTick, intervalMs = 2000) => {
    stopStatusLoop();
    statusInterval = setInterval(() => {
      try {
        onTick?.();
      } catch {
      }
    }, Math.max(250, Number(intervalMs || 2000)));
  };

  return {
    setLocation,
    updateProgress,
    markCompleted,
    getCoveragePercent,
    formatPhase,
    startStatusLoop,
    stopStatusLoop
  };
}

module.exports = {
  createHistoryBackfillTrackerService,
  createHistoryBackfillService
};
