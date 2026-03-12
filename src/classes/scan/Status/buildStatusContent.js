const status = require('../Status');
const top = require('../Top');
const emoji = require('../Emoji');
const stats = require('../Stats');
const { DISCORD_MESSAGE_MAX_CHARS } = require('../../../config');
const { Helper } = require('../../../util/Helper');

function createDefaultStatusContentBuilderDependencies(options = {}) {
  return {
    formatLocalizedDecimal: Helper.formatLocalizedDecimal,
    formatGroupedNumber: Helper.formatGroupedNumber,
    getTopEmojis: top.getTopEmojis,
    getTopPostedLocations: stats.getTopPostedLocations,
    getTopReactedMessages: stats.getTopReactedMessages,
    parseCustomEmojiToken: emoji.parseCustomEmojiToken,
    normalizeAttachmentTotals: stats.normalizeAttachmentTotals,
    formatBytes: Helper.formatBytes,
    resolvePreferredTopEmojiDisplay: top.resolvePreferredTopEmojiDisplay,
    formatLocationDisplayName: top.formatLocationDisplayName,
    discordMessageMaxChars: Number(options.discordMessageMaxChars || DISCORD_MESSAGE_MAX_CHARS)
  };
}

const statusContentBuilder = status.createStatusContentBuilder(
  createDefaultStatusContentBuilderDependencies()
);

function buildStatusContent(params = {}) {
  return statusContentBuilder.buildStatusContent(params);
}

module.exports = {
  buildStatusContent,
  createDefaultStatusContentBuilderDependencies,
  mergeStatusDisplayStats: status.mergeStatusDisplayStats
};
