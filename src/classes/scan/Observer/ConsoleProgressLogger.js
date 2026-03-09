const { DebugLogger } = require('../../../util/DebugLogger');

class ConsoleProgressLogger {
  constructor(options = {}) {
    this.outputFolderPath = String(options.outputFolderPath || '').trim();
    this.baseIntervalMs = Math.max(1000, Number(options.baseIntervalMs || 5000));
    this.baselineRps = Math.max(1, Number(options.baselineRps || 12.5));
    this.calculateDirectorySizeBytes = options.calculateDirectorySizeBytes;
    this.formatBytes = options.formatBytes;
    this.formatGroupedNumber = options.formatGroupedNumber;
    this.formatLocalizedDecimal = options.formatLocalizedDecimal;
    this.logger = options.logger instanceof DebugLogger
      ? options.logger
      : new DebugLogger({ scope: 'scan/progress' });

    this.lastProgressAt = 0;
    this.lastTotalMessages = 0;
    this.activeScanLocation = 'n/a';
    this.outputFolderSizeBytes = 0;
    this.outputFolderSizeKnown = false;
    this.outputFolderSizeLastRefreshAt = 0;
    this.outputFolderSizeInFlight = false;
  }

  setActiveLocation(kind, location) {
    const label = location
      ? `${location.name || `${kind}-${location.id}`} (${location.id})`
      : 'n/a';
    this.activeScanLocation = `${kind}:${label}`;
  }

  getIntervalMs(currentRps) {
    const safeCurrentRps = Math.max(0.1, Number(currentRps || this.baselineRps));
    const scaled = Math.round(this.baseIntervalMs * (this.baselineRps / safeCurrentRps));
    return Math.max(1000, Math.min(this.baseIntervalMs, scaled));
  }

  maybeLog(params = {}) {
    if (params.cancellationRequested) {
      return;
    }

    if (typeof params.onBeforeLog === 'function') {
      params.onBeforeLog();
    }

    const now = Date.now();
    const currentRps = Number(params.currentRps || 0);
    const currentIntervalMs = this.getIntervalMs(currentRps);
    if (!params.force && (now - this.lastProgressAt) < currentIntervalMs) {
      return;
    }

    this.#refreshOutputDirSize(now, currentIntervalMs, Boolean(params.force));

    const totalMessages = Math.max(0, Number(params.totalMessages || 0));
    const deltaMessages = Math.max(0, totalMessages - this.lastTotalMessages);
    const channelsDone = Math.max(0, Number(params.channelsDone || 0));
    const channelsTotal = Math.max(0, Number(params.channelsTotal || 0));
    const liveQueueSize = Math.max(0, Number(params.liveQueueSize || 0));
    const pressure = params.pressure || {};
    const pressurePct = Number(pressure.rateLimitPressurePct || 0);
    const pressureLevel = pressurePct >= 20 ? 'high' : pressurePct >= 10 ? 'moderate' : 'low';
    const combinedRequestsPerMinute = Number(pressure.recentRequests || 0);
    const combinedRequestsPerSecond = combinedRequestsPerMinute / 60;
    const outputFolderLabel = this.outputFolderSizeKnown ? this.formatBytes(this.outputFolderSizeBytes) : 'calculating...';
    const scanTargetRps = Number(currentRps || 0);

    const line =
      `[scan] ${String(params.phase || 'Running')} | channels ${channelsDone}/${channelsTotal} | ` +
      `current ${this.activeScanLocation} | messages ${totalMessages} (+${deltaMessages}) | ` +
      `liveQueue ${liveQueueSize} | apiLoad ${pressureLevel} (${pressurePct.toFixed(1)}%) | ` +
      `apiCalls ${this.formatLocalizedDecimal(combinedRequestsPerSecond, 1)}/s ` +
      `(${this.formatGroupedNumber(combinedRequestsPerMinute)}/min), target ${this.formatLocalizedDecimal(scanTargetRps, 0)}/s | ` +
      `logInterval ${(currentIntervalMs / 1000).toFixed(1)}s | outputDir ${outputFolderLabel}`;

    this.logger.info(line);
    this.lastProgressAt = now;
    this.lastTotalMessages = totalMessages;
  }

  #refreshOutputDirSize(now, intervalMs, force) {
    if (!this.outputFolderPath || typeof this.calculateDirectorySizeBytes !== 'function') {
      return;
    }

    const shouldRefresh = force || (now - this.outputFolderSizeLastRefreshAt) >= intervalMs;
    if (!shouldRefresh || this.outputFolderSizeInFlight) {
      return;
    }

    this.outputFolderSizeInFlight = true;
    this.outputFolderSizeLastRefreshAt = now;
    void this.calculateDirectorySizeBytes(this.outputFolderPath)
      .then((sizeBytes) => {
        this.outputFolderSizeBytes = Math.max(0, Number(sizeBytes || 0));
        this.outputFolderSizeKnown = true;
      })
      .catch(() => {
      })
      .finally(() => {
        this.outputFolderSizeInFlight = false;
      });
  }
}

module.exports = {
  ConsoleProgressLogger
};
