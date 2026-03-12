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
    this.activeScanLocationLabel = 'n/a';
    this.lastLoggedLocationLabel = null;
    this.lastPhaseLabel = null;
    this.outputFolderSizeBytes = 0;
    this.outputFolderSizeKnown = false;
    this.outputFolderSizeLastRefreshAt = 0;
    this.outputFolderSizeInFlight = false;
  }

  setActiveLocation(kind, location) {
    const normalizedKind = String(kind || 'location').trim() || 'location';
    const rawName = String(location?.name || '').trim();
    const rawId = String(location?.id || '').trim();
    const displayName = rawName || rawId || `${normalizedKind}-unknown`;
    this.activeScanLocationLabel = `${normalizedKind}: ${displayName}`;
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
    const phaseLabel = String(params.phase || 'Running').trim() || 'Running';
    const channelsTotalLabel = channelsTotal > 0 ? this.formatGroupedNumber(channelsTotal) : '?';
    const activeLocationLabel = this.#trimLabel(this.activeScanLocationLabel, 78);
    const phaseChanged = phaseLabel !== this.lastPhaseLabel;
    const locationChanged = activeLocationLabel !== this.lastLoggedLocationLabel;
    const lines = [];

    if (phaseChanged) {
      lines.push('------------------------------------------------------------');
      lines.push(`phase ${phaseLabel}`);
    } else {
      lines.push('------------------------------');
      lines.push(phaseLabel);
    }

    lines.push(
      `progress ch ${this.formatGroupedNumber(channelsDone)}/${channelsTotalLabel} | ` +
      `msgs ${this.formatGroupedNumber(totalMessages)} (+${this.formatGroupedNumber(deltaMessages)}) | ` +
      `live ${this.formatGroupedNumber(liveQueueSize)}`
    );
    lines.push(
      `api ${pressureLevel} ${this.formatLocalizedDecimal(pressurePct, 1)}% | ` +
      `${this.formatLocalizedDecimal(combinedRequestsPerSecond, 1)}/s | ` +
      `target ${this.formatLocalizedDecimal(scanTargetRps, 0)}/s`
    );

    if (phaseChanged || locationChanged || params.force) {
      lines.push(`active ${activeLocationLabel}`);
    }

    if (phaseChanged || params.force) {
      lines.push(`output ${outputFolderLabel}`);
    }

    this.logger.info(lines.join('\n'));
    this.lastProgressAt = now;
    this.lastTotalMessages = totalMessages;
    this.lastPhaseLabel = phaseLabel;
    this.lastLoggedLocationLabel = activeLocationLabel;
  }

  #trimLabel(value, maxLength = 78) {
    const text = String(value || '').trim() || 'n/a';
    if (text.length <= maxLength) {
      return text;
    }
    return `${text.slice(0, Math.max(1, maxLength - 1))}…`;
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
