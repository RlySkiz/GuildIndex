const liveHandlers = require('./Live/LiveEventHandlersService');
const LiveCaptureService = require('./Live/LiveCaptureService');
const liveProjection = require('./Live/LiveReportProjectionService');
const liveCatchup = require('./Live/LiveCatchupPhaseService');

class Live {
  constructor() {
    Object.assign(this, liveHandlers, liveProjection, liveCatchup);
    this.LiveCaptureService = LiveCaptureService;
  }

  createLiveService() {
    return {
      LiveCaptureService: this.LiveCaptureService,
      createLiveEventHandlers: this.createLiveEventHandlers,
      createLiveReportProjectionService: this.createLiveReportProjectionService
    };
  }
}

const live = new Live();

module.exports = {
  Live,
  ...live
};
