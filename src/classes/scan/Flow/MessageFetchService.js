const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/fetch' });

async function fetchAllMessages(messageManager, requestPacer, executeWithRateLimitRetry, options = {}) {
  const includeContent = options.includeContent !== false;
  const onMessageScanned = options.onMessageScanned;
  const onBatchProgress = options.onBatchProgress;
  const onHistoryBatchProgress = options.onHistoryBatchProgress;
  const shouldCancel = options.shouldCancel;
  const shouldSkipCurrent = options.shouldSkipCurrent;
  const batchProgressTimeoutMs = Math.max(
    200,
    Number(options.batchProgressTimeoutMs || 1500)
  );

  let before = options.startBeforeId || undefined;
  let count = 0;
  let bytes = 0;
  let newestSeenId = null;
  let exhausted = false;
  let lastCursor = before || null;

  for (;;) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      return {
        count,
        bytes,
        newestSeenId,
        exhausted: false,
        lastCursor,
        cancelled: true
      };
    }
    if (typeof shouldSkipCurrent === 'function' && shouldSkipCurrent()) {
      throw new Error('__SCAN_LOCATION_SKIPPED__');
    }

    const batch = await executeWithRateLimitRetry(
      () => messageManager.fetch({
        limit: 100,
        before,
        cache: false
      }),
      requestPacer,
      options
    );

    if (!batch.size) {
      exhausted = true;
      break;
    }

    if (!newestSeenId) {
      newestSeenId = batch.first()?.id || null;
    }

    for (const message of batch.values()) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        return {
          count,
          bytes,
          newestSeenId,
          exhausted: false,
          lastCursor,
          cancelled: true
        };
      }

      count += 1;
      bytes += Number(options.estimateMessageSize?.(message, { includeContent }) || 0);
      if (typeof onMessageScanned === 'function') {
        onMessageScanned(message);
      }
    }

    before = batch.last()?.id;
    lastCursor = before || lastCursor;

    if (typeof onBatchProgress === 'function') {
      const timedOut = Symbol('batchProgressTimeout');
      try {
        const outcome = await Promise.race([
          Promise.resolve(onBatchProgress({
            resumeBeforeId: before || null,
            batchSize: batch.size
          })),
          Helper.sleep(batchProgressTimeoutMs).then(() => timedOut)
        ]);

        if (outcome === timedOut) {
          logger.warn(`history onBatchProgress exceeded ${batchProgressTimeoutMs}ms; continuing without waiting.`);
        }
      } catch {
      }
    }

    if (typeof onHistoryBatchProgress === 'function') {
      const timedOut = Symbol('historyBatchProgressTimeout');
      try {
        const outcome = await Promise.race([
          Promise.resolve(onHistoryBatchProgress({
            resumeBeforeId: before || null,
            batchSize: batch.size
          })),
          Helper.sleep(batchProgressTimeoutMs).then(() => timedOut)
        ]);

        if (outcome === timedOut) {
          logger.warn(`history onHistoryBatchProgress exceeded ${batchProgressTimeoutMs}ms; continuing without waiting.`);
        }
      } catch {
      }
    }

    if (batch.size < 100) {
      exhausted = true;
      break;
    }
  }

  return {
    count,
    bytes,
    newestSeenId,
    exhausted,
    lastCursor,
    cancelled: false
  };
}

async function fetchMessagesAfter(messageManager, afterId, requestPacer, executeWithRateLimitRetry, options = {}) {
  if (!afterId) {
    return {
      count: 0,
      bytes: 0,
      newestSeenId: null
    };
  }

  const includeContent = options.includeContent !== false;
  const onMessageScanned = options.onMessageScanned;
  const shouldCancel = options.shouldCancel;
  const shouldSkipCurrent = options.shouldSkipCurrent;
  let cursor = afterId;
  let count = 0;
  let bytes = 0;
  let newestSeenId = afterId;

  for (;;) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      throw new Error('__SCAN_CANCELLED__');
    }
    if (typeof shouldSkipCurrent === 'function' && shouldSkipCurrent()) {
      throw new Error('__SCAN_LOCATION_SKIPPED__');
    }

    const batch = await executeWithRateLimitRetry(
      () => messageManager.fetch({
        limit: 100,
        after: cursor,
        cache: false
      }),
      requestPacer,
      options
    );

    if (!batch.size) {
      break;
    }

    const orderedMessages = Helper.sortSnowflakesAscending([...batch.values()]);

    for (const message of orderedMessages) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        throw new Error('__SCAN_CANCELLED__');
      }

      count += 1;
      bytes += Number(options.estimateMessageSize?.(message, { includeContent }) || 0);
      if (typeof onMessageScanned === 'function') {
        onMessageScanned(message);
      }
    }

    const maxId = orderedMessages[orderedMessages.length - 1].id;
    if (!maxId || maxId === cursor) {
      break;
    }

    cursor = maxId;
    newestSeenId = maxId;

    if (batch.size < 100) {
      break;
    }
  }

  return {
    count,
    bytes,
    newestSeenId
  };
}

async function fetchMessagesFromHeadUntilBoundary(
  messageManager,
  boundaryIds = [],
  requestPacer,
  executeWithRateLimitRetry,
  options = {}
) {
  const normalizedBoundaryIds = new Set(
    (Array.isArray(boundaryIds) ? boundaryIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  );
  if (!normalizedBoundaryIds.size) {
    return {
      count: 0,
      bytes: 0,
      newestSeenId: null,
      boundaryMatched: false
    };
  }

  const includeContent = options.includeContent !== false;
  const onMessageScanned = options.onMessageScanned;
  const shouldCancel = options.shouldCancel;
  const shouldSkipCurrent = options.shouldSkipCurrent;
  let before = undefined;
  let count = 0;
  let bytes = 0;
  let newestSeenId = null;
  let boundaryMatched = false;

  for (;;) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      throw new Error('__SCAN_CANCELLED__');
    }
    if (typeof shouldSkipCurrent === 'function' && shouldSkipCurrent()) {
      throw new Error('__SCAN_LOCATION_SKIPPED__');
    }

    const batch = await executeWithRateLimitRetry(
      () => messageManager.fetch({
        limit: 100,
        before,
        cache: false
      }),
      requestPacer,
      options
    );

    if (!batch.size) {
      break;
    }

    const orderedMessages = Helper.sortMessagesDescBySnowflake([...batch.values()]);
    if (!newestSeenId) {
      newestSeenId = orderedMessages[0]?.id || null;
    }

    for (const message of orderedMessages) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        throw new Error('__SCAN_CANCELLED__');
      }

      const messageId = String(message?.id || '').trim();
      if (!messageId) {
        continue;
      }

      if (normalizedBoundaryIds.has(messageId)) {
        boundaryMatched = true;
        break;
      }

      count += 1;
      bytes += Number(options.estimateMessageSize?.(message, { includeContent }) || 0);
      if (typeof onMessageScanned === 'function') {
        onMessageScanned(message);
      }
    }

    if (boundaryMatched) {
      break;
    }

    before = batch.last()?.id;
    if (!before || batch.size < 100) {
      break;
    }
  }

  return {
    count,
    bytes,
    newestSeenId,
    boundaryMatched
  };
}

async function fetchMessageIfExists(messageManager, messageId, requestPacer, executeWithRateLimitRetry, options = {}) {
  const normalizedId = String(messageId || '').trim();
  if (!normalizedId) {
    return null;
  }

  if (typeof options.shouldCancel === 'function' && options.shouldCancel()) {
    throw new Error('__SCAN_CANCELLED__');
  }
  if (typeof options.shouldSkipCurrent === 'function' && options.shouldSkipCurrent()) {
    throw new Error('__SCAN_LOCATION_SKIPPED__');
  }

  try {
    return await executeWithRateLimitRetry(
      () => messageManager.fetch(normalizedId, { cache: false }),
      requestPacer,
      options
    );
  } catch (error) {
    const code = Number(error?.code || error?.rawError?.code || 0);
    if (code === 10008 || code === 10003) {
      return null;
    }
    throw error;
  }
}

module.exports = {
  fetchAllMessages,
  fetchMessagesAfter,
  fetchMessagesFromHeadUntilBoundary,
  fetchMessageIfExists
};
