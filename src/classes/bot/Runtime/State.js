class RuntimeState {
  constructor(context = {}) {
    const {
      config = {},
      controlStore = null
    } = context;

    this.activeScanPromise = null;
    this.activeScanStore = null;
    this.cancelRequested = false;
    this.cancelRequestedByUserId = null;
    this.isShuttingDown = false;
    this.activeRequestPacer = null;
    this.activeStatusReporter = null;
    this.activeTopEmojiRefresh = null;
    this.activeEmojiStorageReset = null;
    this.runtimeStatusUpdateIntervalMs = Math.max(1000, Number(config.statusUpdateIntervalMs || 5000));
    this.activeIgnoredIds = new Set(controlStore?.getIgnoredChannelIds?.() || []);
    this.activeTopIgnoredIds = new Set(controlStore?.getTopIgnoredChannelIds?.() || []);
    this.activeCompactMode = Boolean(controlStore?.getCompactMode?.());
    this.activeTopCustomEmojiOnly = Boolean(controlStore?.getTopCustomEmojiOnly?.());
    this.activeTopAmounts = { ...(controlStore?.getTopAmounts?.() || {}) };
    this.activeSingleChannelModeChannelId = controlStore?.getSingleChannelModeChannelId?.() || null;
    this.resetInProgress = false;
    this.activeLongTaskPromise = null;
    this.activeLongTaskCancel = null;
    this.activeLongTaskLabel = null;
    this.bindings = null;
  }

  getActiveScanPromise() {
    return this.activeScanPromise;
  }

  setActiveScanPromise(next) {
    this.activeScanPromise = next || null;
    return this.activeScanPromise;
  }

  getActiveScanStore() {
    return this.activeScanStore;
  }

  setActiveScanStore(next) {
    this.activeScanStore = next || null;
    return this.activeScanStore;
  }

  getCancelRequested() {
    return this.cancelRequested;
  }

  setCancelRequested(next) {
    this.cancelRequested = Boolean(next);
    return this.cancelRequested;
  }

  clearCancelRequest() {
    this.cancelRequested = false;
    this.cancelRequestedByUserId = null;
  }

  getCancelRequestedByUserId() {
    return this.cancelRequestedByUserId;
  }

  setCancelRequestedByUserId(next) {
    this.cancelRequestedByUserId = next ? String(next) : null;
    return this.cancelRequestedByUserId;
  }

  requestScanStop(userId) {
    if (!this.activeScanPromise) {
      return { accepted: false, alreadyRequested: false };
    }
    if (this.cancelRequested) {
      return { accepted: false, alreadyRequested: true };
    }

    this.cancelRequested = true;
    this.cancelRequestedByUserId = userId ? String(userId) : null;
    return { accepted: true, alreadyRequested: false };
  }

  getIsShuttingDown() {
    return this.isShuttingDown;
  }

  setIsShuttingDown(next) {
    this.isShuttingDown = Boolean(next);
    return this.isShuttingDown;
  }

  getActiveRequestPacer() {
    return this.activeRequestPacer;
  }

  setActiveRequestPacer(next) {
    this.activeRequestPacer = next || null;
    return this.activeRequestPacer;
  }

  getActiveStatusReporter() {
    return this.activeStatusReporter;
  }

  setActiveStatusReporter(next) {
    this.activeStatusReporter = next || null;
    return this.activeStatusReporter;
  }

  getActiveTopEmojiRefresh() {
    return this.activeTopEmojiRefresh;
  }

  setActiveTopEmojiRefresh(next) {
    this.activeTopEmojiRefresh = typeof next === 'function' ? next : null;
    return this.activeTopEmojiRefresh;
  }

  getActiveEmojiStorageReset() {
    return this.activeEmojiStorageReset;
  }

  setActiveEmojiStorageReset(next) {
    this.activeEmojiStorageReset = typeof next === 'function' ? next : null;
    return this.activeEmojiStorageReset;
  }

  getRuntimeStatusUpdateIntervalMs() {
    return this.runtimeStatusUpdateIntervalMs;
  }

  setRuntimeStatusUpdateIntervalMs(nextMs) {
    const normalized = Math.max(1000, Number(nextMs || this.runtimeStatusUpdateIntervalMs || 5000));
    this.runtimeStatusUpdateIntervalMs = normalized;
    if (this.activeStatusReporter && typeof this.activeStatusReporter.setUpdateIntervalMs === 'function') {
      this.activeStatusReporter.setUpdateIntervalMs(normalized);
    }
    return normalized;
  }

  getActiveIgnoredIds() {
    return this.activeIgnoredIds;
  }

  getActiveTopIgnoredIds() {
    return this.activeTopIgnoredIds;
  }

  getActiveCompactMode() {
    return Boolean(this.activeCompactMode);
  }

  setActiveCompactMode(enabled) {
    this.activeCompactMode = Boolean(enabled);
    return this.activeCompactMode;
  }

  getActiveTopCustomEmojiOnly() {
    return Boolean(this.activeTopCustomEmojiOnly);
  }

  setActiveTopCustomEmojiOnly(enabled) {
    this.activeTopCustomEmojiOnly = Boolean(enabled);
    return this.activeTopCustomEmojiOnly;
  }

  getActiveTopAmounts() {
    return this.activeTopAmounts;
  }

  getActiveTopAmountsSnapshot() {
    return { ...this.activeTopAmounts };
  }

  setActiveTopAmount(kind, value) {
    const key = String(kind || '').trim().toLowerCase();
    if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
      return { ...this.activeTopAmounts };
    }

    const normalized = Math.max(1, Math.min(100, Math.floor(Number(value || 0))));
    if (!Number.isFinite(normalized)) {
      return { ...this.activeTopAmounts };
    }

    this.activeTopAmounts = {
      ...this.activeTopAmounts,
      [key]: normalized
    };
    return { ...this.activeTopAmounts };
  }

  getActiveSingleChannelModeChannelId() {
    return this.activeSingleChannelModeChannelId;
  }

  setActiveSingleChannelModeChannelId(nextChannelId) {
    const normalized = String(nextChannelId || '').trim();
    this.activeSingleChannelModeChannelId = normalized || null;
    return this.activeSingleChannelModeChannelId;
  }

  isResetInProgress() {
    return this.resetInProgress;
  }

  setResetInProgress(next) {
    this.resetInProgress = Boolean(next);
    return this.resetInProgress;
  }

  getActiveLongTaskPromise() {
    return this.activeLongTaskPromise;
  }

  setActiveLongTaskPromise(next) {
    this.activeLongTaskPromise = next || null;
    return this.activeLongTaskPromise;
  }

  getActiveLongTaskCancel() {
    return this.activeLongTaskCancel;
  }

  setActiveLongTaskCancel(next) {
    this.activeLongTaskCancel = typeof next === 'function' ? next : null;
    return this.activeLongTaskCancel;
  }

  getActiveLongTaskLabel() {
    return this.activeLongTaskLabel;
  }

  setActiveLongTaskLabel(next) {
    const normalized = String(next || '').trim();
    this.activeLongTaskLabel = normalized || null;
    return this.activeLongTaskLabel;
  }

  clearActiveLongTask() {
    this.activeLongTaskPromise = null;
    this.activeLongTaskCancel = null;
    this.activeLongTaskLabel = null;
  }

  getBindings() {
    if (this.bindings) {
      return this.bindings;
    }

    this.bindings = {
      getActiveScanPromise: this.getActiveScanPromise.bind(this),
      setActiveScanPromise: this.setActiveScanPromise.bind(this),
      getActiveScanStore: this.getActiveScanStore.bind(this),
      setActiveScanStore: this.setActiveScanStore.bind(this),
      getCancelRequested: this.getCancelRequested.bind(this),
      setCancelRequested: this.setCancelRequested.bind(this),
      clearCancelRequest: this.clearCancelRequest.bind(this),
      getCancelRequestedByUserId: this.getCancelRequestedByUserId.bind(this),
      setCancelRequestedByUserId: this.setCancelRequestedByUserId.bind(this),
      requestScanStop: this.requestScanStop.bind(this),
      getIsShuttingDown: this.getIsShuttingDown.bind(this),
      setIsShuttingDown: this.setIsShuttingDown.bind(this),
      getActiveRequestPacer: this.getActiveRequestPacer.bind(this),
      setActiveRequestPacer: this.setActiveRequestPacer.bind(this),
      getActiveStatusReporter: this.getActiveStatusReporter.bind(this),
      setActiveStatusReporter: this.setActiveStatusReporter.bind(this),
      getActiveTopEmojiRefresh: this.getActiveTopEmojiRefresh.bind(this),
      setActiveTopEmojiRefresh: this.setActiveTopEmojiRefresh.bind(this),
      getActiveEmojiStorageReset: this.getActiveEmojiStorageReset.bind(this),
      setActiveEmojiStorageReset: this.setActiveEmojiStorageReset.bind(this),
      getRuntimeStatusUpdateIntervalMs: this.getRuntimeStatusUpdateIntervalMs.bind(this),
      setRuntimeStatusUpdateIntervalMs: this.setRuntimeStatusUpdateIntervalMs.bind(this),
      getActiveIgnoredIds: this.getActiveIgnoredIds.bind(this),
      getActiveTopIgnoredIds: this.getActiveTopIgnoredIds.bind(this),
      getActiveCompactMode: this.getActiveCompactMode.bind(this),
      setActiveCompactMode: this.setActiveCompactMode.bind(this),
      getActiveTopCustomEmojiOnly: this.getActiveTopCustomEmojiOnly.bind(this),
      setActiveTopCustomEmojiOnly: this.setActiveTopCustomEmojiOnly.bind(this),
      getActiveTopAmounts: this.getActiveTopAmounts.bind(this),
      getActiveTopAmountsSnapshot: this.getActiveTopAmountsSnapshot.bind(this),
      setActiveTopAmount: this.setActiveTopAmount.bind(this),
      getActiveSingleChannelModeChannelId: this.getActiveSingleChannelModeChannelId.bind(this),
      setActiveSingleChannelModeChannelId: this.setActiveSingleChannelModeChannelId.bind(this),
      isResetInProgress: this.isResetInProgress.bind(this),
      setResetInProgress: this.setResetInProgress.bind(this),
      getActiveLongTaskPromise: this.getActiveLongTaskPromise.bind(this),
      setActiveLongTaskPromise: this.setActiveLongTaskPromise.bind(this),
      getActiveLongTaskCancel: this.getActiveLongTaskCancel.bind(this),
      setActiveLongTaskCancel: this.setActiveLongTaskCancel.bind(this),
      getActiveLongTaskLabel: this.getActiveLongTaskLabel.bind(this),
      setActiveLongTaskLabel: this.setActiveLongTaskLabel.bind(this),
      clearActiveLongTask: this.clearActiveLongTask.bind(this),
      activeIgnoredIds: this.activeIgnoredIds,
      activeTopIgnoredIds: this.activeTopIgnoredIds
    };

    return this.bindings;
  }
}

module.exports = {
  RuntimeState
};
