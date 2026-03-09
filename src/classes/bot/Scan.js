const scanData = require('./Scan/DataService');
const { createDeletionSweepService } = require('./Scan/DeletionSweepService');
const { createLifecycleService } = require('./Scan/LifecycleService');

class Scan {
  constructor() {
    Object.assign(this, scanData);
  }

  createDeletionSweepService(context = {}) {
    return createDeletionSweepService(context);
  }

  createLifecycleService(context = {}) {
    return createLifecycleService(context);
  }
}

module.exports = {
  Scan
};
