const {
  Client,
  GatewayIntentBits
} = require('discord.js');
const { buildStatusContent, mergeStatusDisplayStats } = require('../../scan/Status/buildStatusContent');
const { Helper } = require('../../../util/Helper');
const storage = require('../../storage/Storage');
const common = require('../Common');
const command = require('../Command');
const state = require('../State');
const scan = require('../Scan');
const idle = require('../Idle');
const reset = require('../Reset');
const processRuntime = require('../Process');
const { RuntimeState } = require('./State');
const { createService } = require('./Service');

function createBootstrapService(context = {}) {
  const {
    config,
    client,
    controlStore,
    runtimeBindings,
    processMarkerPath,
    runGuildScan,
    runIdleEmojiSyncMaintenance,
    slashCommand = '/scan'
  } = context;
  const getSlashCommandName = () => slashCommand;

  const idleService = idle.createService({
    config,
    client,
    controlStore,
    buildStatusContent,
    mergeStatusDisplayStats,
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
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    isShuttingDown: runtimeBindings.getIsShuttingDown,
    getSlashCommandName,
    getActiveIgnoredIds: runtimeBindings.getActiveIgnoredIds,
    getActiveSingleChannelModeChannelId: runtimeBindings.getActiveSingleChannelModeChannelId,
    getActiveCompactMode: runtimeBindings.getActiveCompactMode,
    getActiveTopCustomEmojiOnly: runtimeBindings.getActiveTopCustomEmojiOnly,
    getActiveTopAmounts: runtimeBindings.getActiveTopAmountsSnapshot,
    getRuntimeStatusUpdateIntervalMs: runtimeBindings.getRuntimeStatusUpdateIntervalMs
  });

  const resetService = reset.createService({
    client,
    config,
    controlStore,
    flushLiveBuffer: idleService.flushLiveBuffer,
    clearBufferedLiveState: idleService.clearBufferedLiveState,
    normalizeEmojiSyncState: state.normalizeEmojiSyncState,
    readPersistedEmojiSyncState: state.readPersistedEmojiSyncState,
    writeStrictResetBaselineArtifacts: state.writeStrictResetBaselineArtifacts,
    writeEmojiSyncState: state.writeEmojiSyncState,
    emojiSyncFootprint: state.emojiSyncFootprint,
    isValidSnowflake: Helper.isValidSnowflake,
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    setCancelRequested: runtimeBindings.setCancelRequested,
    getActiveEmojiStorageReset: runtimeBindings.getActiveEmojiStorageReset,
    getSlashCommandName
  });

  const deletionSweepService = scan.createDeletionSweepService({
    config,
    client,
    controlStore,
    readRecentStoredMessageRecords: scan.readRecentStoredMessageRecords,
    appendDeletionTombstones: scan.appendDeletionTombstones,
    shouldCheckDepth: Helper.shouldCheckDepth
  });

  const scanLifecycleService = scan.createLifecycleService({
    client,
    config,
    controlStore,
    runGuildScan,
    flushLiveBuffer: idleService.flushLiveBuffer,
    resolveInitialBacklogApproximation: scan.resolveInitialBacklogApproximation,
    runDeletionSweep: deletionSweepService.runDeletionSweep,
    runDeletionSweepAfterScanGap: deletionSweepService.runDeletionSweepAfterScanGap,
    scheduleMessageDeletion: resetService.scheduleMessageDeletion,
    markIdleStatusDirty: idleService.markIdleStatusDirty,
    updateIdleStatusMessage: idleService.updateIdleStatusMessage,
    buildIdleStatusContent: idleService.buildIdleStatusContent,
    recordObservedLiveRecord: idleService.recordObservedLiveRecord,
    getSlashCommandName,
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    setActiveScanPromise: runtimeBindings.setActiveScanPromise,
    setActiveScanStore: runtimeBindings.setActiveScanStore,
    getCancelRequested: runtimeBindings.getCancelRequested,
    setCancelRequested: runtimeBindings.setCancelRequested,
    getCancelRequestedByUserId: runtimeBindings.getCancelRequestedByUserId,
    setCancelRequestedByUserId: runtimeBindings.setCancelRequestedByUserId,
    setActiveRequestPacer: runtimeBindings.setActiveRequestPacer,
    setActiveStatusReporter: runtimeBindings.setActiveStatusReporter,
    setActiveTopEmojiRefresh: runtimeBindings.setActiveTopEmojiRefresh,
    setActiveEmojiStorageReset: runtimeBindings.setActiveEmojiStorageReset,
    getRuntimeStatusUpdateIntervalMs: runtimeBindings.getRuntimeStatusUpdateIntervalMs,
    getActiveIgnoredIds: runtimeBindings.getActiveIgnoredIds,
    getActiveTopIgnoredIds: runtimeBindings.getActiveTopIgnoredIds,
    getActiveCompactMode: runtimeBindings.getActiveCompactMode,
    getActiveTopCustomEmojiOnly: runtimeBindings.getActiveTopCustomEmojiOnly,
    getActiveTopAmounts: runtimeBindings.getActiveTopAmounts,
    getActiveSingleChannelModeChannelId: runtimeBindings.getActiveSingleChannelModeChannelId,
    formatElapsedDuration: Helper.formatElapsedDuration,
    formatDurationAllowZero: Helper.formatDurationAllowZero
  });

  const processLifecycleService = processRuntime.createService({
    processMarkerPath,
    client,
    flushLiveBuffer: idleService.flushLiveBuffer,
    stopIntervals: idleService.stopIntervals,
    awaitIdleWorkDrain: idleService.awaitIdleWorkDrain,
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    getActiveLongTaskPromise: runtimeBindings.getActiveLongTaskPromise,
    getActiveLongTaskLabel: runtimeBindings.getActiveLongTaskLabel,
    requestCancelLongTask: () => {
      const cancel = runtimeBindings.getActiveLongTaskCancel();
      if (typeof cancel === 'function') {
        cancel();
      }
    },
    requestCancelScan: () => {
      runtimeBindings.setCancelRequested(true);
    },
    setIsShuttingDown: runtimeBindings.setIsShuttingDown
  });

  const runtimeService = createService({
    client,
    config,
    getSlashCommandName,
    startReadyIntervals: idleService.startReadyIntervals,
    gracefulShutdown: processLifecycleService.gracefulShutdown,
    getIsShuttingDown: runtimeBindings.getIsShuttingDown,
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    getActiveSingleChannelModeChannelId: runtimeBindings.getActiveSingleChannelModeChannelId,
    recordIdleMessage: idleService.recordIdleMessage,
    handleIdleDeletion: idleService.handleIdleDeletion
  });

  const commandContext = command.createContext({
    client,
    config,
    controlStore,
    common: {
      ...common,
      formatDiscordFullTime: Helper.formatDiscordFullTime,
      isValidSnowflake: Helper.isValidSnowflake
    },
    state,
    idleService,
    resetService,
    scanLifecycleService,
    runtimeBindings
  });

  return {
    runtimeService,
    processLifecycleService,
    writeProcessMarker: processLifecycleService.writeProcessMarker,
    gracefulShutdown: processLifecycleService.gracefulShutdown,
    commandContext
  };
}

async function createBootstrapRuntime(context = {}) {
  const {
    config,
    runGuildScan,
    runIdleEmojiSyncMaintenance,
    slashCommand = '/scan'
  } = context;

  const controlStore = await storage.ControlStore.create({
    settingsPath: config.guildSettingsPath || config.controlStatePath,
    channelUpdatesPath: config.channelUpdatesPath
  });
  const runtimeState = new RuntimeState({
    config,
    controlStore
  });
  const runtimeBindings = runtimeState.getBindings();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent
    ]
  });

  const bootstrap = createBootstrapService({
    config,
    client,
    controlStore,
    runtimeBindings,
    processMarkerPath: config.processMarkerPath,
    runGuildScan,
    runIdleEmojiSyncMaintenance,
    slashCommand
  });

  const startRuntime = async (options = {}) => {
    const {
      registerCommandHandler = null,
      token = config.token
    } = options;

    if (typeof registerCommandHandler === 'function') {
      registerCommandHandler(bootstrap.commandContext);
    }

    bootstrap.runtimeService.registerDiscordRuntimeHandlers();
    bootstrap.runtimeService.registerProcessHandlers();

    await bootstrap.writeProcessMarker();
    await client.login(token);
  };

  return {
    client,
    controlStore,
    runtimeState,
    runtimeBindings,
    ...bootstrap,
    startRuntime
  };
}

module.exports = {
  createBootstrapRuntime
};
