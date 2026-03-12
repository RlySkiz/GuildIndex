const StatsAggregationService = require('./Stats/StatsAggregationService');
const artifactRebuilder = require('./Stats/ArtifactStatsRebuilder');
const hydrator = require('./Stats/PersistedStatsHydrator');
const runtimeSnapshot = require('./Stats/RuntimeSnapshotService');
const runningStatsFacade = require('./Stats/RunningStatsFacadeService');
const runtimeBootstrap = require('./Stats/RuntimeBootstrapService');

class Stats {
  constructor() {
    this.StatsAggregationService = StatsAggregationService;
    Object.assign(
      this,
      StatsAggregationService,
      artifactRebuilder,
      hydrator,
      runtimeSnapshot,
      runningStatsFacade,
      runtimeBootstrap
    );
  }
}

const stats = new Stats();

module.exports = {
  Stats,
  ...stats
};
