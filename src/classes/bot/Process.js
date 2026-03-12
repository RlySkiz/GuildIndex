const { createLifecycleService } = require('./Process/LifecycleService');

class Process {
  constructor() {
    this.createService = createLifecycleService;
  }
}

const processRuntime = new Process();

module.exports = {
  Process,
  ...processRuntime
};
