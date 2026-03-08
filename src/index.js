const { resolveConfig } = require('./config');
const { runGuildScan } = require('./scan/scanner');

module.exports = {
  resolveConfig,
  runGuildScan
};
