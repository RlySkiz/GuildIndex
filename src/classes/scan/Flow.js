const messageFetch = require('./Flow/MessageFetchService');
const boundary = require('./Flow/BoundaryService');
const reportState = require('./Flow/ReportStateService');
const scanLocation = require('./Flow/LocationService');
const threadScan = require('./Flow/ThreadScanService');
const threadDiscovery = require('./Flow/ThreadDiscoveryService');
const channelScan = require('./Flow/ChannelScanService');
const summary = require('./Flow/SummaryCheckpointService');
const guildStructure = require('./Flow/GuildStructureService');
const runtimeFacade = require('./Flow/FlowRuntimeFacadeService');
const executionContext = require('./Flow/ExecutionContextService');
const clientLifecycle = require('./Flow/ClientLifecycleService');
const runtimeState = require('./Flow/RuntimeStateService');

class Flow {
  constructor() {
    Object.assign(
      this,
      messageFetch,
      boundary,
      reportState,
      scanLocation,
      threadScan,
      threadDiscovery,
      channelScan,
      summary,
      guildStructure,
      runtimeFacade,
      executionContext,
      clientLifecycle,
      runtimeState
    );
  }
}

const flow = new Flow();

module.exports = {
  Flow,
  ...flow
};
