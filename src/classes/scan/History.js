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
}

const history = new History();

module.exports = {
  History,
  ...history
};
