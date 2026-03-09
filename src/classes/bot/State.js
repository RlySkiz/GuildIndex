const stateFiles = require('./State/Files');

class State {
  constructor() {
    Object.assign(this, stateFiles);
  }
}

module.exports = {
  State
};
