const commandRuntime = require('./Command/RuntimeService');
const commandContext = require('./Command/ContextService');

class Command {
  constructor() {
    Object.assign(this, commandRuntime, commandContext);
  }
}

const command = new Command();

module.exports = {
  Command,
  ...command
};
