const { Status } = require('../Status');
const { Top } = require('../Top');
const { Emoji } = require('../Emoji');
const { Stats } = require('../Stats');
const { Helper } = require('../../../util/Helper');

const status = new Status();
const top = new Top();
const emoji = new Emoji();
const stats = new Stats();

const statusContentBuilder = status.createStatusContentBuilder({
  formatLocalizedDecimal: Helper.formatLocalizedDecimal,
  formatGroupedNumber: Helper.formatGroupedNumber,
  getTopEmojis: top.getTopEmojis,
  getTopPostedLocations: stats.StatsAggregationService.getTopPostedLocations,
  getTopReactedMessages: stats.StatsAggregationService.getTopReactedMessages,
  parseCustomEmojiToken: emoji.parseCustomEmojiToken,
  normalizeAttachmentTotals: stats.StatsAggregationService.normalizeAttachmentTotals,
  formatBytes: Helper.formatBytes,
  resolvePreferredTopEmojiDisplay: top.resolvePreferredTopEmojiDisplay,
  formatLocationDisplayName: top.formatLocationDisplayName
});

function buildStatusContent(params = {}) {
  return statusContentBuilder.buildStatusContent(params);
}

module.exports = {
  buildStatusContent
};
