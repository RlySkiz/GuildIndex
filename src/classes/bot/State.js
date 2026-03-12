const stateFiles = require('./State/Files');

class State {
  constructor() {
    Object.assign(this, stateFiles);
  }
}

const state = new State();

module.exports = {
  State,
  ...state
};
