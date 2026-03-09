const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/pacing' });

function createRateControlService(context = {}) {
  const {
    RequestPacer,
    requestPacer,
    statusRequestPacer,
    config,
    maxDynamicRps,
    rateLimitEvents,
    getCancellationRequested
  } = context;

  let lastAutoThrottleDownAt = 0;
  let lastAdaptiveSpeedTuneAt = 0;
  const autoThrottleEnabled = Boolean(config.autoThrottleEnabled);
  const autoThrottleCooldownMs = Math.max(10_000, Number(config.autoThrottleCooldownMs || 30_000));
  const autoThrottleMinRps = Math.max(1, Math.min(maxDynamicRps, Number(config.autoThrottleMinRps || 28)));
  const autoThrottleMinEvents = Math.max(2, Number(config.autoThrottleMinEvents || 4));
  const adaptiveSpeedEnabled = Boolean(config.adaptiveSpeedEnabled);
  const adaptiveSpeedTuneIntervalMs = Math.max(5_000, Number(config.adaptiveSpeedTuneIntervalMs || 15_000));
  const adaptiveSpeedMinRps = Math.max(1, Math.min(maxDynamicRps, Number(config.adaptiveSpeedMinRps || 8)));
  const adaptiveSpeedMaxRps = Math.max(adaptiveSpeedMinRps, Math.min(maxDynamicRps, Number(config.adaptiveSpeedMaxRps || maxDynamicRps)));
  const adaptiveSpeedLowPressurePct = Math.max(0, Number(config.adaptiveSpeedLowPressurePct || 1.2));
  const adaptiveSpeedHighPressurePct = Math.max(adaptiveSpeedLowPressurePct, Number(config.adaptiveSpeedHighPressurePct || 6.0));
  const adaptiveSpeedStepUpPct = Math.max(0.5, Number(config.adaptiveSpeedStepUpPct || 4.0));
  const adaptiveSpeedStepDownPct = Math.max(1.0, Number(config.adaptiveSpeedStepDownPct || 8.0));
  const adaptiveSpeedCriticalTimeoutPressurePct = Math.max(
    adaptiveSpeedHighPressurePct,
    Number(config.adaptiveSpeedCriticalTimeoutPressurePct || 20.0)
  );
  const adaptiveSpeedTimeoutStepDownPct = Math.max(
    adaptiveSpeedStepDownPct,
    Number(config.adaptiveSpeedTimeoutStepDownPct || 35.0)
  );

  const readCombinedRecentApiStats = () => {
    const now = Date.now();
    if (typeof RequestPacer.pruneRecentTimestamps === 'function') {
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentRequestTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentRequestTimestamps, now);
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentRateLimitTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentRateLimitTimestamps, now);
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentTimeoutTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentTimeoutTimestamps, now);
    }

    const recentRequests =
      Number(requestPacer.stats.recentRequestTimestamps?.length || 0) +
      Number(statusRequestPacer.stats.recentRequestTimestamps?.length || 0);
    const recentRateLimitEvents =
      Number(requestPacer.stats.recentRateLimitTimestamps?.length || 0) +
      Number(statusRequestPacer.stats.recentRateLimitTimestamps?.length || 0);
    const recentTimeoutEvents =
      Number(requestPacer.stats.recentTimeoutTimestamps?.length || 0) +
      Number(statusRequestPacer.stats.recentTimeoutTimestamps?.length || 0);
    const rateLimitPressurePct = recentRequests > 0 ? (recentRateLimitEvents / recentRequests) * 100 : 0;
    const timeoutPressurePct = recentRequests > 0 ? (recentTimeoutEvents / recentRequests) * 100 : 0;
    const pressurePct = Math.max(rateLimitPressurePct, timeoutPressurePct);

    return {
      recentRequests,
      recentRateLimitEvents,
      recentTimeoutEvents,
      rateLimitPressurePct,
      timeoutPressurePct,
      pressurePct
    };
  };

  const maybeAdaptiveSpeedTune = (force = false) => {
    if (getCancellationRequested() || !adaptiveSpeedEnabled) {
      return;
    }

    const now = Date.now();
    if (!force && (now - lastAdaptiveSpeedTuneAt) < adaptiveSpeedTuneIntervalMs) {
      return;
    }

    const {
      recentRequests,
      recentRateLimitEvents,
      recentTimeoutEvents,
      pressurePct,
      rateLimitPressurePct,
      timeoutPressurePct
    } = readCombinedRecentApiStats();
    if (recentRequests < 120) {
      return;
    }

    const currentRps = Number(requestPacer.getRequestsPerSecond() || 1);
    let nextRps = currentRps;
    let reason = null;

    if (timeoutPressurePct >= adaptiveSpeedCriticalTimeoutPressurePct) {
      nextRps = currentRps * (1 - (adaptiveSpeedTimeoutStepDownPct / 100));
      reason = 'timeout-pressure-critical';
    } else if (pressurePct >= adaptiveSpeedHighPressurePct) {
      nextRps = currentRps * (1 - (adaptiveSpeedStepDownPct / 100));
      reason = 'pressure-high';
    } else if (pressurePct <= adaptiveSpeedLowPressurePct) {
      nextRps = currentRps * (1 + (adaptiveSpeedStepUpPct / 100));
      reason = 'pressure-low';
    }

    nextRps = Math.max(adaptiveSpeedMinRps, Math.min(adaptiveSpeedMaxRps, nextRps));
    if (!reason || Math.abs(nextRps - currentRps) < 0.25) {
      return;
    }

    requestPacer.setRequestsPerSecond(nextRps);
    lastAdaptiveSpeedTuneAt = now;
    logger.info(
      `adaptive-speed ${reason} -> ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec ` +
      `(pressure=${pressurePct.toFixed(1)}%, recentRequests=${recentRequests}, recent429=${recentRateLimitEvents}, recentTimeouts=${recentTimeoutEvents}, ` +
      `429Pressure=${rateLimitPressurePct.toFixed(1)}%, timeoutPressure=${timeoutPressurePct.toFixed(1)}%)`
    );
  };

  const maybeAutoThrottleDown = () => {
    if (getCancellationRequested() || !autoThrottleEnabled) {
      return;
    }

    const now = Date.now();
    if ((now - lastAutoThrottleDownAt) < autoThrottleCooldownMs) {
      return;
    }

    const {
      recentRateLimitEvents,
      recentTimeoutEvents,
      pressurePct: recentPressurePct
    } = readCombinedRecentApiStats();
    if ((recentRateLimitEvents + recentTimeoutEvents) < autoThrottleMinEvents || recentPressurePct < 1.5) {
      return;
    }

    const currentRps = Number(requestPacer.getRequestsPerSecond() || 1);
    const targetRps = Math.max(autoThrottleMinRps, Math.min(maxDynamicRps, currentRps * 0.95));
    if (targetRps >= currentRps) {
      return;
    }

    requestPacer.setRequestsPerSecond(targetRps);
    lastAutoThrottleDownAt = now;
    logger.info(
      `auto-throttle reducing request rate to ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec ` +
      `(recent 429/rest events: ${recentRateLimitEvents}, recent timeouts: ${recentTimeoutEvents} in last minute).`
    );
  };

  const restLogState = {
    lastLoggedAt: 0,
    countSinceLastLog: 0,
    totalRetryAfterMs: 0,
    maxRetryAfterMs: 0
  };
  const timeoutLogState = {
    lastLoggedAt: 0,
    countSinceLastLog: 0,
    maxTimeoutMs: 0,
    lastLabel: null
  };

  const recordRateLimitEvent = (event, source = 'scan') => {
    const safeEvent = {
      at: event?.at || new Date().toISOString(),
      attempt: Number(event?.attempt || 0),
      maxRetries: Number(event?.maxRetries || 0),
      retryAfterMs: Number(event?.retryAfterMs || event?.timeoutMs || 0),
      status: Number(event?.status || 429),
      message: String(event?.message || 'Rate limited'),
      source,
      route: event?.route || null,
      method: event?.method || null,
      global: Boolean(event?.global)
    };

    rateLimitEvents.push(safeEvent);
    if (rateLimitEvents.length > 500) {
      rateLimitEvents.shift();
    }

    if (getCancellationRequested()) {
      return;
    }

    maybeAutoThrottleDown();
    maybeAdaptiveSpeedTune(true);

    if (source !== 'rest') {
      logger.warn(
        `${source}-rate-limit status=${safeEvent.status} retryAfter=${safeEvent.retryAfterMs}ms ` +
        `attempt=${safeEvent.attempt}/${safeEvent.maxRetries} message=${safeEvent.message}`
      );
      return;
    }

    restLogState.countSinceLastLog += 1;
    restLogState.totalRetryAfterMs += Number(safeEvent.retryAfterMs || 0);
    restLogState.maxRetryAfterMs = Math.max(restLogState.maxRetryAfterMs, Number(safeEvent.retryAfterMs || 0));

    const now = Date.now();
    const logIntervalMs = 15_000;
    if (now - restLogState.lastLoggedAt >= logIntervalMs) {
      const count = Math.max(1, Number(restLogState.countSinceLastLog || 0));
      const avgRetryAfterMs = Math.round((restLogState.totalRetryAfterMs || 0) / count);
      const severity = avgRetryAfterMs >= 8000 ? 'high' : avgRetryAfterMs >= 4000 ? 'moderate' : 'low';
      logger.info(
        `api-backoff Discord requested temporary slowing: ${count} event(s), avg wait ${avgRetryAfterMs}ms, max wait ${restLogState.maxRetryAfterMs}ms ` +
        `(last 15s, load=${severity}, scan continues normally)`
      );
      restLogState.lastLoggedAt = now;
      restLogState.countSinceLastLog = 0;
      restLogState.totalRetryAfterMs = 0;
      restLogState.maxRetryAfterMs = 0;
    }
  };

  const recordRequestTimeoutEvent = (event, source = 'scan') => {
    const safeEvent = {
      at: event?.at || new Date().toISOString(),
      attempt: Number(event?.attempt || 0),
      maxRetries: Number(event?.maxRetries || 0),
      timeoutMs: Number(event?.timeoutMs || 0),
      timeoutRetriesPerRequest: Number(event?.timeoutRetriesPerRequest || 0),
      requestLabel: String(event?.requestLabel || 'request'),
      message: String(event?.message || 'Request timed out'),
      source
    };

    if (getCancellationRequested()) {
      return;
    }

    maybeAutoThrottleDown();
    maybeAdaptiveSpeedTune(true);

    timeoutLogState.countSinceLastLog += 1;
    timeoutLogState.maxTimeoutMs = Math.max(timeoutLogState.maxTimeoutMs, Number(safeEvent.timeoutMs || 0));
    timeoutLogState.lastLabel = safeEvent.requestLabel;

    const now = Date.now();
    const logIntervalMs = 15_000;
    const isFinalAttempt = safeEvent.maxRetries > 0 && safeEvent.attempt >= safeEvent.maxRetries;
    if (isFinalAttempt || now - timeoutLogState.lastLoggedAt >= logIntervalMs) {
      logger.warn(
        `request-timeout ${timeoutLogState.countSinceLastLog} timeout event(s) in last 15s, max timeout ${timeoutLogState.maxTimeoutMs}ms, ` +
        `last=${timeoutLogState.lastLabel || 'request'} (scan retries ${safeEvent.timeoutRetriesPerRequest}x before marking location)`
      );
      timeoutLogState.lastLoggedAt = now;
      timeoutLogState.countSinceLastLog = 0;
      timeoutLogState.maxTimeoutMs = 0;
      timeoutLogState.lastLabel = null;
    }
  };

  const readRateLimitPressure = () => {
    const now = Date.now();
    if (typeof RequestPacer.pruneRecentTimestamps === 'function') {
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentRequestTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentRequestTimestamps, now);
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentRateLimitTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentRateLimitTimestamps, now);
      RequestPacer.pruneRecentTimestamps(requestPacer.stats.recentTimeoutTimestamps, now);
      RequestPacer.pruneRecentTimestamps(statusRequestPacer.stats.recentTimeoutTimestamps, now);
    }

    const recentRequests = Number(requestPacer.stats.recentRequestTimestamps?.length || 0) + Number(statusRequestPacer.stats.recentRequestTimestamps?.length || 0);
    const recentRateLimits = Number(requestPacer.stats.recentRateLimitTimestamps?.length || 0) + Number(statusRequestPacer.stats.recentRateLimitTimestamps?.length || 0);
    const recentTimeouts = Number(requestPacer.stats.recentTimeoutTimestamps?.length || 0) + Number(statusRequestPacer.stats.recentTimeoutTimestamps?.length || 0);

    const totalRequests = Number(requestPacer.stats.totalRequests || 0) + Number(statusRequestPacer.stats.totalRequests || 0);
    const explicit429Count = Number(requestPacer.stats.explicit429Count || 0) + Number(statusRequestPacer.stats.explicit429Count || 0);
    const requestTimeoutCount = Number(requestPacer.stats.requestTimeoutCount || 0) + Number(statusRequestPacer.stats.requestTimeoutCount || 0);
    const retryCount = Number(requestPacer.stats.totalRetries || 0) + Number(statusRequestPacer.stats.totalRetries || 0);
    const rateLimitPressure = recentRequests > 0
      ? Math.min(100, (recentRateLimits / recentRequests) * 100)
      : 0;
    const timeoutPressure = recentRequests > 0
      ? Math.min(100, (recentTimeouts / recentRequests) * 100)
      : 0;
    const pressure = Math.max(rateLimitPressure, timeoutPressure);

    return {
      totalRequests,
      explicit429Count,
      requestTimeoutCount,
      retryCount,
      recentRequests,
      recentRateLimits,
      recentTimeouts,
      timeoutPressurePct: timeoutPressure,
      rateLimitOnlyPressurePct: rateLimitPressure,
      rateLimitPressurePct: pressure
    };
  };

  return {
    maybeAdaptiveSpeedTune,
    maybeAutoThrottleDown,
    recordRateLimitEvent,
    recordRequestTimeoutEvent,
    readRateLimitPressure
  };
}

module.exports = {
  createRateControlService
};
