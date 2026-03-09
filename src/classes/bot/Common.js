const formatting = require('./Common/ValueFormatting');

class Common {
  constructor() {
    Object.assign(this, formatting);
  }
}

module.exports = {
  Common
};
