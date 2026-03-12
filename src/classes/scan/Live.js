const liveHandlers = require('./Live/LiveEventHandlersService');
const LiveCaptureService = require('./Live/LiveCaptureService');
const liveProjection = require('./Live/LiveReportProjectionService');
const liveCatchup = require('./Live/LiveCatchupPhaseService');

class Live {
  constructor() {
    Object.assign(this, liveHandlers, LiveCaptureService, liveProjection, liveCatchup);
  }
}

const live = new Live();

module.exports = {
  Live,
  ...live
};
