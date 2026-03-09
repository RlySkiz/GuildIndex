const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');

class RequestPacer {
  constructor(options = {}) {
    this.minIntervalMs = Math.max(0, Number(options.minIntervalMs || 80));
    this.retryBufferMs = Math.max(0, Number(options.retryBufferMs || 250));
    this.nextAllowedAt = 0;
    this.stats = {
      totalRequests: 0,
      totalRetries: 0,
      totalWaitMs: 0,
      totalBackoffWaitMs: 0,
      explicit429Count: 0,
      requestTimeoutCount: 0,
      eventCount: 0,
      recentRequestTimestamps: [],
      recentRateLimitTimestamps: [],
      recentTimeoutTimestamps: []
    };
  }

  static pruneRecentTimestamps(buffer, now = Date.now(), windowMs = 60_000) {
    if (!Array.isArray(buffer) || !buffer.length) {
      return;
    }

    const cutoff = now - windowMs;
    while (buffer.length && buffer[0] < cutoff) {
      buffer.shift();
    }
  }

  markRateLimit(now = Date.now()) {
    this.stats.recentRateLimitTimestamps.push(now);
    RequestPacer.pruneRecentTimestamps(this.stats.recentRateLimitTimestamps, now);
  }

  markTimeout(now = Date.now()) {
    this.stats.recentTimeoutTimestamps.push(now);
    RequestPacer.pruneRecentTimestamps(this.stats.recentTimeoutTimestamps, now);
  }

  getRequestsPerSecond() {
    if (this.minIntervalMs <= 0) {
      return 1000;
    }
    return 1000 / this.minIntervalMs;
  }

  setRequestsPerSecond(rps) {
    const parsed = Number(rps);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return false;
    }
    this.minIntervalMs = Math.max(1, Math.ceil(1000 / parsed));
    return true;
  }

  async beforeRequest(options = {}) {
    const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
    const now = Date.now();
    this.stats.totalRequests += 1;
    this.stats.recentRequestTimestamps.push(now);
    RequestPacer.pruneRecentTimestamps(this.stats.recentRequestTimestamps, now);
    RequestPacer.pruneRecentTimestamps(this.stats.recentRateLimitTimestamps, now);
    const waitMs = Math.max(0, this.nextAllowedAt - now);
    if (waitMs > 0) {
      this.stats.totalWaitMs += waitMs;
      let remaining = waitMs;
      while (remaining > 0) {
        if (shouldCancel && shouldCancel()) {
          throw new Error('__SCAN_CANCELLED__');
        }
        const chunk = Math.min(250, remaining);
        await Helper.sleep(chunk);
        remaining -= chunk;
      }
    }
    this.nextAllowedAt = Date.now() + this.minIntervalMs;
  }

  async backoffFor(ms, options = {}) {
    const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
    const waitMs = Math.max(0, Math.ceil(ms) + this.retryBufferMs);
    const nextAt = Date.now() + waitMs;
    if (nextAt > this.nextAllowedAt) {
      this.nextAllowedAt = nextAt;
    }
    if (waitMs > 0) {
      this.stats.totalWaitMs += waitMs;
      this.stats.totalBackoffWaitMs += waitMs;
      let remaining = waitMs;
      while (remaining > 0) {
        if (shouldCancel && shouldCancel()) {
          throw new Error('__SCAN_CANCELLED__');
        }
        const chunk = Math.min(250, remaining);
        await Helper.sleep(chunk);
        remaining -= chunk;
      }
    }
  }
}

const parseRetryAfterMs = Helper.parseRetryAfterMs;

function isRateLimitError(error) {
  return error?.status === 429 || error?.httpStatus === 429 || error?.code === 429;
}

async function executeWithRateLimitRetry(requestFn, requestPacer, options = {}) {
  const maxRetries = Math.max(1, Number(options.maxRetriesPerRequest || 10));
  const shouldCancel = typeof options.shouldCancel === 'function' ? options.shouldCancel : null;
  const requestTimeoutMs = Math.max(1_000, Number(options.requestOperationTimeoutMs || 20_000));
  const timeoutRetriesPerRequest = Math.max(0, Number(options.timeoutRetriesPerRequest || 1));
  const timeoutRetryBackoffMs = Math.max(250, Number(options.timeoutRetryBackoffMs || 1200));
  const requestLabel = String(options.requestLabel || 'request').trim() || 'request';

  const logger = options.logger instanceof DebugLogger
    ? options.logger
    : new DebugLogger({ scope: 'scan/api', enabled: true, debugEnabled: Boolean(options.debugEnabled) });

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (shouldCancel && shouldCancel()) {
      throw new Error('__SCAN_CANCELLED__');
    }

    await requestPacer.beforeRequest({ shouldCancel });
    try {
      const requestTimedOut = Symbol('requestTimeout');
        const result = await Promise.race([
          Promise.resolve(requestFn()),
          Helper.sleep(requestTimeoutMs).then(() => requestTimedOut)
        ]);

      if (result === requestTimedOut) {
        const timeoutError = new Error(`${requestLabel} timed out after ${requestTimeoutMs}ms`);
        timeoutError.code = '__SCAN_REQUEST_TIMEOUT__';
        throw timeoutError;
      }

      return result;
    } catch (error) {
      if (error?.message === '__SCAN_CANCELLED__') {
        throw error;
      }

      if (error?.code === '__SCAN_REQUEST_TIMEOUT__') {
        requestPacer.stats.requestTimeoutCount += 1;
        requestPacer.stats.eventCount += 1;
        if (typeof requestPacer.markTimeout === 'function') {
          requestPacer.markTimeout();
        }

        if (typeof options.onRequestTimeout === 'function') {
          try {
            options.onRequestTimeout({
              at: new Date().toISOString(),
              attempt,
              maxRetries,
              timeoutMs: requestTimeoutMs,
              timeoutRetriesPerRequest,
              requestLabel,
              message: error.message || 'Request timed out'
            });
          } catch {
          }
        }

        const canRetryTimeout = attempt < maxRetries && attempt <= timeoutRetriesPerRequest;
        if (canRetryTimeout) {
          requestPacer.stats.totalRetries += 1;
          await requestPacer.backoffFor(timeoutRetryBackoffMs * attempt, { shouldCancel });
          continue;
        }

        if (typeof options.onRequestTimeout !== 'function') {
          logger.warn(`${requestLabel} exceeded ${requestTimeoutMs}ms; marking location for retry.`);
        }
        throw error;
      }

      if (!isRateLimitError(error)) {
        throw error;
      }

      requestPacer.stats.explicit429Count += 1;
      const retryAfterMs = parseRetryAfterMs(error) ?? 1500;
      requestPacer.stats.totalRetries += 1;
      requestPacer.stats.eventCount += 1;
      if (typeof requestPacer.markRateLimit === 'function') {
        requestPacer.markRateLimit();
      }

      if (typeof options.onRateLimit === 'function') {
        try {
          options.onRateLimit({
            at: new Date().toISOString(),
            attempt,
            maxRetries,
            retryAfterMs,
            status: error?.status ?? error?.httpStatus ?? error?.code ?? 429,
            message: error?.message || 'Rate limited'
          });
        } catch {
        }
      }

      if (attempt >= maxRetries) {
        throw new Error(`Rate-limited and exceeded retry budget (${maxRetries}): ${error.message}`);
      }

      await requestPacer.backoffFor(retryAfterMs, { shouldCancel });
    }
  }

  throw new Error('Unexpected retry loop termination.');
}

module.exports = {
  RequestPacer,
  executeWithRateLimitRetry,
  parseRetryAfterMs,
  isRateLimitError
};
