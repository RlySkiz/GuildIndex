const path = require('path');
const { version: appVersion } = require('../package.json');

const DISCORD_MESSAGE_MAX_CHARS = 2000;

function parseBoolean(value, fallback) {
  if (value == null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return fallback;
}

const SCAN_DEFAULTS = {
  includeContent: true,
  includeMessageText: false,
  includeRawPayload: false,
  requestIntervalMs: 80,
  retryBufferMs: 250,
  maxRetriesPerRequest: 10,
  requestOperationTimeoutMs: 20_000,
  timeoutRetriesPerRequest: 1,
  catchupIdleMs: 3000,
  catchupPollMs: 500,
  statusChannelId: null,
  statusUpdateIntervalMs: 5000,
  messagesFlushEvery: 200,
  maxDynamicRps: 40,
  errorRetryRounds: 2,
  checkpointSnapshotIntervalMs: 30 * 60 * 1000,
  checkpointSnapshotKeep: 5,
  consoleProgressIntervalMs: 5000,
  autoThrottleEnabled: false,
  autoThrottleCooldownMs: 30_000,
  autoThrottleMinRps: 28,
  autoThrottleMinEvents: 4,
  adaptiveSpeedEnabled: true,
  adaptiveSpeedTuneIntervalMs: 10_000,
  adaptiveSpeedMinRps: 5,
  adaptiveSpeedMaxRps: 40,
  adaptiveSpeedLowPressurePct: 1.2,
  adaptiveSpeedHighPressurePct: 10.0,
  adaptiveSpeedStepUpPct: 4.0,
  adaptiveSpeedStepDownPct: 10.0,
  adaptiveSpeedCriticalTimeoutPressurePct: 35.0,
  adaptiveSpeedTimeoutStepDownPct: 20.0,
  stopTimeoutMs: 60_000,
  idleStatusAutoUpdates: true,
  deleteSweepMaxChecksPct: 60,
  deleteSweepMinChecksPct: 10,
  deleteSweepExistStreakPct: 5,
  deleteSweepGlobalMaxChecks: 12_000,
  deleteSweepPerLocationMaxChecks: 1_500,
  deleteSweepAdaptivePivotMessages: 50_000,
  statusTopEmojiAppSyncIntervalMs: 20_000,
  statusTopEmojiResolveEveryUpdates: 2,
  initStatusUpdateTimeoutMs: 1_500,
  historyBatchProgressTimeoutMs: 1_500,
  historyStatusUpdateTimeoutMs: 1_500,
  historyTopEmojiResolveTimeoutMs: 3000,
  firstBoundaryReplaceThreshold: 2000,
  discordMessageMaxChars: DISCORD_MESSAGE_MAX_CHARS,
  syncTop20ApplicationEmojis: true,
  appEmojiPoolLimit: 100
};

function resolveConfig() {
  const token = process.env.DISCORD_BOT_TOKEN;
  const guildId = process.env.DISCORD_GUILD_ID;
  const normalizedGuildId = String(guildId || 'unknown-guild').trim() || 'unknown-guild';
  const defaultOutputRoot = path.join(process.cwd(), 'guilds', normalizedGuildId);
  const scanRootPath = path.join(defaultOutputRoot, 'scan');
  const updaterPath = path.join(scanRootPath, 'updater.json');
  const checkpointsPath = path.join(scanRootPath, 'checkpoints.json');
  const outputPath = updaterPath;
  const includeContent = Boolean(SCAN_DEFAULTS.includeContent);
  const includeMessageText = Boolean(SCAN_DEFAULTS.includeMessageText);
  const includeRawPayload = Boolean(SCAN_DEFAULTS.includeRawPayload);
  const requestIntervalMs = Number(SCAN_DEFAULTS.requestIntervalMs);
  const retryBufferMs = Number(SCAN_DEFAULTS.retryBufferMs);
  const maxRetriesPerRequest = Number(SCAN_DEFAULTS.maxRetriesPerRequest);
  const catchupIdleMs = Number(SCAN_DEFAULTS.catchupIdleMs);
  const catchupPollMs = Number(SCAN_DEFAULTS.catchupPollMs);
  const statusChannelId = SCAN_DEFAULTS.statusChannelId || null;
  const statusUpdateIntervalMs = Number(SCAN_DEFAULTS.statusUpdateIntervalMs);
  const statePath = updaterPath;
  const messagesRootPath = path.join(scanRootPath, 'messages');
  const emojiSyncPath = path.join(scanRootPath, 'emoji.json');
  const channelUpdatesPath = path.join(scanRootPath, 'channel_updates.json');
  const guildSettingsPath = path.join(defaultOutputRoot, 'guild_settings.json');
  const messagesFlushEvery = Number(SCAN_DEFAULTS.messagesFlushEvery);
  const maxDynamicRps = Number(SCAN_DEFAULTS.maxDynamicRps);
  const errorRetryRounds = Number(SCAN_DEFAULTS.errorRetryRounds);
  const controlStatePath = guildSettingsPath;
  const processMarkerPath = path.join(process.cwd(), 'processId');
  const syncTop20ApplicationEmojis = SCAN_DEFAULTS.syncTop20ApplicationEmojis;
  const appEmojiPoolLimit = Math.min(100, Math.max(1, Number(SCAN_DEFAULTS.appEmojiPoolLimit || 100)));
  const checkpointSnapshotIntervalMs = Number(SCAN_DEFAULTS.checkpointSnapshotIntervalMs);
  const checkpointSnapshotKeep = Number(SCAN_DEFAULTS.checkpointSnapshotKeep);

  return {
    token,
    guildId,
    outputPath,
    includeContent,
    includeMessageText,
    includeRawPayload,
    requestIntervalMs,
    retryBufferMs,
    maxRetriesPerRequest,
    requestOperationTimeoutMs: Number(SCAN_DEFAULTS.requestOperationTimeoutMs),
    timeoutRetriesPerRequest: Number(SCAN_DEFAULTS.timeoutRetriesPerRequest || 1),
    catchupIdleMs,
    catchupPollMs,
    statusChannelId,
    statusUpdateIntervalMs,
    scanRootPath,
    updaterPath,
    statePath,
    checkpointsPath,
    messagesRootPath,
    emojiSyncPath,
    channelUpdatesPath,
    guildSettingsPath,
    messagesFlushEvery,
    maxDynamicRps,
    errorRetryRounds,
    controlStatePath,
    processMarkerPath,
    syncTop20ApplicationEmojis,
    appEmojiPoolLimit,
    consoleProgressIntervalMs: Number(SCAN_DEFAULTS.consoleProgressIntervalMs),
    autoThrottleEnabled: Boolean(SCAN_DEFAULTS.autoThrottleEnabled),
    autoThrottleCooldownMs: Number(SCAN_DEFAULTS.autoThrottleCooldownMs),
    autoThrottleMinRps: Number(SCAN_DEFAULTS.autoThrottleMinRps),
    autoThrottleMinEvents: Number(SCAN_DEFAULTS.autoThrottleMinEvents),
    adaptiveSpeedEnabled: Boolean(SCAN_DEFAULTS.adaptiveSpeedEnabled),
    adaptiveSpeedTuneIntervalMs: Number(SCAN_DEFAULTS.adaptiveSpeedTuneIntervalMs),
    adaptiveSpeedMinRps: Number(SCAN_DEFAULTS.adaptiveSpeedMinRps),
    adaptiveSpeedMaxRps: Number(SCAN_DEFAULTS.adaptiveSpeedMaxRps),
    adaptiveSpeedLowPressurePct: Number(SCAN_DEFAULTS.adaptiveSpeedLowPressurePct),
    adaptiveSpeedHighPressurePct: Number(SCAN_DEFAULTS.adaptiveSpeedHighPressurePct),
    adaptiveSpeedStepUpPct: Number(SCAN_DEFAULTS.adaptiveSpeedStepUpPct),
    adaptiveSpeedStepDownPct: Number(SCAN_DEFAULTS.adaptiveSpeedStepDownPct),
    adaptiveSpeedCriticalTimeoutPressurePct: Number(SCAN_DEFAULTS.adaptiveSpeedCriticalTimeoutPressurePct || 20),
    adaptiveSpeedTimeoutStepDownPct: Number(SCAN_DEFAULTS.adaptiveSpeedTimeoutStepDownPct || 35),
    stopTimeoutMs: Number(SCAN_DEFAULTS.stopTimeoutMs),
    idleStatusAutoUpdates: Boolean(SCAN_DEFAULTS.idleStatusAutoUpdates),
    deleteSweepMaxChecksPct: Number(SCAN_DEFAULTS.deleteSweepMaxChecksPct),
    deleteSweepMinChecksPct: Number(SCAN_DEFAULTS.deleteSweepMinChecksPct),
    deleteSweepExistStreakPct: Number(SCAN_DEFAULTS.deleteSweepExistStreakPct),
    deleteSweepGlobalMaxChecks: Number(SCAN_DEFAULTS.deleteSweepGlobalMaxChecks),
    deleteSweepPerLocationMaxChecks: Number(SCAN_DEFAULTS.deleteSweepPerLocationMaxChecks),
    deleteSweepAdaptivePivotMessages: Number(SCAN_DEFAULTS.deleteSweepAdaptivePivotMessages),
    statusTopEmojiAppSyncIntervalMs: SCAN_DEFAULTS.statusTopEmojiAppSyncIntervalMs,
    statusTopEmojiResolveEveryUpdates: Number(SCAN_DEFAULTS.statusTopEmojiResolveEveryUpdates || 2),
    initStatusUpdateTimeoutMs: SCAN_DEFAULTS.initStatusUpdateTimeoutMs,
    historyBatchProgressTimeoutMs: SCAN_DEFAULTS.historyBatchProgressTimeoutMs,
    historyStatusUpdateTimeoutMs: SCAN_DEFAULTS.historyStatusUpdateTimeoutMs,
    historyTopEmojiResolveTimeoutMs: SCAN_DEFAULTS.historyTopEmojiResolveTimeoutMs,
    firstBoundaryReplaceThreshold: Number(SCAN_DEFAULTS.firstBoundaryReplaceThreshold || 2000),
    discordMessageMaxChars: Number(SCAN_DEFAULTS.discordMessageMaxChars || DISCORD_MESSAGE_MAX_CHARS),
    checkpointSnapshotIntervalMs,
    checkpointSnapshotKeep,
    appVersion
  };
}

module.exports = {
  DISCORD_MESSAGE_MAX_CHARS,
  resolveConfig
};
