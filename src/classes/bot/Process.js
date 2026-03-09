const { createLifecycleService } = require('./Process/LifecycleService');

class Process {
  createService(context = {}) {
    return createLifecycleService(context);
  }
}

module.exports = {
  Process
};
