const statusMessage = require('./Status/StatusMessageHandler');
const statusContent = require('./Status/StatusContentBuilder');
const statusHeartbeat = require('./Status/StatusHeartbeatService');
const initPhase = require('./Status/InitializationPhaseStatusService');

class Status {
  constructor() {
    Object.assign(this, statusMessage, statusContent, statusHeartbeat, initPhase);
    this.createStatusService = (context = {}) => {
      const {
        persistRuntimeSnapshot,
        shouldSkipHeartbeat,
        statusContentBuilderDependencies = {},
        statusReporterDependencies = {}
      } = context;

      let statusContentBuilder = null;
      const statusHeartbeatService = this.createStatusHeartbeatService({
        persistRuntimeSnapshot,
        shouldSkipHeartbeat
      });

      const buildStatusContent = (params = {}) => {
        if (!statusContentBuilder) {
          statusContentBuilder = this.createStatusContentBuilder(statusContentBuilderDependencies);
        }
        return statusContentBuilder.buildStatusContent(params);
      };

      const createStatusReporter = (reporterContext = {}) => {
        return this.createStatusMessageHandler({
          ...reporterContext,
          ...statusReporterDependencies
        });
      };

      const updateStatus = (statusReporter, payload, force = false) =>
        statusHeartbeatService.updateStatus(statusReporter, payload, force);

      const startStatusHeartbeat = (statusReporter) => {
        statusHeartbeatService.startHeartbeat(statusReporter);
      };

      const stopStatusHeartbeat = () => {
        statusHeartbeatService.stopHeartbeat();
      };

      const setLatestStatusPayload = (payload) => {
        statusHeartbeatService.setLatestPayload(payload);
      };

      return {
        buildStatusContent,
        createStatusReporter,
        updateStatus,
        startStatusHeartbeat,
        stopStatusHeartbeat,
        setLatestStatusPayload,
        createInitializationPhaseStatusService: this.createInitializationPhaseStatusService
      };
    };
  }
}

const status = new Status();

module.exports = {
  Status,
  ...status
};
