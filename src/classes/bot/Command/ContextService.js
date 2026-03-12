const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/runtime' });

function createContext(context = {}) {
  const {
    client,
    config,
    controlStore,
    common,
    state,
    idleService,
    resetService,
    scanLifecycleService,
    runtimeBindings
  } = context;

  return {
    client,
    config,
    controlStore,
    isShuttingDown: runtimeBindings.getIsShuttingDown,
    getActiveScanPromise: runtimeBindings.getActiveScanPromise,
    setCancelRequested: (next) => {
      if (next) {
        return runtimeBindings.setCancelRequested(true);
      }
      runtimeBindings.clearCancelRequest();
      return false;
    },
    requestScanStop: (userId) => {
      const result = runtimeBindings.requestScanStop(userId);
      if (result.accepted) {
        logger.info(
          `[scan] Stop requested by ${runtimeBindings.getCancelRequestedByUserId() || 'unknown-user'}. ` +
          'Waiting for graceful cancellation checkpoint...'
        );
      }
      return result;
    },
    flushActiveScanState: async () => {
      const activeScanStore = runtimeBindings.getActiveScanStore?.();
      if (!activeScanStore) {
        return { ok: false, reason: 'scan-not-running' };
      }

      await activeScanStore.flushMessages();
      await activeScanStore.saveStateQueued();
      return { ok: true };
    },
    isCancelRequested: runtimeBindings.getCancelRequested,
    markIdleStatusDirty: idleService.markIdleStatusDirty,
    updateIdleStatusMessage: idleService.updateIdleStatusMessage,
    getActiveRequestPacer: runtimeBindings.getActiveRequestPacer,
    setActiveRequestPacer: runtimeBindings.setActiveRequestPacer,
    getActiveStatusReporter: runtimeBindings.getActiveStatusReporter,
    refreshActiveTopEmoji: async (options = {}) => {
      if (!runtimeBindings.getActiveScanPromise()) {
        return { ok: false, reason: 'scan-not-running' };
      }
      const refreshFn = runtimeBindings.getActiveTopEmojiRefresh();
      if (typeof refreshFn !== 'function') {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const result = await refreshFn(options);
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
    getStatusUpdateIntervalMs: runtimeBindings.getRuntimeStatusUpdateIntervalMs,
    setStatusUpdateIntervalMs: runtimeBindings.setRuntimeStatusUpdateIntervalMs,
    setActiveCompactMode: runtimeBindings.setActiveCompactMode,
    getActiveCompactMode: runtimeBindings.getActiveCompactMode,
    setActiveTopCustomEmojiOnly: runtimeBindings.setActiveTopCustomEmojiOnly,
    getActiveTopCustomEmojiOnly: runtimeBindings.getActiveTopCustomEmojiOnly,
    setActiveTopAmount: runtimeBindings.setActiveTopAmount,
    getActiveTopAmounts: runtimeBindings.getActiveTopAmountsSnapshot,
    refreshIdleScopeFromCheckpoints: idleService.refreshIdleScopeFromCheckpoints,
    getActiveSingleChannelModeChannelId: runtimeBindings.getActiveSingleChannelModeChannelId,
    getActiveOnlyChannelId: runtimeBindings.getActiveSingleChannelModeChannelId,
    activeTopIgnoredIds: runtimeBindings.activeTopIgnoredIds,
    setActiveSingleChannelModeChannelId: runtimeBindings.setActiveSingleChannelModeChannelId,
    setActiveOnlyChannelId: runtimeBindings.setActiveSingleChannelModeChannelId,
    startScan: scanLifecycleService.startScan,
    isResetInProgress: runtimeBindings.isResetInProgress,
    setResetInProgress: runtimeBindings.setResetInProgress,
    getActiveLongTaskPromise: runtimeBindings.getActiveLongTaskPromise,
    getActiveLongTaskLabel: runtimeBindings.getActiveLongTaskLabel,
    setActiveLongTaskPromise: runtimeBindings.setActiveLongTaskPromise,
    setActiveLongTaskCancel: runtimeBindings.setActiveLongTaskCancel,
    setActiveLongTaskLabel: runtimeBindings.setActiveLongTaskLabel,
    clearActiveLongTask: runtimeBindings.clearActiveLongTask,
    readPersistedStatusMessage: async () =>
      controlStore.getScopedStatusMessage(Boolean(runtimeBindings.getActiveSingleChannelModeChannelId())),
    readFirstKnownScanStartMs: state.readFirstKnownScanStartMs,
    formatDiscordFullTime: common.formatDiscordFullTime,
    addResetReactions: resetService.addResetReactions,
    waitForResetReaction: resetService.waitForResetReaction,
    stopActiveScanForReset: resetService.stopActiveScanForReset,
    clearBufferedLiveState: idleService.clearBufferedLiveState,
    resetStoredScanData: resetService.resetStoredScanData,
    writeStrictResetBaselineArtifacts: state.writeStrictResetBaselineArtifacts,
    ensureFreshResetBaselineState: state.ensureFreshResetBaselineState,
    resetEmojiStorage: resetService.resetEmojiStorage,
    postResetUpdaterNotice: resetService.postResetUpdaterNotice,
    isValidSnowflake: common.isValidSnowflake,
    isAdmin: common.isAdmin,
    hasAllowedRole: common.hasAllowedRole,
    activeIgnoredIds: runtimeBindings.activeIgnoredIds
  };
}

module.exports = {
  createContext
};
