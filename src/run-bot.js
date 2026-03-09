require('dotenv').config();
const {
  Client,
  GatewayIntentBits
} = require('discord.js');
const { resolveConfig } = require('./config');
const { runGuildScan, runIdleEmojiSyncMaintenance } = require('./scanner');
const { buildStatusContent } = require('./classes/scan/Status/buildStatusContent');
const { Storage } = require('./classes/storage/Storage');
const { Helper } = require('./util/Helper');
const { Common } = require('./classes/bot/Common');
const { State } = require('./classes/bot/State');
const { Scan } = require('./classes/bot/Scan');
const { Idle } = require('./classes/bot/Idle');
const { Reset } = require('./classes/bot/Reset');
const { Process } = require('./classes/bot/Process');
const { Runtime } = require('./classes/bot/Runtime');
const { Command } = require('./classes/bot/Command');
const { DebugLogger } = require('./util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/runtime' });


async function main() {
  const storage = new Storage();
  const common = new Common();
  const state = new State();
  const scan = new Scan();
  const idle = new Idle();
  const reset = new Reset();
  const processRuntime = new Process();
  const runtime = new Runtime();
  const command = new Command();
  const config = resolveConfig();

  if (!config.token) {
    throw new Error('Missing bot token. Set DISCORD_BOT_TOKEN in your .env file.');
  }

  if (!config.guildId) {
    throw new Error('Missing guild id. Set DISCORD_GUILD_ID in your .env file.');
  }

  const controlStore = await storage.ControlStore.create({
    settingsPath: config.guildSettingsPath || config.controlStatePath,
    channelUpdatesPath: config.channelUpdatesPath
  });
  const slashCommand = '/scan';
  const pidPath = config.botPidPath;

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent
    ]
  });

  let activeScanPromise = null;
  let cancelRequested = false;
  let cancelRequestedByUserId = null;
  let isShuttingDown = false;
  let activeRequestPacer = null;
  let activeStatusReporter = null;
  let activeTopEmojiRefresh = null;
  let activeEmojiStorageReset = null;
  let runtimeStatusUpdateIntervalMs = Math.max(1000, Number(config.statusUpdateIntervalMs || 5000));
  const activeIgnoredIds = new Set(controlStore.getIgnoredChannelIds());
  const activeTopIgnoredIds = new Set(controlStore.getTopIgnoredChannelIds());
  let activeCompactMode = Boolean(controlStore.getCompactMode());
  let activeTopCustomEmojiOnly = Boolean(controlStore.getTopCustomEmojiOnly());
  let activeTopAmounts = controlStore.getTopAmounts();
  let activeSingleChannelModeChannelId = controlStore.getSingleChannelModeChannelId();
  let resetInProgress = false;
  const idleService = idle.createService({
    config,
    client,
    controlStore,
    buildStatusContent,
    runIdleEmojiSyncMaintenance,
    readScanState: state.readScanState,
    readRecentStoredMessageRecords: scan.readRecentStoredMessageRecords,
    readFirstKnownScanStartMs: state.readFirstKnownScanStartMs,
    resolveInitialBacklogApproximation: scan.resolveInitialBacklogApproximation,
    fetchCheckpointCatchupMessages: scan.fetchCheckpointCatchupMessages,
    isMessageContainerChannel: Helper.isMessageContainerChannel,
    formatDiscordFullTime: Helper.formatDiscordFullTime,
    createIdleLiveRecord: common.createIdleLiveRecord,
    isValidSnowflake: Helper.isValidSnowflake,
    shouldCheckDepth: Helper.shouldCheckDepth,
    formatBytes: Helper.formatBytes,
    rebuildArtifactStatsFromLocalMessages: scan.rebuildArtifactStatsFromLocalMessages,
    getActiveScanPromise: () => activeScanPromise,
    isShuttingDown: () => isShuttingDown,
    getSlashCommandName: () => slashCommand,
    getActiveIgnoredIds: () => activeIgnoredIds,
    getActiveSingleChannelModeChannelId: () => activeSingleChannelModeChannelId,
    getActiveCompactMode: () => activeCompactMode,
    getActiveTopCustomEmojiOnly: () => activeTopCustomEmojiOnly,
    getActiveTopAmounts: () => ({ ...activeTopAmounts }),
    getRuntimeStatusUpdateIntervalMs: () => runtimeStatusUpdateIntervalMs
  });
  const {
    flushLiveBuffer,
    updateIdleStatusMessage,
    markIdleStatusDirty,
    refreshIdleScopeFromCheckpoints,
    startReadyIntervals,
    stopIntervals,
    recordIdleMessage,
    recordObservedLiveRecord,
    handleIdleDeletion,
    clearBufferedLiveState
  } = idleService;
  const resetService = reset.createService({
    client,
    config,
    controlStore,
    flushLiveBuffer,
    clearBufferedLiveState,
    normalizeEmojiSyncState: state.normalizeEmojiSyncState,
    readPersistedEmojiSyncState: state.readPersistedEmojiSyncState,
    writeStrictResetBaselineArtifacts: state.writeStrictResetBaselineArtifacts,
    writeEmojiSyncState: state.writeEmojiSyncState,
    emojiSyncFootprint: state.emojiSyncFootprint,
    isValidSnowflake: Helper.isValidSnowflake,
    getActiveScanPromise: () => activeScanPromise,
    setCancelRequested: (next) => {
      cancelRequested = Boolean(next);
    },
    getActiveEmojiStorageReset: () => activeEmojiStorageReset,
    getSlashCommandName: () => slashCommand
  });
  const {
    scheduleMessageDeletion,
    addResetReactions,
    waitForResetReaction,
    resetStoredScanData,
    postResetUpdaterNotice,
    stopActiveScanForReset,
    resetEmojiStorage
  } = resetService;
  const deletionSweepService = scan.createDeletionSweepService({
    config,
    client,
    controlStore,
    readRecentStoredMessageRecords: scan.readRecentStoredMessageRecords,
    appendDeletionTombstones: scan.appendDeletionTombstones,
    shouldCheckDepth: Helper.shouldCheckDepth
  });
  const {
    runDeletionSweep,
    runDeletionSweepAfterScanGap
  } = deletionSweepService;
  const scanLifecycleService = scan.createLifecycleService({
    client,
    config,
    controlStore,
    runGuildScan,
    flushLiveBuffer,
    resolveInitialBacklogApproximation: scan.resolveInitialBacklogApproximation,
    runDeletionSweep,
    runDeletionSweepAfterScanGap,
    scheduleMessageDeletion,
    markIdleStatusDirty,
    updateIdleStatusMessage,
    recordObservedLiveRecord,
    getSlashCommandName: () => slashCommand,
    getActiveScanPromise: () => activeScanPromise,
    setActiveScanPromise: (next) => {
      activeScanPromise = next || null;
    },
    getCancelRequested: () => cancelRequested,
    setCancelRequested: (next) => {
      cancelRequested = Boolean(next);
    },
    getCancelRequestedByUserId: () => cancelRequestedByUserId,
    setCancelRequestedByUserId: (next) => {
      cancelRequestedByUserId = next ? String(next) : null;
    },
    setActiveRequestPacer: (next) => {
      activeRequestPacer = next || null;
    },
    setActiveStatusReporter: (next) => {
      activeStatusReporter = next || null;
    },
    setActiveTopEmojiRefresh: (next) => {
      activeTopEmojiRefresh = next || null;
    },
    setActiveEmojiStorageReset: (next) => {
      activeEmojiStorageReset = next || null;
    },
    getRuntimeStatusUpdateIntervalMs: () => runtimeStatusUpdateIntervalMs,
    getActiveIgnoredIds: () => activeIgnoredIds,
    getActiveTopIgnoredIds: () => activeTopIgnoredIds,
    getActiveCompactMode: () => activeCompactMode,
    getActiveTopCustomEmojiOnly: () => activeTopCustomEmojiOnly,
    getActiveTopAmounts: () => activeTopAmounts,
    getActiveSingleChannelModeChannelId: () => activeSingleChannelModeChannelId,
    formatElapsedDuration: Helper.formatElapsedDuration,
    formatDurationAllowZero: Helper.formatDurationAllowZero
  });
  const { startScan } = scanLifecycleService;
  const processLifecycleService = processRuntime.createService({
    pidPath,
    client,
    flushLiveBuffer,
    stopIntervals,
    getActiveScanPromise: () => activeScanPromise,
    requestCancelScan: () => {
      cancelRequested = true;
    },
    setIsShuttingDown: (next) => {
      isShuttingDown = Boolean(next);
    }
  });
  const {
    writePidFile,
    gracefulShutdown
  } = processLifecycleService;
  const runtimeService = runtime.createService({
    client,
    config,
    getSlashCommandName: () => slashCommand,
    startReadyIntervals,
    gracefulShutdown,
    getIsShuttingDown: () => isShuttingDown,
    getActiveScanPromise: () => activeScanPromise,
    getActiveSingleChannelModeChannelId: () => activeSingleChannelModeChannelId,
    recordIdleMessage,
    handleIdleDeletion
  });

  command.registerCommandHandler({
    client,
    config,
    controlStore,
    isShuttingDown: () => isShuttingDown,
    getActiveScanPromise: () => activeScanPromise,
    setCancelRequested: (next) => {
      cancelRequested = Boolean(next);
      if (!cancelRequested) {
        cancelRequestedByUserId = null;
      }
    },
    requestScanStop: (userId) => {
      if (!activeScanPromise) {
        return { accepted: false, alreadyRequested: false };
      }
      if (cancelRequested) {
        return { accepted: false, alreadyRequested: true };
      }
      cancelRequested = true;
      cancelRequestedByUserId = userId ? String(userId) : null;
      logger.info(`[scan] Stop requested by ${cancelRequestedByUserId || 'unknown-user'}. Waiting for graceful cancellation checkpoint...`);
      return { accepted: true, alreadyRequested: false };
    },
    isCancelRequested: () => cancelRequested,
    markIdleStatusDirty,
    updateIdleStatusMessage,
    getActiveRequestPacer: () => activeRequestPacer,
    setActiveRequestPacer: (next) => {
      activeRequestPacer = next || null;
    },
    getActiveStatusReporter: () => activeStatusReporter,
    refreshActiveTopEmoji: async (options = {}) => {
      if (!activeScanPromise) {
        return { ok: false, reason: 'scan-not-running' };
      }
      if (typeof activeTopEmojiRefresh !== 'function') {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const result = await activeTopEmojiRefresh(options);
        return {
          ok: true,
          ...(result && typeof result === 'object' ? result : {})
        };
      } catch (error) {
        return {
          ok: false,
          reason: error?.message || 'refresh-failed'
        };
      }
    },
    getStatusUpdateIntervalMs: () => runtimeStatusUpdateIntervalMs,
    setStatusUpdateIntervalMs: (nextMs) => {
      const normalized = Math.max(1000, Number(nextMs || runtimeStatusUpdateIntervalMs || 5000));
      runtimeStatusUpdateIntervalMs = normalized;
      if (activeStatusReporter && typeof activeStatusReporter.setUpdateIntervalMs === 'function') {
        activeStatusReporter.setUpdateIntervalMs(normalized);
      }
      return normalized;
    },
    setActiveCompactMode: (enabled) => {
      activeCompactMode = Boolean(enabled);
      return activeCompactMode;
    },
    getActiveCompactMode: () => Boolean(activeCompactMode),
    setActiveTopCustomEmojiOnly: (enabled) => {
      activeTopCustomEmojiOnly = Boolean(enabled);
      return activeTopCustomEmojiOnly;
    },
    getActiveTopCustomEmojiOnly: () => Boolean(activeTopCustomEmojiOnly),
    setActiveTopAmount: (kind, value) => {
      const key = String(kind || '').trim().toLowerCase();
      if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
        return { ...activeTopAmounts };
      }

      const normalized = Math.max(1, Math.min(100, Math.floor(Number(value || 0))));
      if (!Number.isFinite(normalized)) {
        return { ...activeTopAmounts };
      }

      activeTopAmounts = {
        ...activeTopAmounts,
        [key]: normalized
      };
      return { ...activeTopAmounts };
    },
    getActiveTopAmounts: () => ({ ...activeTopAmounts }),
    refreshIdleScopeFromCheckpoints,
    getActiveSingleChannelModeChannelId: () => activeSingleChannelModeChannelId,
    getActiveOnlyChannelId: () => activeSingleChannelModeChannelId,
    activeTopIgnoredIds,
    setActiveSingleChannelModeChannelId: (nextChannelId) => {
      const normalized = String(nextChannelId || '').trim();
      activeSingleChannelModeChannelId = normalized || null;
      return activeSingleChannelModeChannelId;
    },
    setActiveOnlyChannelId: (nextChannelId) => {
      const normalized = String(nextChannelId || '').trim();
      activeSingleChannelModeChannelId = normalized || null;
      return activeSingleChannelModeChannelId;
    },
    startScan,
    isResetInProgress: () => resetInProgress,
    setResetInProgress: (next) => {
      resetInProgress = Boolean(next);
    },
    readPersistedStatusMessage: async () => controlStore.getScopedStatusMessage(Boolean(activeSingleChannelModeChannelId)),
    readFirstKnownScanStartMs: state.readFirstKnownScanStartMs,
    formatDiscordFullTime: Helper.formatDiscordFullTime,
    addResetReactions,
    waitForResetReaction,
    stopActiveScanForReset,
    resetStoredScanData,
    writeStrictResetBaselineArtifacts: state.writeStrictResetBaselineArtifacts,
    ensureFreshResetBaselineState: state.ensureFreshResetBaselineState,
    resetEmojiStorage,
    postResetUpdaterNotice,
    isValidSnowflake: Helper.isValidSnowflake,
    isAdmin: common.isAdmin,
    hasAllowedRole: common.hasAllowedRole,
    activeIgnoredIds
  });

  runtimeService.registerDiscordRuntimeHandlers();
  runtimeService.registerProcessHandlers();

  await writePidFile();
  await client.login(config.token);
}

main().catch((error) => {
  logger.error(`Bot startup failed: ${error.message}`);
  process.exitCode = 1;
});
