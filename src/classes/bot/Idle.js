const { createService } = require('./Idle/Service');

class Idle {
  constructor() {
    this.createService = createService;
  }
}

const idle = new Idle();

module.exports = {
  Idle,
  ...idle
};
