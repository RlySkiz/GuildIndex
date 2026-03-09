const { createService } = require('./Reset/Service');

class Reset {
  createService(context = {}) {
    return createService(context);
  }
}

module.exports = {
  Reset
};
