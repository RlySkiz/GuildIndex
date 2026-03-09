const { createService } = require('./Idle/Service');

class Idle {
  createService(context = {}) {
    return createService(context);
  }
}

module.exports = {
  Idle
};
