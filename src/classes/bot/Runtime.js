const { createBootstrapRuntime } = require('./Runtime/BootstrapService');

class Runtime {
  constructor() {
    this.createBootstrapRuntime = createBootstrapRuntime;
  }
}

const runtime = new Runtime();

module.exports = {
  Runtime,
  ...runtime
};
