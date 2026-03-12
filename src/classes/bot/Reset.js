const { createService } = require('./Reset/Service');

class Reset {
  constructor() {
    this.createService = createService;
  }
}

const reset = new Reset();

module.exports = {
  Reset,
  ...reset
};
