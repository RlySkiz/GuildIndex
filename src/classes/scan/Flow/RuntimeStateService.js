const path = require('path');

function createScanRuntimeState(context = {}) {
  const {
    config,
    runningStats,
    scanLogger,
    ConsoleProgressLogger,
    calculateDirectorySizeBytes,
    formatBytes,
    formatGroupedNumber,
    formatLocalizedDecimal
  } = context;

  const ignoredIds = config.dynamicIgnoredIds instanceof Set
    ? config.dynamicIgnoredIds
    : new Set((config.ignoredChannelIds || []).map((id) => String(id)));
  const topIgnoredIds = config.dynamicTopIgnoredIds instanceof Set
    ? config.dynamicTopIgnoredIds
    : new Set((config.topIgnoredChannelIds || []).map((id) => String(id)));
  const onlyChannelId = String(config.singleChannelModeChannelId || config.onlyChannelId || '').trim() || null;
  const deletedLocationIds = new Set();
  const messageAccounting = new Map();

  const allChannels = [];
  const historyBackfillQueue = [];
  const threadMap = new Map();
  const channelsReport = [];
  const locationById = new Map();

  const outputFolderPath = path.dirname(config.outputPath);
  const topOutputFolderPath = path.join(outputFolderPath, 'top');
  const topEmojiPath = path.join(topOutputFolderPath, 'emoji.json');
  const topChannelsPath = path.join(topOutputFolderPath, 'channel.json');
  const topReactedPath = path.join(topOutputFolderPath, 'react.json');

  const baseConsoleProgressIntervalMs = Math.max(5000, Number(config.consoleProgressIntervalMs || 30000));
  const baselineConsoleRps = Math.max(1, Number(1000 / Math.max(1, Number(config.requestIntervalMs || 80))));
  const consoleProgressLogger = new ConsoleProgressLogger({
    outputFolderPath,
    baseIntervalMs: baseConsoleProgressIntervalMs,
    baselineRps: baselineConsoleRps,
    calculateDirectorySizeBytes,
    formatBytes,
    formatGroupedNumber,
    formatLocalizedDecimal,
    logger: scanLogger.child('progress')
  });

  return {
    ignoredIds,
    topIgnoredIds,
    onlyChannelId,
    deletedLocationIds,
    messageAccounting,
    allChannels,
    historyBackfillQueue,
    threadMap,
    channelsReport,
    locationById,
    outputFolderPath,
    topOutputFolderPath,
    topEmojiPath,
    topChannelsPath,
    topReactedPath,
    baselineConsoleRps,
    consoleProgressLogger,
    runningStats
  };
}

module.exports = {
  createScanRuntimeState
};
