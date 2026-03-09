const pathService = require('./PathService');
const readService = require('./ReadService');
const writeService = require('./WriteService');

module.exports = {
  ...pathService,
  ...readService,
  ...writeService
};
