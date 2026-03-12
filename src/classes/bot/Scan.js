const scanData = require('./Scan/DataService');
const { createDeletionSweepService } = require('./Scan/DeletionSweepService');
const { createLifecycleService } = require('./Scan/LifecycleService');

class Scan {
  constructor() {
    Object.assign(this, scanData, {
      createDeletionSweepService,
      createLifecycleService
    });
  }
}

const scan = new Scan();

module.exports = {
  Scan,
  ...scan
};
