const commandRuntime = require('./Command/RuntimeService');

class Command {
  constructor() {
    Object.assign(this, commandRuntime);
  }
}

module.exports = {
  Command
};
