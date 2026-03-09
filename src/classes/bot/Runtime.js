const { createService } = require('./Runtime/Service');

class Runtime {
  createService(context = {}) {
    return createService(context);
  }
}

module.exports = {
  Runtime
};
