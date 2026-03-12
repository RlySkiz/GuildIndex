const formatting = require('./Common/ValueFormatting');

class Common {
  constructor() {
    Object.assign(this, formatting);
  }
}

const common = new Common();

module.exports = {
  Common,
  ...common
};
