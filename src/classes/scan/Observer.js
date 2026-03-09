const observability = require('./Observer/ConsoleProgressLogger');

class Observer {
  constructor() {
    Object.assign(this, observability);
  }
}

const observer = new Observer();

module.exports = {
  Observer,
  ...observer
};
