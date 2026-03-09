const rateControl = require('./Pacing/RateControlService');
const apiBucketRouter = require('./Pacing/ApiBucketRouter');

class Pacing {
  constructor() {
    Object.assign(this, rateControl, apiBucketRouter);
  }
}

const pacing = new Pacing();

module.exports = {
  Pacing,
  ...pacing
};
