const queuePlanning = require('./History/QueuePlanningService');
const startupDelta = require('./History/StartupDeltaService');
const deletionSweep = require('./History/DeletionSweepService');
const tracker = require('./History/HistoryBackfillTrackerService');
const incremental = require('./History/HistoryIncrementalStatusService');
const phaseRunner = require('./History/HistoryPhaseRunnerService');

class History {
  constructor() {
    Object.assign(this, queuePlanning, startupDelta, deletionSweep, tracker, incremental, phaseRunner);
  }

  createHistoryBackfillService(context = {}) {
    const {
      locationById,
      store,
      snowflakeToTimestampMs
    } = context;

    const trackerService = this.createHistoryBackfillTrackerService({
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
}

const history = new History();

module.exports = {
  History,
  ...history
};
