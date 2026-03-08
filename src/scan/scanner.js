const fs = require('fs/promises');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  ChannelType,
  PermissionsBitField,
  Routes
} = require('discord.js');
const { estimateMessageSize, analyzeMessageArtifacts, buildCustomEmojiUrl } = require('./byteEstimator');
const { PersistentScanStore } = require('../storage/persistentStore');
const {
  removeLocationStorage,
  listMessageShardFiles,
  readRecentStoredMessageRecordsFromShards
} = require('../storage/messageShardStore');

const DISCORD_EPOCH_MS = 1420070400000n;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
        await sleep(chunk);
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
        await sleep(chunk);
        remaining -= chunk;
      }
    }
  }
}

function parseRetryAfterMs(error) {
  const sec =
    error?.data?.retry_after ??
    error?.rawError?.retry_after ??
    error?.requestData?.json?.retry_after;

  if (typeof sec === 'number' && Number.isFinite(sec)) {
    return Math.max(0, sec * 1000);
  }

  const headerValue =
    error?.headers?.['retry-after'] ??
    error?.response?.headers?.['retry-after'] ??
    error?.response?.headers?.get?.('retry-after');

  const parsed = Number(headerValue);
  if (Number.isFinite(parsed)) {
    return Math.max(0, parsed * 1000);
  }

  return null;
}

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

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (shouldCancel && shouldCancel()) {
      throw new Error('__SCAN_CANCELLED__');
    }

    await requestPacer.beforeRequest({ shouldCancel });
    try {
      const requestTimedOut = Symbol('requestTimeout');
      const result = await Promise.race([
        Promise.resolve(requestFn()),
        sleep(requestTimeoutMs).then(() => requestTimedOut)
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
          console.warn(`[scan][request-timeout] ${requestLabel} exceeded ${requestTimeoutMs}ms; marking location for retry.`);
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

function snowflakeToBigInt(value) {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function snowflakeToTimestampMs(value) {
  const id = snowflakeToBigInt(value);
  if (id <= 0n) return Number.MAX_SAFE_INTEGER;
  return Number((id >> 22n) + DISCORD_EPOCH_MS);
}

function sortLocationsByResumeOldestFirst(items, store) {
  return [...items].sort((a, b) => {
    const aCp = store.getCheckpoint(a.id);
    const bCp = store.getCheckpoint(b.id);
    const aIncomplete = Boolean(aCp && !aCp.completed && aCp.resumeBeforeId);
    const bIncomplete = Boolean(bCp && !bCp.completed && bCp.resumeBeforeId);

    if (aIncomplete !== bIncomplete) {
      return aIncomplete ? -1 : 1;
    }

    const aTs = aCp?.resumeBeforeId ? snowflakeToTimestampMs(aCp.resumeBeforeId) : Number.MAX_SAFE_INTEGER;
    const bTs = bCp?.resumeBeforeId ? snowflakeToTimestampMs(bCp.resumeBeforeId) : Number.MAX_SAFE_INTEGER;
    if (aTs !== bTs) {
      return aTs - bTs;
    }

    return (a.name || '').localeCompare(b.name || '');
  });
}

function sortSnowflakesAscending(ids) {
  return [...ids].sort((a, b) => {
    const aId = snowflakeToBigInt(a.id || a);
    const bId = snowflakeToBigInt(b.id || b);
    if (aId < bId) return -1;
    if (aId > bId) return 1;
    return 0;
  });
}

function isThreadCapableParent(channel) {
  return [
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildForum,
    ChannelType.GuildMedia
  ].includes(channel.type);
}

function isMessageContainerChannel(channel) {
  if (!channel) return false;
  if (channel.isThread?.()) return false;
  return channel.isTextBased?.() && channel.type !== ChannelType.GuildForum && channel.type !== ChannelType.GuildMedia;
}

function isScannableParentChannel(channel) {
  if (!channel || channel.isThread?.()) {
    return false;
  }
  return isMessageContainerChannel(channel) || isThreadCapableParent(channel);
}

async function fetchAllMessages(messageManager, requestPacer, options = {}) {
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
      bytes += estimateMessageSize(message, { includeContent });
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
          sleep(batchProgressTimeoutMs).then(() => timedOut)
        ]);

        if (outcome === timedOut) {
          console.warn(
            `[scan][history] onBatchProgress exceeded ${batchProgressTimeoutMs}ms; continuing without waiting.`
          );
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
          sleep(batchProgressTimeoutMs).then(() => timedOut)
        ]);

        if (outcome === timedOut) {
          console.warn(
            `[scan][history] onHistoryBatchProgress exceeded ${batchProgressTimeoutMs}ms; continuing without waiting.`
          );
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

async function fetchMessagesAfter(messageManager, afterId, requestPacer, options = {}) {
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

    const orderedMessages = sortSnowflakesAscending([...batch.values()]);

    for (const message of orderedMessages) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        throw new Error('__SCAN_CANCELLED__');
      }

      count += 1;
      bytes += estimateMessageSize(message, { includeContent });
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

function toChannelDescriptor(channel) {
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    parentId: channel.parentId || null
  };
}

function queueReadStateRecord(store, payload = {}) {
  if (!store) return;
  store.queueMessage({
    recordType: 'read-state',
    at: new Date().toISOString(),
    ...payload
  });
}

function upsertChannelReport(channelsReport, channelReport) {
  const index = channelsReport.findIndex((item) => item.id === channelReport.id);
  if (index === -1) {
    channelsReport.push(channelReport);
  } else {
    channelsReport[index] = channelReport;
  }
}

function upsertThreadReport(channelsReport, parentChannel, threadReport) {
  let parentReport = channelsReport.find((item) => item.id === parentChannel.id);
  if (!parentReport) {
    parentReport = {
      ...toChannelDescriptor(parentChannel),
      messageCount: 0,
      estimatedBytes: 0,
      newestSeenId: null,
      catchupMessageCount: 0,
      catchupEstimatedBytes: 0,
      threads: [],
      errors: []
    };
    channelsReport.push(parentReport);
  }

  const threadIndex = parentReport.threads.findIndex((item) => item.id === threadReport.id);
  if (threadIndex === -1) {
    parentReport.threads.push(threadReport);
  } else {
    parentReport.threads[threadIndex] = threadReport;
  }
}

function collectRetryTargets(allChannels, threadMap, store, ignoredIds = new Set()) {
  const checkpoints = store.getCheckpoints();
  const channelById = new Map(allChannels.map((channel) => [channel.id, channel]));
  const threadById = new Map();

  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      threadById.set(thread.id, thread);
    }
  }

  const channelTargets = [];
  const threadTargets = [];

  for (const [id, checkpoint] of Object.entries(checkpoints)) {
    if (ignoredIds.has(id)) {
      continue;
    }

    if (!checkpoint?.needsRetry) {
      continue;
    }

    if (channelById.has(id)) {
      channelTargets.push(channelById.get(id));
      continue;
    }

    if (threadById.has(id)) {
      threadTargets.push(threadById.get(id));
    }
  }

  const channelTargetIds = new Set(channelTargets.map((item) => item.id));
  const filteredThreadTargets = threadTargets.filter(
    (thread) => !channelTargetIds.has(thread.parentId) && !ignoredIds.has(thread.parentId)
  );

  return {
    channelTargets: sortLocationsByResumeOldestFirst(channelTargets, store),
    threadTargets: sortLocationsByResumeOldestFirst(filteredThreadTargets, store)
  };
}

function getThreadApiMessageCount(thread) {
  const total =
    Number(thread?.totalMessageSent ?? thread?.total_message_sent ?? NaN);
  if (Number.isFinite(total) && total >= 0) {
    return total;
  }

  const fallback = Number(thread?.messageCount ?? thread?.message_count ?? 0);
  return Number.isFinite(fallback) && fallback >= 0 ? fallback : 0;
}

function calculateThreadRoughEstimate(threadMap, store) {
  if (store && typeof store.getThreadEstimateCounters === 'function') {
    const cached = store.getThreadEstimateCounters();
    if (Number(cached.threadCountWithEstimate || 0) > 0) {
      return cached;
    }
  }

  let estimatedTotal = 0;
  let estimatedRemaining = 0;
  let threadCountWithEstimate = 0;

  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      const apiCount = getThreadApiMessageCount(thread);
      if (!Number.isFinite(apiCount) || apiCount <= 0) {
        continue;
      }

      threadCountWithEstimate += 1;
      estimatedTotal += apiCount;

      const checkpoint = store.getCheckpoint(thread.id) || {};
      const scanned = Number(checkpoint.messageCount || 0);
      estimatedRemaining += Math.max(0, apiCount - scanned);
    }
  }

  return {
    estimatedTotal,
    estimatedRemaining,
    threadCountWithEstimate
  };
}

function seedThreadEstimateCheckpoints(threadMap, store) {
  if (!store || typeof store.upsertCheckpoint !== 'function') {
    return 0;
  }

  let seeded = 0;
  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      if (!thread?.id) {
        continue;
      }

      const expectedTotalMessages = getThreadApiMessageCount(thread);
      const checkpoint = store.getCheckpoint(thread.id) || {};
      const existingExpected = Math.max(0, Number(checkpoint.expectedTotalMessages || 0));
      const existingType = String(checkpoint.type || '').trim().toLowerCase();
      if (existingType === 'thread' && existingExpected === expectedTotalMessages) {
        continue;
      }

      store.upsertCheckpoint(thread.id, {
        id: thread.id,
        type: 'thread',
        name: thread.name,
        parentId: thread.parentId || null,
        expectedTotalMessages
      });
      seeded += 1;
    }
  }

  return seeded;
}

async function runStartupDeltaBackfill(guild, allChannels, threadMap, requestPacer, options = {}) {
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const ignoredIds = options.ignoredIds || new Set();
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  let channelDeltaMessages = 0;
  let threadDeltaMessages = 0;
  let channelTargets = 0;
  let channelProcessed = 0;
  let threadTargets = 0;
  let threadProcessed = 0;
  let sweepChecked = 0;
  let sweepDeleted = 0;

  const recentRecordsByLocation = new Map();
  try {
    const recentRecordsLimit = Math.max(2000, Number(options.startupDeltaDeleteSweepRecordsLimit || 20000));
    const recentRecords = await readRecentStoredMessageRecordsFromShards(options.messagesRootPath, recentRecordsLimit);
    for (const record of recentRecords) {
      const locationId = String(record?.channelId || '').trim();
      if (!locationId) {
        continue;
      }
      const current = recentRecordsByLocation.get(locationId) || [];
      current.push(record);
      recentRecordsByLocation.set(locationId, current);
    }
  } catch {
  }

  for (const channel of allChannels) {
    if (ignoredIds.has(channel.id) || !isMessageContainerChannel(channel)) {
      continue;
    }
    const checkpoint = store.getCheckpoint(channel.id) || {};
    if (resolveCheckpointNewestSeenId(checkpoint)) {
      channelTargets += 1;
    }
  }

  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
        continue;
      }
      const checkpoint = store.getCheckpoint(thread.id) || {};
      if (resolveCheckpointNewestSeenId(checkpoint)) {
        threadTargets += 1;
      }
    }
  }

  for (const channel of allChannels) {
    if (ignoredIds.has(channel.id)) {
      continue;
    }

    if (typeof shouldCancel === 'function' && shouldCancel()) {
      break;
    }

    if (!isMessageContainerChannel(channel)) {
      continue;
    }

    const checkpoint = store.getCheckpoint(channel.id) || {};
    const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
    if (!checkpointNewestSeenId) {
      continue;
    }

    try {
      let deltaBoundaryNewest = [];
      const previousBoundaryEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
        channelId: channel.id,
        parentId: null
      });
      const delta = await fetchMessagesAfter(channel.messages, checkpointNewestSeenId, requestPacer, {
        ...options,
        requestLabel: `startup-delta channel ${channel.name || channel.id} (${channel.id})`,
        onMessageScanned: (message) => {
          deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
          if (typeof options.onMessageScanned === 'function') {
            options.onMessageScanned(message);
          }
        }
      });
      if (delta.count > 0) {
        channelDeltaMessages += delta.count;
      }

      const mergedFirstBoundary =
        deltaBoundaryNewest.length > 0
          ? [
            ...deltaBoundaryNewest,
            ...previousBoundaryEntries.filter((entry) => !deltaBoundaryNewest.some((next) => String(next?.id || '') === String(entry?.id || '')))
          ].slice(0, 10)
          : previousBoundaryEntries.slice(0, 10);

      await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, mergedFirstBoundary);

      const sweep = await runQuickDeletionSweepForLocation(
        channel,
        channel.id,
        recentRecordsByLocation,
        store,
        null
      );
      sweepChecked += Number(sweep.checked || 0);
      sweepDeleted += Number(sweep.deleted || 0);

      const nextCheckpoint = store.upsertCheckpoint(channel.id, {
        id: channel.id,
        type: 'channel',
        name: channel.name,
        parentId: null,
        completed: checkpoint.completed,
        needsRetry: false,
        lastError: null,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: Math.max(0, Number(checkpoint.messageCount || 0) + delta.count - Number(sweep.deleted || 0)),
        estimatedBytes: Number(checkpoint.estimatedBytes || 0) + delta.bytes,
        newestSeenId: delta.newestSeenId || checkpointNewestSeenId || null,
        first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
      });
      queueReadStateRecord(store, {
        locationId: channel.id,
        locationType: 'channel',
        ...nextCheckpoint
      });

      channelProcessed += 1;
      if (onProgress) {
        await onProgress({
          phase: 'channels',
          channelProcessed,
          channelTargets,
          threadProcessed,
          threadTargets,
          channelDeltaMessages,
          threadDeltaMessages,
          totalDeltaMessages: channelDeltaMessages + threadDeltaMessages
        });
      }

    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') {
        return {
          channelDeltaMessages,
          threadDeltaMessages,
          totalDeltaMessages: channelDeltaMessages + threadDeltaMessages,
          channelTargets,
          channelProcessed,
          threadTargets,
          threadProcessed
        };
      }

      store.upsertCheckpoint(channel.id, {
        id: channel.id,
        type: 'channel',
        name: channel.name,
        parentId: null,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: `Startup delta backfill failed: ${error.message}`,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: Number(checkpoint.messageCount || 0),
        estimatedBytes: Number(checkpoint.estimatedBytes || 0),
        newestSeenId: checkpoint.newestSeenId || null
      });
    }
  }

  for (const threads of threadMap.values()) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      break;
    }

    for (const thread of threads.values()) {
      if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
        continue;
      }

      if (typeof shouldCancel === 'function' && shouldCancel()) {
        break;
      }

      const checkpoint = store.getCheckpoint(thread.id) || {};
      const checkpointNewestSeenId = resolveCheckpointNewestSeenId(checkpoint);
      if (!checkpointNewestSeenId) {
        continue;
      }

      try {
        let deltaBoundaryNewest = [];
        const previousBoundaryEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
          channelId: thread.id,
          parentId: thread.parentId || null
        });
        if (!thread.joined && thread.joinable) {
          await tryJoinThread(thread, [], requestPacer, options);
        }

        const delta = await fetchMessagesAfter(thread.messages, checkpointNewestSeenId, requestPacer, {
          ...options,
          requestLabel: `startup-delta thread ${thread.name || thread.id} (${thread.id})`,
          onMessageScanned: (message) => {
            deltaBoundaryNewest = recordDeltaBoundaryNewestCandidate(deltaBoundaryNewest, message, 10);
            if (typeof options.onMessageScanned === 'function') {
              options.onMessageScanned(message);
            }
          }
        });
        if (delta.count > 0) {
          threadDeltaMessages += delta.count;
        }

        const mergedFirstBoundary =
          deltaBoundaryNewest.length > 0
            ? [
              ...deltaBoundaryNewest,
              ...previousBoundaryEntries.filter((entry) => !deltaBoundaryNewest.some((next) => String(next?.id || '') === String(entry?.id || '')))
            ].slice(0, 10)
            : previousBoundaryEntries.slice(0, 10);

        await persistFirstBoundaryForLocation(store, {
          channelId: thread.id,
          parentId: thread.parentId || null
        }, mergedFirstBoundary);

        const sweep = await runQuickDeletionSweepForLocation(
          thread,
          thread.id,
          recentRecordsByLocation,
          store,
          thread.parentId || null
        );
        sweepChecked += Number(sweep.checked || 0);
        sweepDeleted += Number(sweep.deleted || 0);

        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          id: thread.id,
          type: 'thread',
          name: thread.name,
          parentId: thread.parentId || null,
          expectedTotalMessages: getThreadApiMessageCount(thread),
          completed: checkpoint.completed,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: Math.max(0, Number(checkpoint.messageCount || 0) + delta.count - Number(sweep.deleted || 0)),
          estimatedBytes: Number(checkpoint.estimatedBytes || 0) + delta.bytes,
          newestSeenId: delta.newestSeenId || checkpointNewestSeenId || null,
          first10MessageIds: mergedFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });

        threadProcessed += 1;
        if (onProgress) {
          await onProgress({
            phase: 'threads',
            channelProcessed,
            channelTargets,
            threadProcessed,
            threadTargets,
            channelDeltaMessages,
            threadDeltaMessages,
            totalDeltaMessages: channelDeltaMessages + threadDeltaMessages
          });
        }
      } catch (error) {
        if (error.message === '__SCAN_CANCELLED__') {
          throw error;
        }

        store.upsertCheckpoint(thread.id, {
          id: thread.id,
          type: 'thread',
          name: thread.name,
          parentId: thread.parentId || null,
          expectedTotalMessages: getThreadApiMessageCount(thread),
          completed: false,
          needsRetry: true,
          retryCount: Number(checkpoint.retryCount || 0) + 1,
          lastError: `Startup delta backfill failed: ${error.message}`,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: Number(checkpoint.messageCount || 0),
          estimatedBytes: Number(checkpoint.estimatedBytes || 0),
          newestSeenId: checkpoint.newestSeenId || null
        });
      }
    }
  }

  await store.saveStateQueued();
  return {
    channelDeltaMessages,
    threadDeltaMessages,
    totalDeltaMessages: channelDeltaMessages + threadDeltaMessages,
    sweepChecked,
    sweepDeleted
  };
}

function getRetryPendingCounts(allChannels, threadMap, store, ignoredIds = new Set()) {
  if (store && typeof store.getRetryPendingCounts === 'function' && (!ignoredIds || ignoredIds.size === 0)) {
    return store.getRetryPendingCounts();
  }

  const { channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds);
  return {
    channels: channelTargets.length,
    threads: threadTargets.length
  };
}

function summarizeHistoryBackfillQueue(allChannels, store, ignoredIds = new Set(), onlyChannelId = null) {
  const normalizedOnly = String(onlyChannelId || '').trim() || null;

  let total = 0;
  let incremental = 0;
  let full = 0;
  let completed = 0;

  for (const channel of allChannels) {
    if (!channel?.id || !isScannableParentChannel(channel)) {
      continue;
    }

    const channelId = String(channel.id || '').trim();
    if (!channelId) {
      continue;
    }

    if (normalizedOnly && channelId !== normalizedOnly && String(channel.parentId || '') !== normalizedOnly) {
      continue;
    }

    if (!normalizedOnly && (ignoredIds.has(channelId) || ignoredIds.has(String(channel.parentId || '')))) {
      continue;
    }

    const classified = classifyHistoryBackfillChannel(channel, store);
    if (classified.priority >= 99) {
      completed += 1;
      continue;
    }

    total += 1;
    if (classified.priority === 0) {
      full += 1;
    } else {
      incremental += 1;
    }
  }

  return {
    total,
    incremental,
    full,
    completed
  };
}

function hasStoredBoundaryForCheckpoint(checkpoint = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    return false;
  }
  const first10 = Array.isArray(checkpoint.first10MessageIds)
    ? checkpoint.first10MessageIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  return first10.length > 0;
}

function resolveCheckpointNewestSeenId(checkpoint = {}) {
  const newestSeenId = String(checkpoint?.newestSeenId || '').trim();
  if (newestSeenId) {
    return newestSeenId;
  }
  const first10 = Array.isArray(checkpoint?.first10MessageIds)
    ? checkpoint.first10MessageIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  return first10.length > 0 ? first10[0] : '';
}

function recordDeltaBoundaryNewestCandidate(boundary = [], message = null, limit = 10) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const id = String(message.id);
  if (boundary.some((entry) => String(entry?.id || '') === id)) {
    return boundary;
  }

  const createdTimestamp = Number(message.createdTimestamp || snowflakeToTimestampMs(message.id));
  const next = [
    {
      id,
      createdTimestamp: Number.isFinite(createdTimestamp) ? createdTimestamp : null
    },
    ...boundary
  ];
  return next.slice(0, normalizedLimit);
}

function buildFixedDeletionSweepThreshold(totalMessages) {
  const total = Math.max(0, Number(totalMessages || 0));
  if (total <= 0) {
    return {
      maxChecks: 0,
      minChecksBeforeStop: 0,
      existsStreakStop: 0
    };
  }

  const maxChecks = Math.max(1, Math.min(1000, total));
  const minChecksBeforeStop = Math.max(1, Math.min(500, maxChecks));
  const existsStreakStop = Math.max(1, Math.min(100, maxChecks));
  return {
    maxChecks,
    minChecksBeforeStop,
    existsStreakStop
  };
}

async function runQuickDeletionSweepForLocation(locationRef, locationId, recentRecordsByLocation, store, parentId = null) {
  const records = Array.isArray(recentRecordsByLocation?.get?.(String(locationId || '').trim()))
    ? recentRecordsByLocation.get(String(locationId || '').trim())
    : [];
  const threshold = buildFixedDeletionSweepThreshold(records.length);
  if (threshold.maxChecks <= 0) {
    return {
      checked: 0,
      deleted: 0
    };
  }

  let checked = 0;
  let deleted = 0;
  let existsStreak = 0;
  for (const record of records) {
    if (checked >= threshold.maxChecks) {
      break;
    }

    const messageId = String(record?.id || '').trim();
    if (!messageId) {
      continue;
    }

    checked += 1;
    try {
      await locationRef.messages.fetch(messageId, { cache: false });
      existsStreak += 1;
    } catch (error) {
      const code = Number(error?.code || error?.rawError?.code || 0);
      if (code === 10008 || code === 10003) {
        deleted += 1;
        existsStreak = 0;
        if (store && typeof store.queueMessage === 'function') {
          store.queueMessage({
            recordType: 'message-delete',
            at: new Date().toISOString(),
            id: messageId,
            channelId: String(locationId || '').trim(),
            parentId: String(parentId || '').trim() || null,
            source: 'startup-delta-boundary-sweep'
          });
        }
      } else {
        existsStreak += 1;
      }
    }

    if (checked >= threshold.minChecksBeforeStop && existsStreak >= threshold.existsStreakStop) {
      break;
    }
  }

  return {
    checked,
    deleted
  };
}

function classifyHistoryBackfillChannel(channel, store, liveCaptureState, threadMap) {
  const channelId = String(channel?.id || '').trim();
  const checkpoint = store.getCheckpoint(channelId) || {};
  const hasCheckpoint = Object.keys(checkpoint || {}).length > 0;
  const isCompleted = Boolean(checkpoint.completed);
  const hasResumeCursor = Boolean(String(checkpoint.resumeBeforeId || '').trim());
  const hasBoundary = hasStoredBoundaryForCheckpoint(checkpoint);
  const hasMessages = Math.max(0, Number(checkpoint.messageCount || 0)) > 0;
  const isNewLocation = !hasCheckpoint || (!hasBoundary && !hasMessages && !hasResumeCursor && !isCompleted);
  const hasNewestSeen = Boolean(String(checkpoint.newestSeenId || '').trim());
  const isIncomplete = hasResumeCursor || !isCompleted || (!hasBoundary && !hasNewestSeen);

  let priority = 99;
  if (isNewLocation) {
    priority = 0;
  } else if (isIncomplete) {
    priority = 1;
  }

  return {
    channel,
    priority,
    checkpoint
  };
}

function buildHistoryBackfillQueue(allChannels, store, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const liveCaptureState = options.liveCaptureState || null;
  const threadMap = options.threadMap || new Map();

  const scoped = [];
  for (const channel of allChannels) {
    if (!channel?.id || !isScannableParentChannel(channel)) {
      continue;
    }

    const channelId = String(channel.id || '').trim();
    if (!channelId) {
      continue;
    }

    if (onlyChannelId && channelId !== onlyChannelId && String(channel.parentId || '') !== onlyChannelId) {
      continue;
    }

    if (!onlyChannelId && (ignoredIds.has(channelId) || ignoredIds.has(String(channel.parentId || '')))) {
      continue;
    }

    const classified = classifyHistoryBackfillChannel(channel, store, liveCaptureState, threadMap);
    if (classified.priority >= 99) {
      continue;
    }
    scoped.push(classified);
  }

  scoped.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }

    const aResumeTs = a.checkpoint?.resumeBeforeId
      ? snowflakeToTimestampMs(a.checkpoint.resumeBeforeId)
      : Number.MAX_SAFE_INTEGER;
    const bResumeTs = b.checkpoint?.resumeBeforeId
      ? snowflakeToTimestampMs(b.checkpoint.resumeBeforeId)
      : Number.MAX_SAFE_INTEGER;
    if (aResumeTs !== bResumeTs) {
      return aResumeTs - bResumeTs;
    }

    const aName = String(a.channel?.name || '');
    const bName = String(b.channel?.name || '');
    return aName.localeCompare(bName);
  });

  return scoped.map((entry) => entry.channel);
}

function createRunningStats() {
  return {
    historyMessagesScanned: 0,
    liveMessagesApplied: 0,
    totalEstimatedBytes: 0,
    apiPayloadBytes: 0,
    declaredMediaBytes: 0,
    dedupDeclaredMediaBytes: 0,
    unknownMediaReferenceCount: 0,
    dedupUnknownMediaReferenceCount: 0,
    dedupDeclaredMediaRefs: new Map(),
    dedupUnknownMediaRefs: new Map(),
    attachmentCount: 0,
    attachmentBytes: 0,
    attachmentImageCount: 0,
    attachmentImageBytes: 0,
    attachmentVideoCount: 0,
    attachmentVideoBytes: 0,
    attachmentOtherCount: 0,
    attachmentOtherBytes: 0,
    emojiCount: 0,
    emojiBytes: 0,
    reactionEmojiCount: 0,
    reactionEmojiBytes: 0,
    uniqueEmojiRefCounts: new Map(),
    uniqueEmojiCount: 0,
    customEmojiAssetSizeById: new Map(),
    uniqueEmojiAssetBytes: 0,
    uniqueEmojiAssetFallbackCount: 0,
    gifCount: 0,
    gifBytes: 0,
    embedCount: 0,
    embedBytes: 0,
    stickerCount: 0,
    stickerBytes: 0,
    topEmojiCounts: new Map(),
    topLocationCounts: new Map(),
    topReactedMessages: new Map()
  };
}

const CUSTOM_EMOJI_SIZE_FALLBACK_BYTES = 256 * 1024;

function recalculateUniqueEmojiAssetTotals(stats) {
  let totalBytes = 0;
  let fallbackCount = 0;
  for (const [key] of stats.uniqueEmojiRefCounts.entries()) {
    const match = /^custom:(\d+)$/.exec(String(key || ''));
    if (!match) {
      continue;
    }
    const emojiId = String(match[1] || '').trim();
    if (!emojiId) {
      continue;
    }
    const resolvedSize = Number(stats.customEmojiAssetSizeById.get(emojiId));
    if (Number.isFinite(resolvedSize) && resolvedSize >= 0) {
      totalBytes += resolvedSize;
    } else {
      totalBytes += CUSTOM_EMOJI_SIZE_FALLBACK_BYTES;
      fallbackCount += 1;
    }
  }
  stats.uniqueEmojiAssetBytes = Math.max(0, Number(totalBytes || 0));
  stats.uniqueEmojiAssetFallbackCount = Math.max(0, Number(fallbackCount || 0));
}

function normalizeAttachmentTotals(stats = {}) {
  const imagesCount = Math.max(0, Number(stats.attachmentImageCount || 0));
  const videosCount = Math.max(0, Number(stats.attachmentVideoCount || 0));
  const gifsCount = Math.max(0, Number(stats.gifCount || 0));
  const otherCount = Math.max(0, Number(stats.attachmentOtherCount || 0));
  const imagesBytes = Math.max(0, Number(stats.attachmentImageBytes || 0));
  const videosBytes = Math.max(0, Number(stats.attachmentVideoBytes || 0));
  const gifsBytes = Math.max(0, Number(stats.gifBytes || 0));
  const otherBytes = Math.max(0, Number(stats.attachmentOtherBytes || 0));
  return {
    attachmentCount: imagesCount + videosCount + gifsCount + otherCount,
    attachmentBytes: imagesBytes + videosBytes + gifsBytes + otherBytes
  };
}

function applyUniqueEmojiRefs(stats, analysis = {}, reactions = null, direction = 1) {
  const delta = Number(direction || 0);
  if (!delta) {
    return;
  }

  const keys = new Set();
  for (const ref of (analysis?.emojiRefs || [])) {
    const id = String(ref?.id || '').trim();
    if (id) {
      keys.add(`custom:${id}`);
      continue;
    }
    const token = String(ref?.token || '').trim();
    if (token) {
      keys.add(`unicode:${token}`);
    }
  }
  for (const entry of (reactions?.entries || [])) {
    const id = String(entry?.id || '').trim();
    if (id) {
      keys.add(`custom:${id}`);
      continue;
    }
    const token = String(entry?.token || '').trim();
    if (token) {
      keys.add(`unicode:${token}`);
    }
  }

  for (const key of keys) {
    const current = Math.max(0, Number(stats.uniqueEmojiRefCounts.get(key) || 0));
    const next = Math.max(0, current + delta);
    if (next <= 0) {
      stats.uniqueEmojiRefCounts.delete(key);
    } else {
      stats.uniqueEmojiRefCounts.set(key, next);
    }
  }
  stats.uniqueEmojiCount = Math.max(0, Number(stats.uniqueEmojiRefCounts.size || 0));
  recalculateUniqueEmojiAssetTotals(stats);
}

function recalculateDedupMediaTotals(stats) {
  let declaredTotal = 0;
  for (const entry of stats.dedupDeclaredMediaRefs.values()) {
    declaredTotal += Math.max(0, Number(entry?.bytes || 0));
  }

  stats.dedupDeclaredMediaBytes = Math.max(0, declaredTotal);
  stats.dedupUnknownMediaReferenceCount = Math.max(0, Number(stats.dedupUnknownMediaRefs.size || 0));
}

function applyMediaRefsToDedup(stats, analysis = {}, direction = 1) {
  const declaredRefs = Array.isArray(analysis.mediaDeclaredRefs) ? analysis.mediaDeclaredRefs : [];
  for (const ref of declaredRefs) {
    const key = String(ref?.key || '').trim();
    if (!key) continue;
    const current = stats.dedupDeclaredMediaRefs.get(key) || {
      bytes: Math.max(0, Number(ref?.bytes || 0)),
      type: String(ref?.type || 'media'),
      refCount: 0
    };
    const nextRefCount = Math.max(0, Number(current.refCount || 0) + Number(direction || 0));
    if (nextRefCount <= 0) {
      stats.dedupDeclaredMediaRefs.delete(key);
    } else {
      stats.dedupDeclaredMediaRefs.set(key, {
        bytes: Math.max(Number(current.bytes || 0), Math.max(0, Number(ref?.bytes || 0))),
        type: String(current.type || ref?.type || 'media'),
        refCount: nextRefCount
      });
    }
  }

  const unknownRefs = Array.isArray(analysis.mediaUnknownRefs) ? analysis.mediaUnknownRefs : [];
  for (const ref of unknownRefs) {
    const key = String(ref?.key || '').trim();
    if (!key) continue;
    const current = stats.dedupUnknownMediaRefs.get(key) || {
      type: String(ref?.type || 'media'),
      refCount: 0
    };
    const nextRefCount = Math.max(0, Number(current.refCount || 0) + Number(direction || 0));
    if (nextRefCount <= 0) {
      stats.dedupUnknownMediaRefs.delete(key);
    } else {
      stats.dedupUnknownMediaRefs.set(key, {
        type: String(current.type || ref?.type || 'media'),
        refCount: nextRefCount
      });
    }
  }

  recalculateDedupMediaTotals(stats);
}

function getReactionToken(emoji) {
  const emojiId = emoji?.id || null;
  const emojiName = emoji?.name || null;
  if (emojiId) {
    const animated = Boolean(emoji?.animated);
    return animated
      ? `<a:${emojiName || 'emoji'}:${emojiId}>`
      : `<:${emojiName || 'emoji'}:${emojiId}>`;
  }
  return emojiName || 'unknown-emoji';
}

function buildReactionEmojiUrl(emoji) {
  if (!emoji?.id) {
    return null;
  }
  return buildCustomEmojiUrl(emoji.id, Boolean(emoji?.animated));
}

function extractMessageReactions(message) {
  const reactions = [...(message.reactions?.cache?.values() || [])];
  const entries = reactions.map((reaction) => {
    const emoji = reaction.emoji || {};
    return {
      token: getReactionToken(emoji),
      id: emoji.id || null,
      name: emoji.name || null,
      animated: Boolean(emoji.animated),
      url: buildReactionEmojiUrl(emoji),
      count: Number(reaction.count || 0)
    };
  });

  const totalReactions = entries.reduce((sum, entry) => sum + Number(entry.count || 0), 0);
  const uniqueReactionEmojiBytes = entries.reduce(
    (sum, entry) => sum + Buffer.byteLength(String(entry?.token || ''), 'utf8'),
    0
  );

  return {
    totalReactions,
    uniqueReactions: entries.length,
    uniqueReactionEmojiBytes,
    entries
  };
}

function extractUniqueCustomEmojiIds(analysis = {}, reactions = null) {
  const ids = new Set();
  for (const ref of (analysis?.emojiRefs || [])) {
    const id = String(ref?.id || '').trim();
    if (id) {
      ids.add(id);
    }
  }
  for (const entry of (reactions?.entries || [])) {
    const id = String(entry?.id || '').trim();
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

function buildEmojiAssetCandidateUrls(emojiId, animatedHint = null) {
  const id = String(emojiId || '').trim();
  if (!id) {
    return [];
  }
  const base = `https://cdn.discordapp.com/emojis/${id}`;
  const urls = [];
  const push = (ext) => {
    const candidate = `${base}.${ext}`;
    if (!urls.includes(candidate)) {
      urls.push(candidate);
    }
  };

  if (animatedHint === true) {
    push('gif');
    push('png');
    push('webp');
  } else if (animatedHint === false) {
    push('png');
    push('webp');
    push('gif');
  } else {
    push('gif');
    push('png');
    push('webp');
  }

  return urls;
}

async function fetchContentLengthWithFallback(url, timeoutMs = 8_000) {
  const readContentLength = (response) => {
    const raw = response?.headers?.get?.('content-length');
    const parsed = Number(raw || 0);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };

  const headController = new AbortController();
  const headTimer = setTimeout(() => headController.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: headController.signal
    });
    const contentLength = readContentLength(response);
    if (response.ok && contentLength != null) {
      return contentLength;
    }
  } catch {
  } finally {
    clearTimeout(headTimer);
  }

  const getController = new AbortController();
  const getTimer = setTimeout(() => getController.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: getController.signal
    });
    if (!response.ok) {
      return null;
    }
    const contentLength = readContentLength(response);
    if (contentLength != null) {
      return contentLength;
    }
    const data = await response.arrayBuffer();
    return Math.max(0, Number(data?.byteLength || 0));
  } catch {
    return null;
  } finally {
    clearTimeout(getTimer);
  }
}

async function resolveEmojiAssetSizeBytes(emojiId, animatedHint = null) {
  const urls = buildEmojiAssetCandidateUrls(emojiId, animatedHint);
  for (const url of urls) {
    const sizeBytes = await fetchContentLengthWithFallback(url);
    if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
      return sizeBytes;
    }
  }
  return null;
}

function updateTopReactedMessages(stats, payload = {}) {
  const messageId = String(payload.messageId || '').trim();
  if (!messageId) {
    return;
  }

  const reactionCount = Math.max(0, Number(payload.reactionCount || 0));
  if (reactionCount <= 0) {
    stats.topReactedMessages.delete(messageId);
    return;
  }

  const existing = stats.topReactedMessages.get(messageId) || {
    messageId,
    messageUrl: payload.messageUrl || null,
    channelId: payload.channelId || null,
    channelName: payload.channelName || null,
    parentId: payload.parentId || null,
    parentName: payload.parentName || null,
    isThread: Boolean(payload.isThread),
    reactionCount: 0
  };

  stats.topReactedMessages.set(messageId, {
    ...existing,
    messageUrl: payload.messageUrl || existing.messageUrl,
    channelId: payload.channelId || existing.channelId,
    channelName: payload.channelName || existing.channelName,
    parentId: payload.parentId != null ? payload.parentId : existing.parentId,
    parentName: payload.parentName != null ? payload.parentName : existing.parentName,
    isThread: payload.isThread != null ? Boolean(payload.isThread) : existing.isThread,
    reactionCount
  });
}

function getTopReactedMessages(stats, limit = 10) {
  return [...stats.topReactedMessages.values()]
    .sort((a, b) => {
      if (b.reactionCount !== a.reactionCount) {
        return b.reactionCount - a.reactionCount;
      }
      return String(a.messageId).localeCompare(String(b.messageId));
    })
    .slice(0, limit);
}

function updateTopLocationStats(stats, payload = {}) {
  const locationId = String(payload.locationId || '').trim();
  if (!locationId) {
    return;
  }

  const existing = stats.topLocationCounts.get(locationId) || {
    locationId,
    name: payload.name || `unknown-${locationId}`,
    parentId: payload.parentId || null,
    parentName: payload.parentName || null,
    isThread: Boolean(payload.isThread),
    messageCount: 0,
    emojiCount: 0,
    gifCount: 0
  };

  const nextMessageCount = Math.max(0, Number(existing.messageCount || 0) + Number(payload.messageDelta || 0));
  const nextEmojiCount = Math.max(0, Number(existing.emojiCount || 0) + Number(payload.emojiDelta || 0));
  const nextGifCount = Math.max(0, Number(existing.gifCount || 0) + Number(payload.gifDelta || 0));

  if (nextMessageCount <= 0 && nextEmojiCount <= 0 && nextGifCount <= 0) {
    stats.topLocationCounts.delete(locationId);
    return;
  }

  stats.topLocationCounts.set(locationId, {
    ...existing,
    name: payload.name || existing.name,
    parentId: payload.parentId != null ? payload.parentId : existing.parentId,
    parentName: payload.parentName != null ? payload.parentName : existing.parentName,
    isThread: payload.isThread != null ? Boolean(payload.isThread) : existing.isThread,
    messageCount: nextMessageCount,
    emojiCount: nextEmojiCount,
    gifCount: nextGifCount
  });
}

function getTopPostedLocations(stats, limit = 10) {
  return [...stats.topLocationCounts.values()]
    .sort((a, b) => {
      if (b.messageCount !== a.messageCount) {
        return b.messageCount - a.messageCount;
      }
      if (b.emojiCount !== a.emojiCount) {
        return b.emojiCount - a.emojiCount;
      }
      return (a.name || '').localeCompare(b.name || '');
    })
    .slice(0, limit);
}

function formatGroupedNumber(value) {
  return new Intl.NumberFormat('de-DE').format(Math.max(0, Number(value || 0)));
}

function formatLocalizedDecimal(value, fractionDigits = 2) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric)) {
    return new Intl.NumberFormat('de-DE', {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits
    }).format(0);
  }

  return new Intl.NumberFormat('de-DE', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits
  }).format(numeric);
}

function formatLocationDisplayName(location = {}) {
  const name = location.name || `unknown-${location.locationId}`;
  if (location.isThread) {
    const parent = location.parentName ? `#${location.parentName}/` : '';
    return `${parent}${name}`;
  }
  return `#${name}`;
}

function applyArtifactAnalysisToStats(stats, analysis, source = 'history', reactions = null) {
  if (source === 'live') {
    stats.liveMessagesApplied += 1;
  } else {
    stats.historyMessagesScanned += 1;
  }

  stats.attachmentCount += Number(analysis.attachmentCount || 0);
  stats.apiPayloadBytes += Number(analysis.apiPayloadBytes || 0);
  stats.declaredMediaBytes += Number(analysis.attachmentBytes || 0);
  stats.unknownMediaReferenceCount += Number((analysis.mediaUnknownRefs || []).length || 0);
  stats.attachmentBytes += Number(analysis.attachmentBytes || 0);
  stats.attachmentImageCount += Number(analysis.attachmentTypeCounts?.images || 0);
  stats.attachmentImageBytes += Number(analysis.attachmentTypeBytes?.images || 0);
  stats.attachmentVideoCount += Number(analysis.attachmentTypeCounts?.videos || 0);
  stats.attachmentVideoBytes += Number(analysis.attachmentTypeBytes?.videos || 0);
  stats.attachmentOtherCount +=
    Number(analysis.attachmentTypeCounts?.other || 0) +
    Number(analysis.attachmentTypeCounts?.audio || 0) +
    Number(analysis.attachmentTypeCounts?.files || 0);
  stats.attachmentOtherBytes +=
    Number(analysis.attachmentTypeBytes?.other || 0) +
    Number(analysis.attachmentTypeBytes?.audio || 0) +
    Number(analysis.attachmentTypeBytes?.files || 0);
  stats.emojiCount += Number(analysis.emojiCount || 0);
  stats.emojiBytes += Number(analysis.emojiBytes || 0);
  stats.reactionEmojiCount += Math.max(0, Number(reactions?.uniqueReactions || 0));
  stats.reactionEmojiBytes += Math.max(0, Number(reactions?.uniqueReactionEmojiBytes || 0));
  stats.gifCount += Number(analysis.gifCount || 0);
  stats.gifBytes += Number(analysis.gifBytes || 0);
  stats.embedCount += Number(analysis.embedCount || 0);
  stats.embedBytes += Number(analysis.embedBytes || 0);
  stats.stickerCount += Number(analysis.stickerCount || 0);
  stats.stickerBytes += Number(analysis.stickerBytes || 0);
  applyMediaRefsToDedup(stats, analysis, 1);

  for (const token of analysis.emojiTokens || []) {
    const current = stats.topEmojiCounts.get(token) || 0;
    stats.topEmojiCounts.set(token, current + 1);
  }
  applyUniqueEmojiRefs(stats, analysis, reactions, 1);
}

function removeArtifactAnalysisFromStats(stats, analysis, source = 'history', reactions = null) {
  if (source === 'live') {
    stats.liveMessagesApplied = Math.max(0, Number(stats.liveMessagesApplied || 0) - 1);
  } else {
    stats.historyMessagesScanned = Math.max(0, Number(stats.historyMessagesScanned || 0) - 1);
  }

  stats.attachmentCount = Math.max(0, Number(stats.attachmentCount || 0) - Number(analysis.attachmentCount || 0));
  stats.apiPayloadBytes = Math.max(0, Number(stats.apiPayloadBytes || 0) - Number(analysis.apiPayloadBytes || 0));
  stats.declaredMediaBytes = Math.max(0, Number(stats.declaredMediaBytes || 0) - Number(analysis.attachmentBytes || 0));
  stats.unknownMediaReferenceCount = Math.max(
    0,
    Number(stats.unknownMediaReferenceCount || 0) - Number((analysis.mediaUnknownRefs || []).length || 0)
  );
  stats.attachmentBytes = Math.max(0, Number(stats.attachmentBytes || 0) - Number(analysis.attachmentBytes || 0));
  stats.attachmentImageCount = Math.max(0, Number(stats.attachmentImageCount || 0) - Number(analysis.attachmentTypeCounts?.images || 0));
  stats.attachmentImageBytes = Math.max(0, Number(stats.attachmentImageBytes || 0) - Number(analysis.attachmentTypeBytes?.images || 0));
  stats.attachmentVideoCount = Math.max(0, Number(stats.attachmentVideoCount || 0) - Number(analysis.attachmentTypeCounts?.videos || 0));
  stats.attachmentVideoBytes = Math.max(0, Number(stats.attachmentVideoBytes || 0) - Number(analysis.attachmentTypeBytes?.videos || 0));
  stats.attachmentOtherCount = Math.max(
    0,
    Number(stats.attachmentOtherCount || 0) -
      Number(analysis.attachmentTypeCounts?.other || 0) -
      Number(analysis.attachmentTypeCounts?.audio || 0) -
      Number(analysis.attachmentTypeCounts?.files || 0)
  );
  stats.attachmentOtherBytes = Math.max(
    0,
    Number(stats.attachmentOtherBytes || 0) -
      Number(analysis.attachmentTypeBytes?.other || 0) -
      Number(analysis.attachmentTypeBytes?.audio || 0) -
      Number(analysis.attachmentTypeBytes?.files || 0)
  );
  stats.emojiCount = Math.max(0, Number(stats.emojiCount || 0) - Number(analysis.emojiCount || 0));
  stats.emojiBytes = Math.max(0, Number(stats.emojiBytes || 0) - Number(analysis.emojiBytes || 0));
  stats.reactionEmojiCount = Math.max(0, Number(stats.reactionEmojiCount || 0) - Math.max(0, Number(reactions?.uniqueReactions || 0)));
  stats.reactionEmojiBytes = Math.max(0, Number(stats.reactionEmojiBytes || 0) - Math.max(0, Number(reactions?.uniqueReactionEmojiBytes || 0)));
  stats.gifCount = Math.max(0, Number(stats.gifCount || 0) - Number(analysis.gifCount || 0));
  stats.gifBytes = Math.max(0, Number(stats.gifBytes || 0) - Number(analysis.gifBytes || 0));
  stats.embedCount = Math.max(0, Number(stats.embedCount || 0) - Number(analysis.embedCount || 0));
  stats.embedBytes = Math.max(0, Number(stats.embedBytes || 0) - Number(analysis.embedBytes || 0));
  stats.stickerCount = Math.max(0, Number(stats.stickerCount || 0) - Number(analysis.stickerCount || 0));
  stats.stickerBytes = Math.max(0, Number(stats.stickerBytes || 0) - Number(analysis.stickerBytes || 0));
  applyMediaRefsToDedup(stats, analysis, -1);

  for (const token of analysis.emojiTokens || []) {
    const current = Number(stats.topEmojiCounts.get(token) || 0);
    if (current <= 1) {
      stats.topEmojiCounts.delete(token);
    } else {
      stats.topEmojiCounts.set(token, current - 1);
    }
  }
  applyUniqueEmojiRefs(stats, analysis, reactions, -1);
}

function getTopEmojis(stats, limit = 20) {
  const grouped = new Map();

  for (const [token, rawCount] of stats.topEmojiCounts.entries()) {
    const count = Number(rawCount || 0);
    if (!count) {
      continue;
    }

    const parsed = parseCustomEmojiToken(token);
    if (parsed) {
      const sourceId = String(parsed.id || '').trim();
      const key = sourceId ? `custom-id:${sourceId}` : `custom:${String(parsed.name || '').trim().toLowerCase()}`;
      const existing = grouped.get(key) || {
        key,
        emoji: token,
        name: parsed.name,
        isCustom: true,
        count: 0,
        representativeCount: 0
      };

      existing.count += count;
      if (count > existing.representativeCount) {
        existing.emoji = token;
        existing.representativeCount = count;
      }

      grouped.set(key, existing);
      continue;
    }

    const unicodeKey = `unicode:${String(token)}`;
    const existingUnicode = grouped.get(unicodeKey) || {
      key: unicodeKey,
      emoji: token,
      name: String(token),
      isCustom: false,
      count: 0,
      representativeCount: 0
    };
    existingUnicode.count += count;
    grouped.set(unicodeKey, existingUnicode);
  }

  return [...grouped.values()]
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return String(a.name || '').localeCompare(String(b.name || ''));
    })
    .slice(0, limit)
    .map((entry) => ({
      emoji: entry.emoji,
      count: entry.count,
      name: entry.name,
      isCustom: entry.isCustom
    }));
}

function normalizeEmojiTokenMarkup(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }

  return raw
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/^\\(?=<)/, '');
}

function parseCustomEmojiToken(token) {
  const normalized = normalizeEmojiTokenMarkup(token);
  const match = /^<(a?):([^:>]+):(\d+)>$/.exec(normalized);
  if (!match) {
    return null;
  }

  return {
    animated: match[1] === 'a',
    name: match[2],
    id: match[3]
  };
}

function normalizeEmojiLookupName(value) {
  return String(value || '').trim().toLowerCase();
}

function buildCustomEmojiTokenFromParts(parts = {}) {
  const id = String(parts.id || '').trim();
  if (!id) {
    return String(parts.fallback || '').trim();
  }

  const normalizedName = normalizeApplicationEmojiName(parts.name || 'emoji');
  const animated = Boolean(parts.animated);
  return animated
    ? `<a:${normalizedName}:${id}>`
    : `<:${normalizedName}:${id}>`;
}

function canUseExternalEmojisInChannel(channel, botUser) {
  if (!channel?.permissionsFor || !botUser?.id) {
    return false;
  }

  const perms = channel.permissionsFor(botUser.id);
  return Boolean(perms?.has(PermissionsBitField.Flags.UseExternalEmojis));
}

function resolveTopEmojiEntries(stats, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit || 20)));
  const top = getTopEmojis(stats, limit);
  const client = options.client;
  const guildId = String(options.guildId || '');
  const canUseExternalEmojis = Boolean(options.canUseExternalEmojis);

  return top.map((entry) => {
    const token = entry.emoji;
    const parsed = parseCustomEmojiToken(token);

    if (!parsed) {
      return {
        ...entry,
        display: token,
        status: 'unicode',
        postable: true
      };
    }

    const appId = String(entry?.applicationEmojiId || '').trim();
    const appName = String(entry?.applicationEmojiName || '').trim();
    if (appId && appName) {
      const renderedToken = parsed.animated
        ? `<a:${appName}:${appId}>`
        : `<:${appName}:${appId}>`;

      return {
        ...entry,
        display: renderedToken,
        status: 'application-synced-cached',
        postable: true
      };
    }

    return {
      ...entry,
      display: token,
      status: 'custom-unresolved',
      postable: Boolean(canUseExternalEmojis)
    };
  });
}

function resolvePreferredTopEmojiDisplay(entry = {}) {
  const displayToken = String(entry?.display || '').trim();
  const emojiToken = String(entry?.emoji || '').trim();
  const parsed = parseCustomEmojiToken(emojiToken) || parseCustomEmojiToken(displayToken);
  const applicationEmojiId = String(entry?.applicationEmojiId || '').trim();
  const explicitAnimatedFlag = entry?.applicationEmojiAnimated;

  if (applicationEmojiId) {
    const animated = typeof explicitAnimatedFlag === 'boolean'
      ? explicitAnimatedFlag
      : (parsed
        ? Boolean(parsed.animated)
        : displayToken.startsWith('<a:') || emojiToken.startsWith('<a:'));
    const applicationEmojiName = String(
      entry?.applicationEmojiName ||
      (parsed ? makeApplicationEmojiName(parsed) : entry?.name || 'emoji')
    ).trim();

    return buildCustomEmojiTokenFromParts({
      id: applicationEmojiId,
      name: applicationEmojiName,
      animated,
      fallback: displayToken || emojiToken
    });
  }

  if (parseCustomEmojiToken(displayToken)) {
    return normalizeEmojiTokenMarkup(displayToken) || displayToken;
  }

  if (parseCustomEmojiToken(emojiToken)) {
    return normalizeEmojiTokenMarkup(emojiToken) || emojiToken;
  }

  return normalizeEmojiTokenMarkup(displayToken || emojiToken || entry?.name || 'unknown') || 'unknown';
}

function buildTopEmojiSignature(entries = []) {
  return entries.map((entry) => `${entry.emoji}:${entry.count}`).join('|');
}

async function fetchImageAsDataUri(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch emoji source image (${response.status})`);
  }

  const contentType = response.headers.get('content-type') || 'image/png';
  const arrayBuffer = await response.arrayBuffer();
  const maxBytes = 256 * 1024;
  if (arrayBuffer.byteLength > maxBytes) {
    throw new Error(`Emoji source image exceeds 256 KiB (${arrayBuffer.byteLength} bytes)`);
  }
  const base64 = Buffer.from(arrayBuffer).toString('base64');
  return `data:${contentType};base64,${base64}`;
}

function normalizeApplicationEmojiName(sourceName) {
  const cleaned = String(sourceName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);

  if (!cleaned) {
    return 'emoji';
  }

  if (cleaned.length < 2) {
    return `${cleaned}_`;
  }

  return cleaned;
}

function makeApplicationEmojiName(parsedCustomEmoji) {
  const base = normalizeApplicationEmojiName(parsedCustomEmoji?.name || 'emoji');
  const sourceId = String(parsedCustomEmoji?.id || '').replace(/\D/g, '');
  if (!sourceId) {
    return base;
  }

  const suffix = sourceId.slice(-6);
  const maxBaseLength = Math.max(2, 32 - suffix.length - 1);
  const trimmedBase = (base.slice(0, maxBaseLength).replace(/_+$/g, '') || 'emoji').slice(0, maxBaseLength);
  return normalizeApplicationEmojiName(`${trimmedBase}_${suffix}`);
}

function createApplicationEmojiSyncer(context = {}) {
  const {
    client,
    requestPacer,
    scanOptions,
    globalErrors,
    enabled,
    maxManagedEmojis: configuredMaxManagedEmojis,
    token,
    guildId,
    loadPersistedState,
    persistState
  } = context;

  if (!enabled) {
    return {
      async resolve(entries = []) {
        return entries;
      }
    };
  }

  const maxManagedEmojis = Math.min(100, Math.max(1, Number(configuredMaxManagedEmojis || 100)));
  const maxManagedEmojiBuffer = 25;
  const maxManagedEmojisWithBuffer = maxManagedEmojis + maxManagedEmojiBuffer;
  let initialized = false;
  let failedInit = false;
  let applicationId = null;
  let appEmojiByName = new Map();
  let appEmojiById = new Map();
  let sourceToAppEmojiId = new Map();
  let lastSignature = null;
  let lastResolved = [];
  const directApiBase = 'https://discord.com/api/v10';
  const botToken = String(token || client?.token || '').trim();
  const emojiSyncRequestTimeoutMs = Math.max(45_000, Number(scanOptions?.requestOperationTimeoutMs || 20_000));
  const emojiSyncScanOptions = {
    ...(scanOptions || {}),
    requestOperationTimeoutMs: emojiSyncRequestTimeoutMs
  };
  const emojiDeleteTimeoutMs = emojiSyncRequestTimeoutMs;
  const queuedDeleteIntervalMs = 43_000;
  const queuedDeleteIds = new Set();
  let queuedDeleteOrder = [];
  let nextQueuedDeleteAtMs = 0;
  const maxQueuedDeleteBacklog = 200;
  let queuedDeletePressureEvents = 0;
  const deferredCreatesBySource = new Map();
  const serverAvailableEmojiIds = new Set();
  const serverAvailableEmojiNames = new Map();
  let lastServerEmojiRefreshAtMs = 0;
  let serverEmojiRefreshErrorLoggedAtMs = 0;
  const serverEmojiRefreshIntervalMs = 60_000;
  let persistedStateHydrated = false;
  let persistStateInFlight = false;
  let persistStateQueued = false;
  const deferredCreateLogIntervalMs = 20_000;
  const deferredCreateCapacityLogState = {
    startedAtMs: 0,
    totalEvents: 0,
    bySource: new Map(),
    lastReason: '',
    lastFlushedAtMs: 0
  };

  const makeCapacityPendingError = (message) => {
    const error = new Error(message);
    error.code = 'APP_EMOJI_CAPACITY_PENDING';
    return error;
  };

  const parseApplicationEmojiItems = (payload) => {
    if (Array.isArray(payload)) {
      return payload;
    }
    if (Array.isArray(payload?.items)) {
      return payload.items;
    }
    if (Array.isArray(payload?.emojis)) {
      return payload.emojis;
    }
    if (Array.isArray(payload?.data)) {
      return payload.data;
    }
    return [];
  };

  const parseStoredApplicationEmojiName = (name) => {
    const raw = String(name || '').trim();
    if (!raw) {
      return null;
    }

    const match = /^(.*)_([0-9]{6})$/.exec(raw);
    if (!match) {
      return {
        baseName: raw,
        suffix: null
      };
    }

    return {
      baseName: String(match[1] || '').trim() || raw,
      suffix: String(match[2] || '').trim() || null
    };
  };

  const getPersistableState = () => ({
    queuedDeleteOrder: queuedDeleteOrder.slice(),
    deferredCreates: [...deferredCreatesBySource.values()].map((item) => ({
      sourceId: String(item?.sourceId || '').trim(),
      sourceName: String(item?.sourceName || '').trim(),
      desiredName: String(item?.desiredName || '').trim(),
      animated: Boolean(item?.animated),
      count: Number(item?.count || 0),
      token: String(item?.token || '').trim() || null
    })).filter((item) => item.sourceId && item.desiredName),
    sourceToAppEmojiPairs: [...sourceToAppEmojiId.entries()].map(([sourceId, emojiId]) => [String(sourceId), String(emojiId)])
  });

  const persistSyncStateNow = async () => {
    if (typeof persistState !== 'function') {
      return;
    }

    await persistState(getPersistableState());
  };

  const schedulePersistSyncState = () => {
    if (typeof persistState !== 'function') {
      return;
    }

    if (persistStateInFlight) {
      persistStateQueued = true;
      return;
    }

    persistStateInFlight = true;
    void (async () => {
      try {
        await persistSyncStateNow();
      } catch (error) {
        globalErrors.push(`Application emoji sync state persistence failed: ${error.message}`);
      } finally {
        persistStateInFlight = false;
        if (persistStateQueued) {
          persistStateQueued = false;
          schedulePersistSyncState();
        }
      }
    })();
  };

  const getSourceIdSuffix = (sourceId) => {
    const digits = String(sourceId || '').replace(/\D/g, '');
    if (!digits) {
      return null;
    }
    return digits.slice(-6);
  };

  const buildTokenFromAppEmoji = (emoji) => {
    if (!emoji?.id) {
      return null;
    }
    return emoji.animated
      ? `<a:${emoji.name}:${emoji.id}>`
      : `<:${emoji.name}:${emoji.id}>`;
  };

  const getServerAvailableEmojiDisplay = (sourceId, fallbackName, animated = false) => {
    const normalizedId = String(sourceId || '').trim();
    if (!normalizedId || !serverAvailableEmojiIds.has(normalizedId)) {
      return null;
    }

    const knownName = String(serverAvailableEmojiNames.get(normalizedId) || '').trim();
    const finalName = normalizeEmojiLookupName(knownName || fallbackName || 'emoji') || 'emoji';
    return animated
      ? `<a:${finalName}:${normalizedId}>`
      : `<:${finalName}:${normalizedId}>`;
  };

  const isServerEmojiAvailable = (sourceId) => {
    const normalizedId = String(sourceId || '').trim();
    if (!normalizedId) {
      return false;
    }

    return serverAvailableEmojiIds.has(normalizedId);
  };

  const refreshServerEmojiIndex = async ({ force = false } = {}) => {
    const normalizedGuildId = String(guildId || '').trim();
    if (!normalizedGuildId) {
      serverAvailableEmojiIds.clear();
      serverAvailableEmojiNames.clear();
      return;
    }

    const now = Date.now();
    if (!force && lastServerEmojiRefreshAtMs > 0 && (now - lastServerEmojiRefreshAtMs) < serverEmojiRefreshIntervalMs) {
      return;
    }

    try {
      const guild = client.guilds?.cache?.get(normalizedGuildId) || await client.guilds.fetch(normalizedGuildId);
      const emojiCollection = await guild.emojis.fetch();
      serverAvailableEmojiIds.clear();
      serverAvailableEmojiNames.clear();

      for (const emoji of emojiCollection.values()) {
        const emojiId = String(emoji?.id || '').trim();
        if (!emojiId) {
          continue;
        }

        if (emoji?.available === false) {
          continue;
        }

        serverAvailableEmojiIds.add(emojiId);
        serverAvailableEmojiNames.set(emojiId, String(emoji?.name || '').trim());
      }

      lastServerEmojiRefreshAtMs = now;
    } catch (error) {
      if ((now - serverEmojiRefreshErrorLoggedAtMs) >= 60_000) {
        globalErrors.push(`Server emoji index refresh failed: ${error.message}`);
        serverEmojiRefreshErrorLoggedAtMs = now;
      }
    }
  };

  const findExistingAppEmojiBySourceSuffix = (sourceId, animatedPreference = null) => {
    const suffix = getSourceIdSuffix(sourceId);
    if (!suffix) {
      return null;
    }

    const suffixMatches = [];
    for (const emoji of appEmojiById.values()) {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      if (!parsed?.suffix || parsed.suffix !== suffix) {
        continue;
      }
      suffixMatches.push(emoji);
    }

    if (!suffixMatches.length) {
      return null;
    }

    let candidates = suffixMatches;
    if (animatedPreference != null) {
      const filtered = candidates.filter((emoji) => Boolean(emoji?.animated) === Boolean(animatedPreference));
      if (filtered.length) {
        candidates = filtered;
      }
    }

    candidates.sort((a, b) => {
      const aId = snowflakeToBigInt(a?.id);
      const bId = snowflakeToBigInt(b?.id);
      if (aId > bId) return -1;
      if (aId < bId) return 1;
      return String(a?.name || '').localeCompare(String(b?.name || ''));
    });

    return candidates[0] || null;
  };

  const buildAppEmojiSuffixIndex = () => {
    const suffixIndex = new Map();
    for (const emoji of appEmojiById.values()) {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      const suffix = String(parsed?.suffix || '').trim();
      if (!suffix) {
        continue;
      }

      const existing = suffixIndex.get(suffix);
      if (existing) {
        existing.push(emoji);
      } else {
        suffixIndex.set(suffix, [emoji]);
      }
    }

    for (const list of suffixIndex.values()) {
      list.sort((a, b) => {
        const aId = snowflakeToBigInt(a?.id);
        const bId = snowflakeToBigInt(b?.id);
        if (aId > bId) return -1;
        if (aId < bId) return 1;
        return String(a?.name || '').localeCompare(String(b?.name || ''));
      });
    }

    return suffixIndex;
  };

  const findRecoveryCandidateFromHints = (hint = {}, suffixIndex = new Map()) => {
    const sourceId = String(hint?.sourceId || '').trim();
    const desiredName = String(hint?.desiredName || '').trim();
    const sourceName = String(hint?.sourceName || '').trim();
    const wantsAnimated = hint?.animated == null ? null : Boolean(hint.animated);

    if (desiredName && appEmojiByName.has(desiredName)) {
      return appEmojiByName.get(desiredName) || null;
    }

    const suffix = getSourceIdSuffix(sourceId);
    if (!suffix) {
      return null;
    }

    const candidates = Array.isArray(suffixIndex.get(suffix))
      ? suffixIndex.get(suffix).slice()
      : [];
    if (!candidates.length) {
      return null;
    }

    const desiredParsed = parseStoredApplicationEmojiName(desiredName);
    const sourceBase = normalizeApplicationEmojiName(sourceName || 'emoji');
    const desiredBase = normalizeApplicationEmojiName(String(desiredParsed?.baseName || sourceBase || 'emoji'));

    let pool = candidates;
    const exactName = pool.find((emoji) => String(emoji?.name || '') === desiredName);
    if (exactName) {
      return exactName;
    }

    const baseMatches = pool.filter((emoji) => {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      const base = normalizeApplicationEmojiName(String(parsed?.baseName || emoji?.name || 'emoji'));
      return base === desiredBase || base.startsWith(desiredBase) || desiredBase.startsWith(base);
    });
    if (baseMatches.length) {
      pool = baseMatches;
    }

    if (wantsAnimated != null) {
      const animationMatches = pool.filter((emoji) => Boolean(emoji?.animated) === wantsAnimated);
      if (animationMatches.length) {
        pool = animationMatches;
      }
    }

    return pool[0] || null;
  };

  const recoverMappingsFromPersistedHints = (persisted = {}) => {
    const suffixIndex = buildAppEmojiSuffixIndex();
    if (!suffixIndex.size) {
      return 0;
    }

    let recovered = 0;
    const hints = [];
    const persistedMappings = Array.isArray(persisted?.sourceToAppEmojiPairs)
      ? persisted.sourceToAppEmojiPairs
      : [];
    for (const pair of persistedMappings) {
      if (!Array.isArray(pair) || pair.length < 2) {
        continue;
      }
      hints.push({
        sourceId: String(pair[0] || '').trim(),
        hintedAppEmojiId: String(pair[1] || '').trim()
      });
    }

    const deferredHints = Array.isArray(persisted?.deferredCreates)
      ? persisted.deferredCreates
      : [];
    for (const item of deferredHints) {
      hints.push({
        sourceId: String(item?.sourceId || '').trim(),
        sourceName: String(item?.sourceName || '').trim(),
        desiredName: String(item?.desiredName || '').trim(),
        animated: Boolean(item?.animated)
      });
    }

    for (const hint of hints) {
      const sourceId = String(hint?.sourceId || '').trim();
      if (!sourceId) {
        continue;
      }

      const existingMapping = String(sourceToAppEmojiId.get(sourceId) || '').trim();
      if (existingMapping && appEmojiById.has(existingMapping)) {
        continue;
      }

      const hintedId = String(hint?.hintedAppEmojiId || '').trim();
      if (hintedId && appEmojiById.has(hintedId)) {
        sourceToAppEmojiId.set(sourceId, hintedId);
        recovered += 1;
        continue;
      }

      const candidate = findRecoveryCandidateFromHints(hint, suffixIndex);
      if (!candidate?.id) {
        continue;
      }

      sourceToAppEmojiId.set(sourceId, String(candidate.id));
      recovered += 1;
    }

    return recovered;
  };

  const indexApplicationEmojis = (items = []) => {
    appEmojiByName = new Map();
    appEmojiById = new Map();
    for (const emoji of items) {
      if (!emoji?.id) {
        continue;
      }
      appEmojiById.set(String(emoji.id), emoji);
      appEmojiByName.set(String(emoji.name || ''), emoji);
    }
  };

  const refreshApplicationEmojiIndex = async () => {
    const payload = await executeWithRateLimitRetry(
      () => client.rest.get(Routes.applicationEmojis(applicationId)),
      requestPacer,
      emojiSyncScanOptions
    );

    const items = parseApplicationEmojiItems(payload);
    indexApplicationEmojis(items);

    const refreshedSourceMappings = new Map();
    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      if (appEmojiById.has(String(emojiId))) {
        refreshedSourceMappings.set(String(sourceId), String(emojiId));
      }
    }

    for (const emoji of items) {
      const name = String(emoji?.name || '');
      const legacyMatch = /^top20_(\d+)$/.exec(name);
      if (!legacyMatch) {
        continue;
      }

      const sourceId = String(legacyMatch[1]);
      if (!refreshedSourceMappings.has(sourceId)) {
        refreshedSourceMappings.set(sourceId, String(emoji.id));
      }
    }

    sourceToAppEmojiId = refreshedSourceMappings;
    return items;
  };

  const init = async () => {
    if (initialized || failedInit) {
      return;
    }

    try {
      const app = client.application || await client.application?.fetch();
      applicationId = app?.id || null;
      if (!applicationId) {
        throw new Error('Application ID not available for emoji sync.');
      }

      await refreshApplicationEmojiIndex();
      await refreshServerEmojiIndex({ force: true });
      if (!persistedStateHydrated) {
        try {
          const persisted = typeof loadPersistedState === 'function'
            ? (loadPersistedState() || {})
            : {};

          const persistedQueuedDeletes = Array.isArray(persisted?.queuedDeleteOrder)
            ? persisted.queuedDeleteOrder
            : [];
          queuedDeleteIds.clear();
          queuedDeleteOrder = [];
          for (const emojiId of persistedQueuedDeletes) {
            const normalizedId = String(emojiId || '').trim();
            if (!normalizedId || !appEmojiById.has(normalizedId) || queuedDeleteIds.has(normalizedId)) {
              continue;
            }
            queuedDeleteIds.add(normalizedId);
            queuedDeleteOrder.push(normalizedId);
          }

          deferredCreatesBySource.clear();
          const persistedDeferredCreates = Array.isArray(persisted?.deferredCreates)
            ? persisted.deferredCreates
            : [];
          for (const item of persistedDeferredCreates) {
            const sourceId = String(item?.sourceId || '').trim();
            const desiredName = String(item?.desiredName || '').trim();
            if (!sourceId || !desiredName) {
              continue;
            }

            deferredCreatesBySource.set(sourceId, {
              sourceId,
              sourceName: String(item?.sourceName || '').trim() || 'emoji',
              desiredName,
              animated: Boolean(item?.animated),
              count: Number(item?.count || 0),
              token: String(item?.token || '').trim() || null
            });
          }

          const persistedMappings = Array.isArray(persisted?.sourceToAppEmojiPairs)
            ? persisted.sourceToAppEmojiPairs
            : [];
          for (const pair of persistedMappings) {
            if (!Array.isArray(pair) || pair.length < 2) {
              continue;
            }
            const sourceId = String(pair[0] || '').trim();
            const emojiId = String(pair[1] || '').trim();
            if (!sourceId || !emojiId || !appEmojiById.has(emojiId)) {
              continue;
            }
            sourceToAppEmojiId.set(sourceId, emojiId);
          }

          const recoveredMappings = recoverMappingsFromPersistedHints(persisted);
          if (recoveredMappings > 0) {
            console.log(`[scan][emoji-sync] recovered ${recoveredMappings} source/app mappings from stored app emoji names.`);
          }
        } catch (error) {
          globalErrors.push(`Application emoji sync state restore failed: ${error.message}`);
        }

        persistedStateHydrated = true;
        schedulePersistSyncState();
      }
      initialized = true;
    } catch (error) {
      failedInit = true;
      globalErrors.push(`Application emoji init failed: ${error.message}`);
    }
  };

  const deleteApplicationEmoji = async (emojiId) => {
    const normalizedId = String(emojiId || '').trim();
    if (!normalizedId || !appEmojiById.has(normalizedId)) {
      return;
    }

    if (botToken) {
      const route = Routes.applicationEmoji(applicationId, normalizedId);

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), emojiDeleteTimeoutMs);
        try {
          const response = await fetch(`${directApiBase}${route}`, {
            method: 'DELETE',
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json'
            },
            signal: controller.signal
          });

          if (response.status === 204 || response.status === 404) {
            break;
          }

          let payload = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }

          if (response.status === 429 && attempt < 4) {
            if (typeof requestPacer?.markRateLimit === 'function') {
              requestPacer.markRateLimit();
            }
            const retryAfterMs = parseRetryAfterMs({
              data: payload,
              headers: {
                'retry-after': response.headers.get('retry-after')
              }
            }) ?? 1500;
            await sleep(retryAfterMs);
            continue;
          }

          throw new Error(`Application emoji delete failed with HTTP ${response.status}`);
        } catch (error) {
          if (error?.name === 'AbortError' && attempt < 4) {
            await sleep(1000 * attempt);
            continue;
          }

          if (attempt >= 4) {
            throw error;
          }
        } finally {
          clearTimeout(timeout);
        }
      }
    } else {
      await executeWithRateLimitRetry(
        () => client.rest.delete(Routes.applicationEmoji(applicationId, normalizedId)),
        requestPacer,
        emojiSyncScanOptions
      );
    }

    const existing = appEmojiById.get(normalizedId);
    appEmojiById.delete(normalizedId);
    if (existing?.name) {
      appEmojiByName.delete(existing.name);
    }

    for (const [sourceId, mappedEmojiId] of sourceToAppEmojiId.entries()) {
      if (String(mappedEmojiId) === normalizedId) {
        sourceToAppEmojiId.delete(sourceId);
      }
    }

    schedulePersistSyncState();
  };

  const renameApplicationEmoji = async (emoji, desiredName) => {
    if (!emoji?.id || !desiredName || emoji.name === desiredName) {
      return emoji;
    }

    const updated = await executeWithRateLimitRetry(
      () => client.rest.patch(Routes.applicationEmoji(applicationId, emoji.id), {
        body: {
          name: desiredName
        }
      }),
      requestPacer,
      emojiSyncScanOptions
    );

    const normalizedId = String(updated.id || emoji.id);
    if (emoji?.name) {
      appEmojiByName.delete(emoji.name);
    }
    appEmojiById.set(normalizedId, updated);
    appEmojiByName.set(String(updated.name || ''), updated);
    schedulePersistSyncState();
    return updated;
  };

  const ensureApplicationEmojiForSource = async (desired) => {
    const sourceId = String(desired.sourceId || '').trim();
    const desiredName = String(desired.desiredName || '').trim();
    if (!sourceId || !desiredName) {
      throw new Error('Invalid emoji source descriptor.');
    }

    const mappedId = sourceToAppEmojiId.get(sourceId);
    if (mappedId && appEmojiById.has(String(mappedId))) {
      const mapped = appEmojiById.get(String(mappedId));
      const existingByName = appEmojiByName.get(desiredName);
      if (existingByName && String(existingByName.id) !== String(mapped.id)) {
        await deleteApplicationEmoji(mapped.id);
        sourceToAppEmojiId.set(sourceId, String(existingByName.id));
        schedulePersistSyncState();
        return existingByName;
      }

      const renamed = await renameApplicationEmoji(mapped, desiredName);
      sourceToAppEmojiId.set(sourceId, String(renamed.id));
      return renamed;
    }

    const existingByName = appEmojiByName.get(desiredName);
    if (existingByName) {
      sourceToAppEmojiId.set(sourceId, String(existingByName.id));
      schedulePersistSyncState();
      return existingByName;
    }

    const preferredOrder = desired.animated
      ? ['gif', 'webp', 'png']
      : ['webp', 'png', 'gif'];

    let imageData = null;
    let lastImageError = null;
    for (const extension of preferredOrder) {
      const sourceUrl = `https://cdn.discordapp.com/emojis/${sourceId}.${extension}?size=128&quality=lossless`;
      try {
        imageData = await fetchImageAsDataUri(sourceUrl);
        break;
      } catch (error) {
        lastImageError = error;
      }
    }

    if (!imageData) {
      throw new Error(`Failed to fetch source image for emoji ${sourceId}: ${lastImageError?.message || 'unknown error'}`);
    }

    await enforceLiveCapacityForCreate(desired);

    const created = await executeWithRateLimitRetry(
      () => client.rest.post(Routes.applicationEmojis(applicationId), {
        body: {
          name: desiredName,
          image: imageData
        }
      }),
      requestPacer,
      emojiSyncScanOptions
    );

    appEmojiById.set(String(created.id), created);
    appEmojiByName.set(String(created.name || ''), created);
    sourceToAppEmojiId.set(sourceId, String(created.id));
    schedulePersistSyncState();
    return created;
  };

  const chooseEvictionCandidate = (desiredBySource = new Map()) => {
    const candidates = [];

    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      if (desiredBySource.has(sourceId)) {
        continue;
      }

      if (queuedDeleteIds.has(String(emojiId))) {
        continue;
      }

      if (!appEmojiById.has(String(emojiId))) {
        continue;
      }

      candidates.push({
        sourceId,
        emojiId: String(emojiId),
        count: Number(desiredBySource.get(sourceId)?.count || 0)
      });
    }

    if (!candidates.length) {
      const mappedIds = new Set([...sourceToAppEmojiId.values()].map((id) => String(id)));
      for (const emoji of appEmojiById.values()) {
        const emojiId = String(emoji?.id || '').trim();
        if (!emojiId || mappedIds.has(emojiId) || queuedDeleteIds.has(emojiId)) {
          continue;
        }

        candidates.push({
          sourceId: '',
          emojiId,
          count: -1
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.count !== b.count) {
        return a.count - b.count;
      }
      return String(a.emojiId).localeCompare(String(b.emojiId));
    });

    return candidates[0] || null;
  };

  const compactDeleteQueue = () => {
    queuedDeleteOrder = queuedDeleteOrder.filter((emojiId) => {
      const normalizedId = String(emojiId || '').trim();
      if (!normalizedId) {
        return false;
      }

      if (!queuedDeleteIds.has(normalizedId)) {
        return false;
      }

      if (!appEmojiById.has(normalizedId)) {
        queuedDeleteIds.delete(normalizedId);
        return false;
      }

      return true;
    });
  };

  const enqueueDeleteEmoji = (emojiId) => {
    const normalizedId = String(emojiId || '').trim();
    if (queuedDeleteOrder.length >= maxQueuedDeleteBacklog) {
      return false;
    }
    if (!normalizedId || !appEmojiById.has(normalizedId) || queuedDeleteIds.has(normalizedId)) {
      return false;
    }

    queuedDeleteIds.add(normalizedId);
    queuedDeleteOrder.push(normalizedId);
    schedulePersistSyncState();
    return true;
  };

  const unqueueDesiredEmojis = (desiredBySource = new Map()) => {
    let removed = 0;
    for (const sourceId of desiredBySource.keys()) {
      if (isServerEmojiAvailable(sourceId)) {
        continue;
      }

      const mappedEmojiId = String(sourceToAppEmojiId.get(String(sourceId)) || '').trim();
      if (!mappedEmojiId || !queuedDeleteIds.has(mappedEmojiId)) {
        continue;
      }

      queuedDeleteIds.delete(mappedEmojiId);
      removed += 1;
    }

    if (removed > 0) {
      compactDeleteQueue();
      schedulePersistSyncState();
      console.log(`[scan][emoji-sync] reclaimed ${removed} queued deletions because emojis returned to top coverage.`);
    }

    return removed;
  };

  const syncDeferredCreatesWithDesired = (desiredBySource = new Map()) => {
    let cancelled = 0;
    for (const sourceId of [...deferredCreatesBySource.keys()]) {
      if (desiredBySource.has(sourceId)) {
        continue;
      }

      deferredCreatesBySource.delete(sourceId);
      cancelled += 1;
    }

    if (cancelled > 0) {
      schedulePersistSyncState();
      console.log(`[scan][emoji-sync] cancelled ${cancelled} deferred creates that are no longer top-relevant.`);
    }

    for (const [sourceId, desired] of desiredBySource.entries()) {
      deferredCreatesBySource.set(sourceId, desired);
    }
    schedulePersistSyncState();
  };

  const dropDeferredCreateIfSatisfied = (desired) => {
    const desiredSourceId = String(desired?.sourceId || '').trim();
    if (!desiredSourceId) {
      return;
    }

    deferredCreatesBySource.delete(desiredSourceId);
    schedulePersistSyncState();
  };

  const queueServerAvailableSourceDeletes = (desiredBySource = new Map()) => {
    let queued = 0;

    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      const normalizedSourceId = String(sourceId || '').trim();
      const normalizedEmojiId = String(emojiId || '').trim();
      if (!normalizedSourceId || !normalizedEmojiId) {
        continue;
      }

      if (!isServerEmojiAvailable(normalizedSourceId)) {
        continue;
      }

      if (enqueueDeleteEmoji(normalizedEmojiId)) {
        queued += 1;
      }

      if (desiredBySource.has(normalizedSourceId)) {
        const desired = desiredBySource.get(normalizedSourceId);
        if (desired) {
          dropDeferredCreateIfSatisfied(desired);
        }
      } else {
        deferredCreatesBySource.delete(normalizedSourceId);
      }
    }

    if (queued > 0) {
      console.log(`[scan][emoji-sync] queued ${queued} app emoji deletions because source emojis are server-available.`);
      schedulePersistSyncState();
    }

    return queued;
  };

  const queueEvictionsForCapacity = async (desiredBySource = new Map(), requiredFreeSlots = 0) => {
    const targetMax = Math.max(0, maxManagedEmojisWithBuffer - Math.max(0, Number(requiredFreeSlots || 0)));
    unqueueDesiredEmojis(desiredBySource);
    compactDeleteQueue();

    while ((appEmojiById.size - queuedDeleteIds.size) > targetMax) {
      if (queuedDeleteOrder.length >= maxQueuedDeleteBacklog) {
        queuedDeletePressureEvents += 1;
        if (queuedDeletePressureEvents <= 5 || queuedDeletePressureEvents % 25 === 0) {
          console.warn(
            `[scan][emoji-sync] delete queue pressure: queued=${queuedDeleteOrder.length}/${maxQueuedDeleteBacklog} ` +
            `live=${appEmojiById.size} target=${maxManagedEmojisWithBuffer}`
          );
        }
        break;
      }

      const victim = chooseEvictionCandidate(desiredBySource);
      if (!victim) {
        break;
      }

      const queued = enqueueDeleteEmoji(victim.emojiId);
      if (!queued) {
        break;
      }
    }
  };

  const flushDeferredCreateCapacityLog = ({ force = false } = {}) => {
    if (deferredCreateCapacityLogState.totalEvents <= 0) {
      return;
    }

    const now = Date.now();
    if (!force && deferredCreateCapacityLogState.lastFlushedAtMs > 0) {
      const elapsedSinceLastFlushMs = now - deferredCreateCapacityLogState.lastFlushedAtMs;
      if (elapsedSinceLastFlushMs < deferredCreateLogIntervalMs) {
        return;
      }
    }

    const reasonText = deferredCreateCapacityLogState.lastReason.includes('capacity')
      ? ' app-storage-full'
      : '';

    console.log(
      `[scan][emoji-sync] pending uploads waiting: ${deferredCreatesBySource.size}; ` +
      `delete queue: ${queuedDeleteOrder.length}; app emojis: ${appEmojiById.size}/${maxManagedEmojisWithBuffer}${reasonText}`
    );

    deferredCreateCapacityLogState.startedAtMs = 0;
    deferredCreateCapacityLogState.totalEvents = 0;
    deferredCreateCapacityLogState.bySource = new Map();
    deferredCreateCapacityLogState.lastReason = '';
    deferredCreateCapacityLogState.lastFlushedAtMs = now;
  };

  const noteDeferredCreateCapacityEvent = (sourceId, reason) => {
    const normalizedSourceId = String(sourceId || '').trim() || 'unknown';
    const normalizedReason = String(reason || '').trim();
    const now = Date.now();

    if (deferredCreateCapacityLogState.totalEvents <= 0) {
      deferredCreateCapacityLogState.startedAtMs = now;
    }

    if (!deferredCreateCapacityLogState.bySource.has(normalizedSourceId)) {
      deferredCreateCapacityLogState.bySource.set(normalizedSourceId, 1);
      deferredCreateCapacityLogState.totalEvents += 1;
    }

    if (normalizedReason) {
      deferredCreateCapacityLogState.lastReason = normalizedReason;
    }

    flushDeferredCreateCapacityLog({ force: false });
  };

  const processQueuedDeletions = async ({ maxDeletes = 1, force = false } = {}) => {
    let processed = 0;
    compactDeleteQueue();

    while (processed < Math.max(1, Number(maxDeletes || 1)) && queuedDeleteOrder.length > 0) {
      const now = Date.now();
      if (!force && now < nextQueuedDeleteAtMs) {
        break;
      }

      const emojiId = String(queuedDeleteOrder.shift() || '').trim();
      if (!emojiId) {
        continue;
      }

      queuedDeleteIds.delete(emojiId);
      if (!appEmojiById.has(emojiId)) {
        continue;
      }

      try {
        await deleteApplicationEmoji(emojiId);
        processed += 1;
        nextQueuedDeleteAtMs = Date.now() + queuedDeleteIntervalMs;
        schedulePersistSyncState();
        console.log(`[scan][emoji-sync] drained delete queue: deleted=${emojiId} queue=${queuedDeleteOrder.length}`);
      } catch (error) {
        globalErrors.push(`Application emoji queued delete failed for ${emojiId}: ${error.message}`);
        enqueueDeleteEmoji(emojiId);
        nextQueuedDeleteAtMs = Date.now() + queuedDeleteIntervalMs;
        break;
      }

      compactDeleteQueue();
    }

    return processed;
  };

  const ensureCapacityForDesired = async (desiredBySource = new Map()) => {
    while (appEmojiById.size >= maxManagedEmojisWithBuffer) {
      const victim = chooseEvictionCandidate(desiredBySource);
      if (!victim) {
        throw new Error('Managed app emoji pool full and no evictable emoji outside current top pool.');
      }
      await deleteApplicationEmoji(victim.emojiId);
    }
  };

  const enforceLiveCapacityForCreate = async (desired) => {
    const desiredBySource = new Map();
    const desiredSourceId = String(desired?.sourceId || '').trim();
    if (desiredSourceId) {
      desiredBySource.set(desiredSourceId, desired);
    }

    await refreshApplicationEmojiIndex();
    await queueEvictionsForCapacity(desiredBySource, 1);
    await processQueuedDeletions({ maxDeletes: 1, force: false });
    await refreshApplicationEmojiIndex();

    if (appEmojiById.size >= maxManagedEmojisWithBuffer) {
      throw makeCapacityPendingError(
        `Managed app emoji pool is at capacity (${appEmojiById.size}/${maxManagedEmojisWithBuffer}); waiting for queued deletions (${queuedDeleteOrder.length}).`
      );
    }
  };

  const buildDesiredPool = (entries = []) => {
    const bySourceId = new Map();

    for (const entry of entries) {
      const parsed = parseCustomEmojiToken(entry?.emoji);
      if (!parsed?.id) {
        continue;
      }

      const sourceId = String(parsed.id);
      const current = bySourceId.get(sourceId);
      const next = {
        sourceId,
        sourceName: parsed.name,
        desiredName: makeApplicationEmojiName(parsed),
        animated: Boolean(parsed.animated),
        count: Number(entry?.count || 0),
        token: entry?.emoji || null
      };

      if (!current || next.count > current.count) {
        bySourceId.set(sourceId, next);
      }
    }

    return [...bySourceId.values()]
      .sort((a, b) => {
        if (b.count !== a.count) {
          return b.count - a.count;
        }
        return a.sourceId.localeCompare(b.sourceId);
      })
      .slice(0, maxManagedEmojis);
  };

  const reconcileDesiredPool = async (topPoolEntries = []) => {
    await refreshServerEmojiIndex({ force: false });
    const desiredPool = buildDesiredPool(topPoolEntries);
    const desiredBySource = new Map(desiredPool.map((item) => [item.sourceId, item]));
    syncDeferredCreatesWithDesired(desiredBySource);
    queueServerAvailableSourceDeletes(desiredBySource);

    const deferredFirst = [];
    const freshSecond = [];
    for (const desired of desiredPool) {
      const sourceId = String(desired?.sourceId || '').trim();
      if (sourceId && deferredCreatesBySource.has(sourceId)) {
        deferredFirst.push(desired);
      } else {
        freshSecond.push(desired);
      }
    }
    const processingOrder = [...deferredFirst, ...freshSecond];

    await queueEvictionsForCapacity(desiredBySource, 0);
    await processQueuedDeletions({ maxDeletes: 1, force: false });

    for (const desired of processingOrder) {
      try {
        const desiredSourceId = String(desired?.sourceId || '').trim();
        if (isServerEmojiAvailable(desiredSourceId)) {
          const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
          if (mappedId) {
            enqueueDeleteEmoji(mappedId);
          }
          dropDeferredCreateIfSatisfied(desired);
          continue;
        }

        const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
        const alreadyMapped = Boolean(mappedId && appEmojiById.has(mappedId));
        const alreadyNamed = Boolean(appEmojiByName.has(String(desired?.desiredName || '')));
        if (alreadyMapped || alreadyNamed) {
          dropDeferredCreateIfSatisfied(desired);
        }

        await ensureApplicationEmojiForSource(desired);
        dropDeferredCreateIfSatisfied(desired);
      } catch (error) {
        if (String(error?.code || '') === 'APP_EMOJI_CAPACITY_PENDING') {
          deferredCreatesBySource.set(String(desired?.sourceId || ''), desired);
          schedulePersistSyncState();
          noteDeferredCreateCapacityEvent(desired?.sourceId, error?.message);
          continue;
        }
        deferredCreatesBySource.delete(String(desired?.sourceId || ''));
        schedulePersistSyncState();
        globalErrors.push(`Application emoji sync failed for ${desired.token || desired.sourceId}: ${error.message}`);
      }
    }

    await queueEvictionsForCapacity(desiredBySource, 0);
    await processQueuedDeletions({ maxDeletes: 1, force: false });

    return desiredBySource;
  };

  const deleteAllApplicationEmojis = async () => {
    const existing = [...appEmojiById.values()];
    for (const emoji of existing) {
      try {
        await deleteApplicationEmoji(emoji.id);
      } catch (error) {
        globalErrors.push(`Application emoji purge failed for ${emoji?.name || emoji?.id}: ${error.message}`);
      }
    }

    appEmojiByName = new Map();
    appEmojiById = new Map();
    sourceToAppEmojiId = new Map();
    queuedDeleteIds.clear();
    queuedDeleteOrder = [];
    nextQueuedDeleteAtMs = 0;
    deferredCreatesBySource.clear();
    schedulePersistSyncState();
  };

  return {
    async resolve(entries = [], options = {}) {
      await init();
      if (!initialized || failedInit) {
        return entries;
      }

      try {
        await refreshApplicationEmojiIndex();
        await refreshServerEmojiIndex({ force: false });
        queueServerAvailableSourceDeletes();
        compactDeleteQueue();
        console.log(
          `[scan][emoji-sync] live app emoji count: ${appEmojiById.size}/${maxManagedEmojis} ` +
          `(buffer-max=${maxManagedEmojisWithBuffer}) queued-deletes=${queuedDeleteOrder.length}/${maxQueuedDeleteBacklog} ` +
          `queue-pressure-events=${queuedDeletePressureEvents} deferred-creates=${deferredCreatesBySource.size}`
        );
      } catch (error) {
        globalErrors.push(`Application emoji pre-sync refresh failed: ${error.message}`);
        return entries;
      }

      const topPoolEntries = Array.isArray(options.topPoolEntries) ? options.topPoolEntries : entries;
      const forceReconcile = Boolean(options.forceReconcile);
      const signature = `${buildTopEmojiSignature(entries)}||pool:${buildTopEmojiSignature(topPoolEntries)}`;
      if (!forceReconcile && signature === lastSignature && lastResolved.length) {
        return lastResolved;
      }

      const desiredBySource = await reconcileDesiredPool(topPoolEntries);

      const resolved = [];

      for (const entry of entries) {
        const parsed = parseCustomEmojiToken(entry.emoji);
        if (!parsed) {
          resolved.push(entry);
          continue;
        }

        if (isServerEmojiAvailable(parsed.id)) {
          const nativeToken = getServerAvailableEmojiDisplay(parsed.id, parsed.name, parsed.animated) || entry.emoji;
          resolved.push({
            ...entry,
            display: nativeToken,
            status: 'server-emoji-available',
            postable: true,
            applicationEmojiId: null,
            applicationEmojiName: null,
            applicationEmojiAnimated: null
          });
          continue;
        }

        try {
          const sourceId = String(parsed.id || '');
          const desired = desiredBySource.get(sourceId) || {
            sourceId,
            sourceName: parsed.name,
            desiredName: makeApplicationEmojiName(parsed),
            animated: Boolean(parsed.animated),
            count: Number(entry?.count || 0),
            token: entry.emoji
          };

          const appEmoji = await ensureApplicationEmojiForSource(desired);
          const token = appEmoji.animated
            ? `<a:${appEmoji.name}:${appEmoji.id}>`
            : `<:${appEmoji.name}:${appEmoji.id}>`;

          resolved.push({
            ...entry,
            display: token,
            status: 'application-synced',
            postable: true,
            applicationEmojiId: appEmoji.id,
            applicationEmojiName: appEmoji.name,
            applicationEmojiAnimated: Boolean(appEmoji.animated)
          });
        } catch (error) {
          const fallbackAppEmoji = findExistingAppEmojiBySourceSuffix(parsed?.id, parsed?.animated);
          const fallbackToken = buildTokenFromAppEmoji(fallbackAppEmoji);
          if (fallbackToken) {
            const fallbackSourceId = String(parsed?.id || '').trim();
            if (fallbackSourceId) {
              sourceToAppEmojiId.set(fallbackSourceId, String(fallbackAppEmoji.id));
              schedulePersistSyncState();
            }
            resolved.push({
              ...entry,
              display: fallbackToken,
              status: 'application-synced-fallback-suffix',
              postable: true,
              applicationEmojiId: fallbackAppEmoji.id,
              applicationEmojiName: fallbackAppEmoji.name,
              applicationEmojiAnimated: Boolean(fallbackAppEmoji.animated)
            });
            continue;
          }

          globalErrors.push(`Application emoji sync failed for ${entry.emoji}: ${error.message}`);
          resolved.push(entry);
        }
      }

      lastSignature = signature;
      lastResolved = resolved;
      flushDeferredCreateCapacityLog({ force: false });
      schedulePersistSyncState();
      return resolved;
    },
    async rebuildFromEntries(entries = []) {
      await init();
      if (!initialized || failedInit) {
        return { applied: false, reason: 'init-failed', rebuiltCount: 0 };
      }

      await deleteAllApplicationEmojis();
      await reconcileDesiredPool(entries);
      lastSignature = null;
      lastResolved = [];

      return {
        applied: true,
        rebuiltCount: appEmojiById.size,
        seedCount: Array.isArray(entries) ? entries.length : 0
      };
    },
    async clearStorage() {
      await init();
      if (!initialized || failedInit) {
        return { applied: false, reason: 'init-failed', clearedCount: 0 };
      }

      const before = appEmojiById.size;
      await deleteAllApplicationEmojis();
      lastSignature = null;
      lastResolved = [];

      return {
        applied: true,
        clearedCount: before
      };
    },
    async drainPending(options = {}) {
      await init();
      if (!initialized || failedInit) {
        return {
          applied: false,
          reason: 'init-failed',
          passes: 0,
          created: 0,
          deleted: 0,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      }

      const desiredPoolEntries = Array.isArray(options?.desiredPoolEntries)
        ? options.desiredPoolEntries
        : [];
      const maxPasses = Math.max(1, Number(options?.maxPasses || 250));
      const maxDurationMs = Math.max(5_000, Number(options?.maxDurationMs || 5 * 60_000));
      const forceDelete = Boolean(options?.forceDelete);
      const startedAtMs = Date.now();

      let created = 0;
      let deleted = 0;
      let passes = 0;

      const desiredBySource = new Map(buildDesiredPool(desiredPoolEntries).map((item) => [item.sourceId, item]));
      if (desiredBySource.size > 0) {
        syncDeferredCreatesWithDesired(desiredBySource);
      }

      while (passes < maxPasses && (Date.now() - startedAtMs) < maxDurationMs) {
        passes += 1;
        await refreshApplicationEmojiIndex();
        await refreshServerEmojiIndex({ force: false });
        queueServerAvailableSourceDeletes(desiredBySource);

        await queueEvictionsForCapacity(desiredBySource, 0);
        deleted += await processQueuedDeletions({ maxDeletes: 1, force: forceDelete });

        let passCreated = 0;
        for (const desired of [...deferredCreatesBySource.values()]) {
          const desiredSourceId = String(desired?.sourceId || '').trim();
          if (desiredSourceId && isServerEmojiAvailable(desiredSourceId)) {
            const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
            if (mappedId) {
              enqueueDeleteEmoji(mappedId);
            }
            dropDeferredCreateIfSatisfied(desired);
            continue;
          }

          try {
            await ensureApplicationEmojiForSource(desired);
            dropDeferredCreateIfSatisfied(desired);
            passCreated += 1;
          } catch (error) {
            if (String(error?.code || '') === 'APP_EMOJI_CAPACITY_PENDING') {
              noteDeferredCreateCapacityEvent(desired?.sourceId, error?.message);
              continue;
            }

            deferredCreatesBySource.delete(String(desired?.sourceId || ''));
            schedulePersistSyncState();
            globalErrors.push(`Application emoji deferred create failed for ${desired?.token || desired?.sourceId}: ${error.message}`);
          }
        }
        created += passCreated;

        await queueEvictionsForCapacity(desiredBySource, 0);
        deleted += await processQueuedDeletions({ maxDeletes: 1, force: forceDelete });
        flushDeferredCreateCapacityLog({ force: false });
        schedulePersistSyncState();

        const pendingCreates = deferredCreatesBySource.size;
        const pendingDeletes = queuedDeleteOrder.length;
        if (pendingCreates <= 0 && pendingDeletes <= 0) {
          break;
        }

        if (passCreated <= 0 && pendingDeletes <= 0) {
          break;
        }
      }

      await persistSyncStateNow();
      return {
        applied: true,
        reason: 'completed',
        passes,
        created,
        deleted,
        remainingDeferredCreates: deferredCreatesBySource.size,
        remainingQueuedDeletes: queuedDeleteOrder.length
      };
    },
    async persistQueueState() {
      try {
        await persistSyncStateNow();
        return {
          applied: true,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      } catch (error) {
        globalErrors.push(`Application emoji sync state persistence failed: ${error.message}`);
        return {
          applied: false,
          reason: error.message,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      }
    }
  };
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${formatLocalizedDecimal(value / 1024, 2)} KB`;
  if (value < 1024 * 1024 * 1024) return `${formatLocalizedDecimal(value / (1024 * 1024), 2)} MB`;
  if (value < 1024 * 1024 * 1024 * 1024) return `${formatLocalizedDecimal(value / (1024 * 1024 * 1024), 2)} GB`;
  return `${formatLocalizedDecimal(value / (1024 * 1024 * 1024 * 1024), 2)} TB`;
}

async function calculateDirectorySizeBytes(targetPath) {
  if (!targetPath) {
    return 0;
  }

  let entries;
  try {
    entries = await fs.readdir(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name);

    if (entry.isDirectory()) {
      total += await calculateDirectorySizeBytes(childPath);
      continue;
    }

    if (entry.isFile()) {
      try {
        const stat = await fs.stat(childPath);
        total += Number(stat.size || 0);
      } catch {
      }
    }
  }

  return total;
}

async function writeJsonAtomic(filePath, payload) {
  const normalized = String(filePath || '').trim();
  if (!normalized) {
    return;
  }

  await fs.mkdir(path.dirname(normalized), { recursive: true });
  const tempPath = `${normalized}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.rename(tempPath, normalized);
}

function getMissingScanPermissions(channel, botMember) {
  if (!channel || !botMember?.id || !channel.permissionsFor) {
    return ['unknown'];
  }

  const perms = channel.permissionsFor(botMember.id);
  if (!perms) {
    return ['unknown'];
  }

  const checks = [
    { name: 'ViewChannel', flag: PermissionsBitField.Flags.ViewChannel },
    { name: 'ReadMessageHistory', flag: PermissionsBitField.Flags.ReadMessageHistory }
  ];

  const missing = [];
  for (const check of checks) {
    if (!perms.has(check.flag)) {
      missing.push(check.name);
    }
  }

  return missing;
}

async function readTopEmojiSeedFromOutput(outputPath, limit = 100) {
  if (!outputPath) {
    return [];
  }

  const topEmojiPath = path.join(path.dirname(String(outputPath || '')), 'top', 'emoji.json');
  try {
    const topRaw = await fs.readFile(topEmojiPath, 'utf8');
    const topParsed = JSON.parse(topRaw);
    const topEntries = Array.isArray(topParsed?.topEmojis)
      ? topParsed.topEmojis
      : [];
    const normalizedTopEntries = topEntries
      .map((entry) => ({
        emoji: String(entry?.emoji || '').trim(),
        count: Number(entry?.count || 0)
      }))
      .filter((entry) => entry.emoji && Number.isFinite(entry.count) && entry.count > 0)
      .slice(0, Math.max(1, Number(limit || 100)));
    if (normalizedTopEntries.length > 0) {
      return normalizedTopEntries;
    }
  } catch {
  }

  try {
    const raw = await fs.readFile(outputPath, 'utf8');
    const parsed = JSON.parse(raw);
    const top = parsed?.metadata?.artifactStats?.topEmojis;
    if (!Array.isArray(top)) {
      return [];
    }

    return top
      .map((entry) => ({
        emoji: String(entry?.emoji || '').trim(),
        count: Number(entry?.count || 0)
      }))
      .filter((entry) => entry.emoji && Number.isFinite(entry.count) && entry.count > 0)
      .slice(0, Math.max(1, Number(limit || 100)));
  } catch {
    return [];
  }
}

function buildTopTempSnapshotPayload(runningStats, guildId, options = {}) {
  const toSnapshotEmojiRecord = (entry = {}) => {
    const sourceToken = String(entry?.emoji || '').trim();
    const parsedSource = parseCustomEmojiToken(sourceToken);
    const isCustom = Boolean(parsedSource);
    const originalName = isCustom
      ? String(parsedSource?.name || entry?.name || '').trim() || null
      : null;
    const originalId = isCustom
      ? String(parsedSource?.id || '').trim() || null
      : null;
    const isAnimated = isCustom ? Boolean(parsedSource?.animated) : false;
    const appName = String(entry?.applicationEmojiName || '').trim() || null;
    const appId = String(entry?.applicationEmojiId || '').trim() || null;
    const fromGuild = Boolean(
      isCustom &&
      String(entry?.status || '') === 'server-emoji-available'
    );

    let display = sourceToken;
    if (isCustom) {
      const hasAppMapping = Boolean(appId && appName);
      const preferGuildNative = Boolean(fromGuild && !hasAppMapping);
      const renderId = preferGuildNative ? originalId : (appId || originalId);
      const renderName = preferGuildNative ? originalName : (appName || originalName);
      display = buildCustomEmojiTokenFromParts({
        id: renderId,
        name: renderName,
        animated: Boolean(entry?.applicationEmojiAnimated ?? isAnimated),
        fallback: sourceToken
      }) || sourceToken;
    }

    return {
      emoji: sourceToken || display,
      display,
      count: Math.max(0, Number(entry?.count || 0)),
      isCustom,
      originalName,
      originalId,
      appName,
      appId,
      fromGuild
    };
  };

  const rawTopEmojis = getTopEmojis(runningStats, 100);
  const resolvedTopEmojis = Array.isArray(options.resolvedTopEmojis)
    ? options.resolvedTopEmojis
    : [];
  const unifiedByKey = new Map();
  for (const entry of rawTopEmojis) {
    const parsed = parseCustomEmojiToken(entry?.emoji);
    const key = parsed
      ? `custom:${String(parsed.id || '').trim()}`
      : `unicode:${String(entry?.emoji || '').trim()}`;
    unifiedByKey.set(key, toSnapshotEmojiRecord(entry));
  }
  for (const entry of resolvedTopEmojis) {
    const parsed = parseCustomEmojiToken(entry?.emoji);
    const key = parsed
      ? `custom:${String(parsed.id || '').trim()}`
      : `unicode:${String(entry?.emoji || '').trim()}`;
    const existing = unifiedByKey.get(key);
    const next = toSnapshotEmojiRecord(entry);
    if (!existing) {
      unifiedByKey.set(key, next);
      continue;
    }
    unifiedByKey.set(key, {
      ...existing,
      ...next,
      count: Math.max(Number(existing?.count || 0), Number(next?.count || 0)),
      fromGuild: Boolean(next?.fromGuild)
    });
  }
  const unifiedTopEmojis = [...unifiedByKey.values()]
    .sort((a, b) => Number(b?.count || 0) - Number(a?.count || 0))
    .slice(0, 100);

  const payload = {
    updatedAt: new Date().toISOString(),
    guildId: String(guildId || '').trim() || null,
    emojis: unifiedTopEmojis,
    topEmojis: unifiedTopEmojis,
    topLocations: getTopPostedLocations(runningStats, 100),
    topReactedMessages: getTopReactedMessages(runningStats, 100)
  };

  return payload;
}

function toNonNegativeNumber(value, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return Math.max(0, Number(fallback || 0));
  }
  return Math.max(0, parsed);
}

async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function hydrateTopMapsFromArrays(runningStats, topEmojis = [], topLocations = [], topReactedMessages = []) {
  if (Array.isArray(topEmojis)) {
    for (const entry of topEmojis) {
      const token = String(entry?.emoji || '').trim();
      const count = Math.max(0, Number(entry?.count || 0));
      if (!token || !Number.isFinite(count) || count <= 0) {
        continue;
      }
      runningStats.topEmojiCounts.set(token, count);
    }
  }

  if (Array.isArray(topLocations)) {
    for (const entry of topLocations) {
      const locationId = String(entry?.locationId || '').trim();
      if (!locationId) {
        continue;
      }
      runningStats.topLocationCounts.set(locationId, {
        locationId,
        name: String(entry?.name || `unknown-${locationId}`),
        parentId: String(entry?.parentId || '').trim() || null,
        parentName: String(entry?.parentName || '').trim() || null,
        isThread: Boolean(entry?.isThread),
        messageCount: Math.max(0, Number(entry?.messageCount || 0)),
        emojiCount: Math.max(0, Number(entry?.emojiCount || 0)),
        gifCount: Math.max(0, Number(entry?.gifCount || 0))
      });
    }
  }

  if (Array.isArray(topReactedMessages)) {
    for (const entry of topReactedMessages) {
      const messageId = String(entry?.messageId || '').trim();
      const reactionCount = Math.max(0, Number(entry?.reactionCount || 0));
      if (!messageId || !Number.isFinite(reactionCount) || reactionCount <= 0) {
        continue;
      }
      runningStats.topReactedMessages.set(messageId, {
        messageId,
        messageUrl: String(entry?.messageUrl || '').trim() || null,
        channelId: String(entry?.channelId || '').trim() || null,
        channelName: String(entry?.channelName || '').trim() || null,
        parentId: String(entry?.parentId || '').trim() || null,
        parentName: String(entry?.parentName || '').trim() || null,
        isThread: Boolean(entry?.isThread),
        reactionCount
      });
    }
  }
}

async function rebuildArtifactStatsFromStoredMessages(messagesRootPath, emojiAssetSizeById = new Map()) {
  const files = await listMessageShardFiles(messagesRootPath);
  if (!Array.isArray(files) || files.length === 0) {
    return null;
  }

  const deletedIds = new Set();
  for (const filePath of files) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        if (String(parsed?.recordType || '') === 'message-delete' && parsed?.id) {
          deletedIds.add(String(parsed.id));
        }
      }
    } catch {
    }
  }

  const seenIds = new Set();
  const uniqueEmojiRefs = new Set();
  const totals = {
    totalMessages: 0,
    apiPayloadBytes: 0,
    attachmentCount: 0,
    attachmentBytes: 0,
    attachmentImageCount: 0,
    attachmentImageBytes: 0,
    attachmentVideoCount: 0,
    attachmentVideoBytes: 0,
    attachmentOtherCount: 0,
    attachmentOtherBytes: 0,
    gifCount: 0,
    gifBytes: 0,
    stickerCount: 0,
    stickerBytes: 0,
    emojiCount: 0,
    reactionEmojiCount: 0,
    uniqueEmojiCount: 0,
    uniqueEmojiAssetBytes: 0
  };

  for (const filePath of files) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        if (parsed?.recordType) {
          continue;
        }
        const messageId = String(parsed?.id || '').trim();
        if (!messageId || seenIds.has(messageId) || deletedIds.has(messageId)) {
          continue;
        }
        seenIds.add(messageId);
        totals.totalMessages += 1;

        const analysis = parsed?.artifactAnalysis || {};
        const reactions = parsed?.reactions || {};
        totals.apiPayloadBytes += Math.max(0, Number(analysis.apiPayloadBytes || 0));
        totals.attachmentCount += Math.max(0, Number(analysis.attachmentCount || 0));
        totals.attachmentBytes += Math.max(0, Number(analysis.attachmentBytes || 0));
        totals.attachmentImageCount += Math.max(0, Number(analysis?.attachmentTypeCounts?.images || 0));
        totals.attachmentImageBytes += Math.max(0, Number(analysis?.attachmentTypeBytes?.images || 0));
        totals.attachmentVideoCount += Math.max(0, Number(analysis?.attachmentTypeCounts?.videos || 0));
        totals.attachmentVideoBytes += Math.max(0, Number(analysis?.attachmentTypeBytes?.videos || 0));
        totals.attachmentOtherCount +=
          Math.max(0, Number(analysis?.attachmentTypeCounts?.other || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeCounts?.audio || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeCounts?.files || 0));
        totals.attachmentOtherBytes +=
          Math.max(0, Number(analysis?.attachmentTypeBytes?.other || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeBytes?.audio || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeBytes?.files || 0));
        totals.gifCount += Math.max(0, Number(analysis.gifCount || 0));
        totals.gifBytes += Math.max(0, Number(analysis.gifBytes || 0));
        totals.stickerCount += Math.max(0, Number(analysis.stickerCount || 0));
        totals.stickerBytes += Math.max(0, Number(analysis.stickerBytes || 0));
        totals.emojiCount += Math.max(0, Number(analysis.emojiCount || 0));
        totals.reactionEmojiCount += Math.max(0, Number(reactions?.uniqueReactions || 0));

        for (const ref of (analysis?.emojiRefs || [])) {
          const id = String(ref?.id || '').trim();
          if (id) {
            uniqueEmojiRefs.add(`custom:${id}`);
          } else {
            const token = String(ref?.token || '').trim();
            if (token) {
              uniqueEmojiRefs.add(`unicode:${token}`);
            }
          }
        }
        for (const reaction of (reactions?.entries || [])) {
          const id = String(reaction?.id || '').trim();
          if (id) {
            uniqueEmojiRefs.add(`custom:${id}`);
          } else {
            const token = String(reaction?.emoji || '').trim();
            if (token) {
              uniqueEmojiRefs.add(`unicode:${token}`);
            }
          }
        }
      }
    } catch {
    }
  }

  totals.uniqueEmojiCount = uniqueEmojiRefs.size;
  let uniqueEmojiAssetBytes = 0;
  for (const ref of uniqueEmojiRefs) {
    if (!String(ref).startsWith('custom:')) {
      continue;
    }
    const emojiId = String(ref).slice('custom:'.length);
    const known = Number(emojiAssetSizeById.get(emojiId));
    if (Number.isFinite(known) && known > 0) {
      uniqueEmojiAssetBytes += known;
    } else {
      uniqueEmojiAssetBytes += CUSTOM_EMOJI_SIZE_FALLBACK_BYTES;
    }
  }
  totals.uniqueEmojiAssetBytes = Math.max(0, Number(uniqueEmojiAssetBytes || 0));
  return totals;
}

async function hydrateRunningStatsFromPersistedData(runningStats, options = {}) {
  const outputPath = String(options.outputPath || '').trim();
  const messagesRootPath = String(options.messagesRootPath || '').trim();
  if (!outputPath) {
    return false;
  }

  const output = await readJsonIfExists(outputPath);
  const artifactStats = output?.metadata?.artifactStats;
  if (!artifactStats || typeof artifactStats !== 'object') {
    return false;
  }

  runningStats.historyMessagesScanned = toNonNegativeNumber(artifactStats.historyMessagesScanned);
  runningStats.liveMessagesApplied = toNonNegativeNumber(artifactStats.liveMessagesApplied);
  runningStats.totalEstimatedBytes = toNonNegativeNumber(artifactStats.totalEstimatedBytes || output?.summary?.totalEstimatedBytes || 0);
  runningStats.apiPayloadBytes = toNonNegativeNumber(artifactStats.apiPayloadBytes);
  runningStats.declaredMediaBytes = toNonNegativeNumber(artifactStats.declaredMediaBytes);
  runningStats.dedupDeclaredMediaBytes = toNonNegativeNumber(artifactStats.dedupDeclaredMediaBytes);
  runningStats.unknownMediaReferenceCount = toNonNegativeNumber(artifactStats.unknownMediaReferenceCount);
  runningStats.dedupUnknownMediaReferenceCount = toNonNegativeNumber(artifactStats.dedupUnknownMediaReferenceCount);
  runningStats.attachmentCount = toNonNegativeNumber(artifactStats.attachmentCount);
  runningStats.attachmentBytes = toNonNegativeNumber(artifactStats.attachmentBytes);
  runningStats.attachmentImageCount = toNonNegativeNumber(artifactStats.attachmentImageCount);
  runningStats.attachmentImageBytes = toNonNegativeNumber(artifactStats.attachmentImageBytes);
  runningStats.attachmentVideoCount = toNonNegativeNumber(artifactStats.attachmentVideoCount);
  runningStats.attachmentVideoBytes = toNonNegativeNumber(artifactStats.attachmentVideoBytes);
  runningStats.attachmentOtherCount = toNonNegativeNumber(artifactStats.attachmentOtherCount);
  runningStats.attachmentOtherBytes = toNonNegativeNumber(artifactStats.attachmentOtherBytes);
  runningStats.emojiCount = toNonNegativeNumber(artifactStats.emojiCount);
  runningStats.emojiBytes = toNonNegativeNumber(artifactStats.emojiBytes);
  runningStats.reactionEmojiCount = toNonNegativeNumber(artifactStats.reactionEmojiCount);
  runningStats.reactionEmojiBytes = toNonNegativeNumber(artifactStats.reactionEmojiBytes);
  runningStats.uniqueEmojiCount = toNonNegativeNumber(artifactStats.uniqueEmojiCount);
  runningStats.uniqueEmojiAssetBytes = toNonNegativeNumber(artifactStats.uniqueEmojiAssetBytes);
  runningStats.uniqueEmojiAssetFallbackCount = toNonNegativeNumber(artifactStats.uniqueEmojiAssetFallbackCount);
  runningStats.gifCount = toNonNegativeNumber(artifactStats.gifCount);
  runningStats.gifBytes = toNonNegativeNumber(artifactStats.gifBytes);
  runningStats.embedCount = toNonNegativeNumber(artifactStats.embedCount);
  runningStats.embedBytes = toNonNegativeNumber(artifactStats.embedBytes);
  runningStats.stickerCount = toNonNegativeNumber(artifactStats.stickerCount);
  runningStats.stickerBytes = toNonNegativeNumber(artifactStats.stickerBytes);

  const summaryTotalMessages = toNonNegativeNumber(output?.summary?.totalMessages || 0);
  if ((runningStats.historyMessagesScanned + runningStats.liveMessagesApplied) <= 0 && summaryTotalMessages > 0) {
    runningStats.historyMessagesScanned = summaryTotalMessages;
    runningStats.liveMessagesApplied = 0;
  }

  const topRoot = path.join(path.dirname(outputPath), 'top');
  const [topEmoji, topChannel, topReact] = await Promise.all([
    readJsonIfExists(path.join(topRoot, 'emoji.json')),
    readJsonIfExists(path.join(topRoot, 'channel.json')),
    readJsonIfExists(path.join(topRoot, 'react.json'))
  ]);

  const topEmojis = Array.isArray(topEmoji?.topEmojis)
    ? topEmoji.topEmojis
    : (Array.isArray(artifactStats.topEmojis) ? artifactStats.topEmojis : []);
  const topLocations = Array.isArray(topChannel?.topLocations)
    ? topChannel.topLocations
    : (Array.isArray(artifactStats.topLocations) ? artifactStats.topLocations : []);
  const topReactedMessages = Array.isArray(topReact?.topReactedMessages)
    ? topReact.topReactedMessages
    : (Array.isArray(artifactStats.topReactedMessages) ? artifactStats.topReactedMessages : []);

  hydrateTopMapsFromArrays(runningStats, topEmojis, topLocations, topReactedMessages);

  const hasMissingAttachmentBreakdown =
    runningStats.attachmentCount > 0 &&
    runningStats.attachmentImageCount === 0 &&
    runningStats.attachmentVideoCount === 0 &&
    runningStats.attachmentOtherCount === 0;
  const hasMissingPayloadOrMessages =
    runningStats.apiPayloadBytes <= 0 ||
    (runningStats.historyMessagesScanned + runningStats.liveMessagesApplied) <= 0;
  const hasMissingEmojiAssetBytes =
    runningStats.uniqueEmojiCount > 0 &&
    runningStats.uniqueEmojiAssetBytes <= 0;
  if (messagesRootPath && (hasMissingAttachmentBreakdown || hasMissingPayloadOrMessages || hasMissingEmojiAssetBytes)) {
    const rebuilt = await rebuildArtifactStatsFromStoredMessages(messagesRootPath, runningStats.customEmojiAssetSizeById);
    if (rebuilt) {
      runningStats.historyMessagesScanned = Math.max(
        runningStats.historyMessagesScanned,
        toNonNegativeNumber(rebuilt.totalMessages)
      );
      runningStats.apiPayloadBytes = Math.max(runningStats.apiPayloadBytes, toNonNegativeNumber(rebuilt.apiPayloadBytes));
      runningStats.attachmentCount = Math.max(runningStats.attachmentCount, toNonNegativeNumber(rebuilt.attachmentCount));
      runningStats.attachmentBytes = Math.max(runningStats.attachmentBytes, toNonNegativeNumber(rebuilt.attachmentBytes));
      runningStats.attachmentImageCount = Math.max(runningStats.attachmentImageCount, toNonNegativeNumber(rebuilt.attachmentImageCount));
      runningStats.attachmentImageBytes = Math.max(runningStats.attachmentImageBytes, toNonNegativeNumber(rebuilt.attachmentImageBytes));
      runningStats.attachmentVideoCount = Math.max(runningStats.attachmentVideoCount, toNonNegativeNumber(rebuilt.attachmentVideoCount));
      runningStats.attachmentVideoBytes = Math.max(runningStats.attachmentVideoBytes, toNonNegativeNumber(rebuilt.attachmentVideoBytes));
      runningStats.attachmentOtherCount = Math.max(runningStats.attachmentOtherCount, toNonNegativeNumber(rebuilt.attachmentOtherCount));
      runningStats.attachmentOtherBytes = Math.max(runningStats.attachmentOtherBytes, toNonNegativeNumber(rebuilt.attachmentOtherBytes));
      runningStats.gifCount = Math.max(runningStats.gifCount, toNonNegativeNumber(rebuilt.gifCount));
      runningStats.gifBytes = Math.max(runningStats.gifBytes, toNonNegativeNumber(rebuilt.gifBytes));
      runningStats.stickerCount = Math.max(runningStats.stickerCount, toNonNegativeNumber(rebuilt.stickerCount));
      runningStats.stickerBytes = Math.max(runningStats.stickerBytes, toNonNegativeNumber(rebuilt.stickerBytes));
      runningStats.emojiCount = Math.max(runningStats.emojiCount, toNonNegativeNumber(rebuilt.emojiCount));
      runningStats.reactionEmojiCount = Math.max(runningStats.reactionEmojiCount, toNonNegativeNumber(rebuilt.reactionEmojiCount));
      runningStats.uniqueEmojiCount = Math.max(runningStats.uniqueEmojiCount, toNonNegativeNumber(rebuilt.uniqueEmojiCount));
      runningStats.uniqueEmojiAssetBytes = Math.max(runningStats.uniqueEmojiAssetBytes, toNonNegativeNumber(rebuilt.uniqueEmojiAssetBytes));
    }
  }
  return true;
}

function buildStatusContent(params = {}) {
  const {
    guildName,
    guildCreatedAtMs,
    phase,
    startedAt,
    stats,
    channelsDone,
    channelsTotal,
    queueSize,
    liveSentMessages,
    liveMessagesApproximate,
    reportSummary,
    targetRps,
    rateLimitPressurePct,
    explicit429Count,
    retryCount,
    totalRequests,
    retryPendingChannels,
    retryPendingThreads,
    threadsDone,
    threadsTotal,
    threadEstimatedRemaining,
    threadEstimatedTotal,
    suppressTopChannels,
    scopeChannelId,
    scopeCreatedAtMs,
    topIgnoredIds,
    forceCompactMode,
    topCustomEmojiOnly,
    topAmounts,
    topEmojiEntries,
    topLocationEntries,
    topReactedMessageEntries,
    topPosterEntries
  } = params;

  const nowMs = Date.now();
  const startedAtMs = Number.isFinite(Number(startedAt))
    ? Number(startedAt)
    : (Date.parse(String(startedAt || '')) || nowMs);
  const phaseElapsedAtMsRaw = Number(params.phaseElapsedAtMs);
  const phaseElapsedAtMs = Number.isFinite(phaseElapsedAtMsRaw) && phaseElapsedAtMsRaw > 0
    ? phaseElapsedAtMsRaw
    : nowMs;
  const elapsedSeconds = Math.max(1, Math.floor((Math.max(phaseElapsedAtMs, startedAtMs) - startedAtMs) / 1000));
  const elapsedMinutes = Math.max(1 / 60, elapsedSeconds / 60);
  const nowEpochSeconds = Math.floor(nowMs / 1000);
  const liveMessagesDisplay = Math.max(0, Number(liveSentMessages ?? queueSize ?? 0));
  const liveMessagesPlus = liveMessagesApproximate ? '+' : '';
  const appendCharCounter = (text, maxChars = 2000) => {
    const totalLabel = new Intl.NumberFormat('de-DE').format(maxChars);
    let counter = '(0/2.000)';

    const withCounter = (sourceText, counterText) => {
      const lines = String(sourceText || '').split('\n');
      const lastLine = String(lines[lines.length - 1] || '').trim();
      if (/^_Last updated: .*_$/.test(lastLine)) {
        return [...lines.slice(0, -1), counterText, lines[lines.length - 1]].join('\n');
      }
      return `${sourceText}\n${counterText}`;
    };

    for (let index = 0; index < 6; index += 1) {
      const candidate = withCounter(text, counter);
      const next = `(${new Intl.NumberFormat('de-DE').format(candidate.length)}/${totalLabel})`;
      if (next === counter) {
        return candidate;
      }
      counter = next;
    }

    return withCounter(text, counter);
  };
  const formatElapsedDuration = (totalSeconds) => {
    const safeSeconds = Math.max(1, Math.floor(Number(totalSeconds || 0)));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const seconds = safeSeconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    }

    if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    }

    return `${seconds}s`;
  };

  const normalizedPhase = String(phase || '').trim();
  const isIdlePhase = normalizedPhase.toLowerCase() === 'idle' || normalizedPhase.toLowerCase().startsWith('idle -');
  const phaseLabel = isIdlePhase
    ? `Idle - Reached after ${formatElapsedDuration(elapsedSeconds)}`
    : normalizedPhase;
  const compactPhaseLabel = (() => {
    const lowered = normalizedPhase.toLowerCase();

    if (!normalizedPhase) {
      return 'Running';
    }

    if (isIdlePhase) {
      return `Idle (${formatElapsedDuration(elapsedSeconds)})`;
    }

    if (lowered.startsWith('initializing')) {
      const detail = normalizedPhase.includes('-')
        ? normalizedPhase.split('-').slice(1).join('-').trim()
        : '';
      if (!detail) {
        return 'Init';
      }
      return `Init - ${detail}`;
    }

    if (lowered.includes('history backfill')) {
      const coverageMatch = /history\s+(\d+(?:\.\d+)?)%/i.exec(normalizedPhase);
      if (coverageMatch) {
        return `Backfill (${coverageMatch[1]}%)`;
      }

      const channelMatch = /<#(\d+)>/.exec(normalizedPhase);
      if (channelMatch) {
        return `Backfill <#${channelMatch[1]}>`;
      }

      return 'Backfill';
    }

    if (lowered.includes('retry round')) {
      const roundMatch = /retry round\s+(\d+)/i.exec(normalizedPhase);
      return roundMatch ? `Retry #${roundMatch[1]}` : 'Retry';
    }

    if (lowered.includes('live catch-up')) {
      return 'Catch-up';
    }

    if (lowered.includes('stopping')) {
      return 'Stopping';
    }

    if (lowered === 'stopped') {
      return 'Stopped';
    }

    if (phaseLabel.length > 56) {
      return `${phaseLabel.slice(0, 55)}…`;
    }

    return phaseLabel;
  })();
  let checkpointScanned = 0;
  if (params.store && typeof params.store.getState === 'function') {
    const checkpoints = params.store.getCheckpoints();
    for (const cp of Object.values(checkpoints)) {
      checkpointScanned += Number(cp.messageCount || 0);
    }
  }
  const statsScanned = Number(stats.historyMessagesScanned || 0) + Number(stats.liveMessagesApplied || 0);
  const runScanned = Math.max(0, Math.max(checkpointScanned, statsScanned));
  const rate = formatLocalizedDecimal(runScanned / elapsedSeconds, 0);
  const channelsDoneNumeric = Math.max(0, Number(channelsDone ?? 0));
  const channelsDoneLabel = formatGroupedNumber(channelsDoneNumeric);
  const channelsTotalLabel = channelsTotal == null || Number.isNaN(Number(channelsTotal))
    ? '?'
    : formatGroupedNumber(Math.max(0, Number(channelsTotal)));
  const threadsDoneNumeric = Math.max(
    0,
    Number(threadsDone != null ? threadsDone : (reportSummary?.threadCount || 0))
  );
  const threadsDoneLabel = formatGroupedNumber(threadsDoneNumeric);
  const threadsTotalNumeric = Math.max(0, Number(threadsTotal || 0));
  const threadsTotalLabel = formatGroupedNumber(threadsTotalNumeric);
  const showThreadProgress = Number.isFinite(threadsTotalNumeric) && threadsTotalNumeric > 0;
  const allTopEmojis = Array.isArray(topEmojiEntries) ? topEmojiEntries : getTopEmojis(stats, 20);
  const topEmojis = allTopEmojis.filter((entry) => {
    if (!topCustomEmojiOnly) {
      return true;
    }

    const displayToken = String(entry?.display || entry?.emoji || '').trim();
    return Boolean(parseCustomEmojiToken(displayToken));
  });
  const topIgnoreSet = topIgnoredIds instanceof Set
    ? topIgnoredIds
    : new Set((Array.isArray(topIgnoredIds) ? topIgnoredIds : []).map((id) => String(id)));
  const allTopLocations = Array.isArray(topLocationEntries) ? topLocationEntries : getTopPostedLocations(stats, 10);
  const allTopReactedMessages = Array.isArray(topReactedMessageEntries)
    ? topReactedMessageEntries
    : getTopReactedMessages(stats, 10);
  const topLocations = allTopLocations.filter((entry) => {
    const locationId = String(entry?.locationId || '').trim();
    const parentId = String(entry?.parentId || '').trim();
    return !topIgnoreSet.has(locationId) && !topIgnoreSet.has(parentId);
  });
  const topReactedMessages = allTopReactedMessages.filter((entry) => {
    const channelId = String(entry?.channelId || '').trim();
    const parentId = String(entry?.parentId || '').trim();
    return !topIgnoreSet.has(channelId) && !topIgnoreSet.has(parentId);
  });
  const trimText = (value, max = 64) => {
    const text = String(value || '');
    if (text.length <= max) {
      return text;
    }
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  };
  const pressureValue = Number(rateLimitPressurePct);
  const pressureLevel = Number.isFinite(pressureValue)
    ? (pressureValue >= 20 ? 'high' : pressureValue >= 10 ? 'moderate' : 'low')
    : null;
  const maxDisplayRps = Math.max(1, Number(params.maxDynamicRps || 40));
  const createdOnSourceMs = Number.isFinite(Number(scopeCreatedAtMs)) && Number(scopeCreatedAtMs) > 0
    ? Number(scopeCreatedAtMs)
    : Number(guildCreatedAtMs);
  const createdOnLabel = Number.isFinite(Number(createdOnSourceMs)) && Number(createdOnSourceMs) > 0
    ? `<t:${Math.floor(Number(createdOnSourceMs) / 1000)}:F> | <t:${Math.floor(Number(createdOnSourceMs) / 1000)}:R>`
    : null;
  const estimatedSizeBytes = Number(reportSummary?.totalEstimatedBytes || 0);
  const dynamicEstimatedSizeBytes = Math.max(0, Number(stats?.totalEstimatedBytes || 0));
  const payloadEstimateBytes = Math.max(0, Number(stats?.apiPayloadBytes || 0));
  const reactionEmojiCount = Math.max(0, Number(stats?.reactionEmojiCount || 0));
  const uniqueEmojiCount = Math.max(0, Number(stats?.uniqueEmojiCount || 0));
  const emojiStorageBytes = Math.max(0, Number(stats?.uniqueEmojiAssetBytes || 0));
  const normalizedAttachmentTotals = normalizeAttachmentTotals(stats);
  const displayAttachmentCount = Number(normalizedAttachmentTotals.attachmentCount || 0) > 0
    ? Math.max(0, Number(normalizedAttachmentTotals.attachmentCount || 0))
    : Math.max(0, Number(stats?.attachmentCount || 0));
  const displayAttachmentBytes = Number(normalizedAttachmentTotals.attachmentBytes || 0) > 0
    ? Math.max(0, Number(normalizedAttachmentTotals.attachmentBytes || 0))
    : Math.max(0, Number(stats?.attachmentBytes || 0));
  const referenceStorageEstimateBytes =
    payloadEstimateBytes +
    displayAttachmentBytes +
    emojiStorageBytes;
  const effectiveEstimatedSizeBytes = Math.max(estimatedSizeBytes, dynamicEstimatedSizeBytes, referenceStorageEstimateBytes);
  const creationAgeDays = Number.isFinite(Number(createdOnSourceMs)) && Number(createdOnSourceMs) > 0
    ? Math.max(1 / 24, (Date.now() - Number(createdOnSourceMs)) / 86_400_000)
    : null;
  const totalMessagesForDisplay = Math.max(0, Number(runScanned || 0));
  const messagesPerDaySinceCreation = creationAgeDays
    ? (totalMessagesForDisplay / creationAgeDays)
    : null;
  const avgMbPerDay = creationAgeDays ? (effectiveEstimatedSizeBytes / (1024 * 1024)) / creationAgeDays : null;
  const avgGbPerWeek = creationAgeDays ? ((effectiveEstimatedSizeBytes / (1024 * 1024 * 1024)) / (creationAgeDays / 7)) : null;
  const showEstimatedSize = Boolean(reportSummary) || effectiveEstimatedSizeBytes > 0;
  const estimatedSizeLine = showEstimatedSize
    ? `**Total Est. Size:** ${formatBytes(effectiveEstimatedSizeBytes)}` +
      (creationAgeDays
        ? ` (${formatLocalizedDecimal(avgMbPerDay, 1)} mb/day | ${formatLocalizedDecimal(avgGbPerWeek, 2)} gb/week)`
        : '')
    : null;
  const compactEstimatedSizeLine = showEstimatedSize
    ? `**Total Est. Size:** ${formatBytes(effectiveEstimatedSizeBytes)}`
    : null;
  const normalizeTopAmount = (value, fallback) => {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(1, Math.min(100, parsed));
  };
  const resolvedTopAmounts = {
    emoji: normalizeTopAmount(topAmounts?.emoji, 10),
    channel: normalizeTopAmount(topAmounts?.channel, 5),
    reacts: normalizeTopAmount(topAmounts?.reacts, 3),
    member: normalizeTopAmount(topAmounts?.member, 5)
  };

  const detailedAttachmentLines = [
    `- Emoji: ${formatGroupedNumber(stats.emojiCount)} | + ${formatGroupedNumber(reactionEmojiCount)} Reacts | ${formatGroupedNumber(uniqueEmojiCount)} Unique (${formatBytes(emojiStorageBytes)})`,
    `**API Payload (Message Source .json):** ${formatBytes(payloadEstimateBytes)}`,
    `**Attachments:** ${formatGroupedNumber(displayAttachmentCount)} (${formatBytes(displayAttachmentBytes)})`,
    `- Images: ${formatGroupedNumber(stats.attachmentImageCount)} (${formatBytes(stats.attachmentImageBytes)})`,
    `- Videos: ${formatGroupedNumber(stats.attachmentVideoCount)} (${formatBytes(stats.attachmentVideoBytes)})`,
    `- GIFs: ${formatGroupedNumber(stats.gifCount)} (${formatBytes(stats.gifBytes)})`,
    `- Stickers: ${formatGroupedNumber(stats.stickerCount)} (${formatBytes(stats.stickerBytes)})`,
    `- Other: ${formatGroupedNumber(stats.attachmentOtherCount)} (${formatBytes(stats.attachmentOtherBytes)})`
  ];

  const compactAttachmentLines = [
    `- Emoji: ${formatGroupedNumber(stats.emojiCount)} | +${formatGroupedNumber(reactionEmojiCount)}r | ${formatGroupedNumber(uniqueEmojiCount)}u (${formatBytes(emojiStorageBytes)})`,
    `**API Payload (Message Source .json):** ${formatBytes(payloadEstimateBytes)}`,
    `**Attachments:** ${formatGroupedNumber(displayAttachmentCount)} (${formatBytes(displayAttachmentBytes)})`,
    `- Image: ${formatGroupedNumber(stats.attachmentImageCount)} (${formatBytes(stats.attachmentImageBytes)}) | Video: ${formatGroupedNumber(stats.attachmentVideoCount)} (${formatBytes(stats.attachmentVideoBytes)})`,
    `- GIF: ${formatGroupedNumber(stats.gifCount)} (${formatBytes(stats.gifBytes)}) | Sticker: ${formatGroupedNumber(stats.stickerCount)} (${formatBytes(stats.stickerBytes)})`,
    `- Other: ${formatGroupedNumber(stats.attachmentOtherCount)} (${formatBytes(stats.attachmentOtherBytes)})`
  ];

  const statusTopEmojis = topEmojis.slice(0, resolvedTopAmounts.emoji);
  const statusTopLocations = topLocations.slice(0, resolvedTopAmounts.channel);
  const statusTopReacted = topReactedMessages.slice(0, resolvedTopAmounts.reacts);
  const statusTopPosters = Array.isArray(topPosterEntries) ? topPosterEntries.slice(0, resolvedTopAmounts.member) : [];
  const formatStatusEmojiLine = (entry = {}, index = 0, labelMax = 48) => {
    const rawLabel = resolvePreferredTopEmojiDisplay(entry);
    const label = trimText(rawLabel, labelMax);
    const suffix = entry.postable === false ? ' (not postable by bot)' : '';
    return `${index + 1}. ${label} — ${formatGroupedNumber(entry.count)}${suffix}`;
  };
  const formatLocationRef = (entry = {}) => {
    const id = String(entry.locationId || '').trim();
    if (id) {
      return `<#${id}>`;
    }
    return trimText(formatLocationDisplayName(entry), 54);
  };

  const topEmojiLineItems = statusTopEmojis.length
    ? statusTopEmojis.map((entry, index) => formatStatusEmojiLine(entry, index, 48))
    : [topCustomEmojiOnly ? 'No custom emoji observed yet.' : 'No emoji observed yet.'];
  const topLocationLineItems = statusTopLocations.length
    ? statusTopLocations.map((entry, index) => (
      `${index + 1}. ${formatLocationRef(entry)} - ${formatGroupedNumber(entry.messageCount)} msg - ${formatGroupedNumber(entry.emojiCount)} emoji - ${formatGroupedNumber(entry.gifCount || 0)} gif`
    ))
    : ['No channels/threads observed yet.'];
  const topReactedLineItems = statusTopReacted.length
    ? statusTopReacted.map((entry, index) => (
      `${index + 1}. ${entry.messageUrl ? `${entry.messageUrl}` : `message:${entry.messageId || 'unknown'}`} - ${formatGroupedNumber(entry.reactionCount)} reactions`
    ))
    : ['No reacted messages observed yet.'];
  const topPosterLineItems = statusTopPosters.length
    ? statusTopPosters.map((entry, index) => (
      `${index + 1}. ${String(entry?.display || entry?.userTag || entry?.userId || 'unknown-user')} - ${formatGroupedNumber(entry?.messageCount || 0)} messages`
    ))
    : [];

  const scopedChannelId = String(scopeChannelId || '').trim();
  const titleLine = scopedChannelId
    ? `# Discord Scan Status - <#${scopedChannelId}>`
    : '# Discord Scan Status';

  const baseHeaderLines = [
    titleLine,
    createdOnLabel ? `(created: ${createdOnLabel})` : null,
    `**Phase:** ${phaseLabel}`,
    targetRps
      ? `**Speed:** ${formatLocalizedDecimal(targetRps, 0)} req/sec` +
        (pressureLevel
          ? ` (${formatLocalizedDecimal(pressureValue, 0)}% Throttle)`
          : '')
      : null,
    showThreadProgress
      ? `**Progress:** Channels (${channelsDoneLabel}/${channelsTotalLabel}) - Threads (${threadsDoneLabel}/${threadsTotalLabel})`
      : `**Progress:** Channels (${channelsDoneLabel}/${channelsTotalLabel})`,
    `**Messages:** ${formatGroupedNumber(totalMessagesForDisplay)} | ${rate}/sec scanned | ` +
      `${messagesPerDaySinceCreation != null ? formatLocalizedDecimal(messagesPerDaySinceCreation, 1) : '0,0'}/day posted by members`,
    `**New Live Messages:** ${formatGroupedNumber(liveMessagesDisplay)}${liveMessagesPlus}`
  ].filter(Boolean);

  const compactHeaderLines = [
    titleLine,
    `**Phase:** ${compactPhaseLabel}`,
    targetRps
      ? `**Speed:** ${formatLocalizedDecimal(targetRps, 0)}/${formatGroupedNumber(maxDisplayRps)}` +
        (Number.isFinite(pressureValue)
          ? ` (${formatLocalizedDecimal(pressureValue, 0)}% throttle)`
          : '')
      : null,
    showThreadProgress
      ? `**Progress:** Channel ${channelsDoneLabel}/${channelsTotalLabel} - Thread ${threadsDoneLabel}/${threadsTotalLabel}`
      : `**Progress:** Channel ${channelsDoneLabel}/${channelsTotalLabel}`,
    `**Messages:** ${formatGroupedNumber(totalMessagesForDisplay)} | ${rate}/sec scanned | ` +
      `${messagesPerDaySinceCreation != null ? formatLocalizedDecimal(messagesPerDaySinceCreation, 1) : '0,0'}/day posted by members`,
    `**New Live Messages:** ${formatGroupedNumber(liveMessagesDisplay)}${liveMessagesPlus}`
  ].filter(Boolean);

  const baseFooterLines = [
    estimatedSizeLine
  ].filter(Boolean);
  const compactFooterLines = [
    compactEstimatedSizeLine
  ].filter(Boolean);

  const renderStatus = (headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines) => {
    const sections = [
      '',
      `### Top ${resolvedTopAmounts.emoji} Emojis`,
      ...emojiLines,
      '',
      `### Top ${resolvedTopAmounts.channel} Channels`,
      ...(suppressTopChannels ? ['Hidden while channel-only mode is active.'] : channelLines),
      '',
      `### Top ${resolvedTopAmounts.reacts} Reacted Messages`,
      ...topReactedLineItems
    ];

    if (posterLines.length) {
      sections.push('', `### Top ${resolvedTopAmounts.member} Posters`, ...posterLines);
    }

    sections.push('', `_Last updated: <t:${nowEpochSeconds}:F> | <t:${nowEpochSeconds}:R>_`);
    return appendCharCounter([
      ...headerLines,
      ...attachmentLines,
      ...footerLines,
      ...sections
    ].join('\n'));
  };

  const useCompactMode = Boolean(forceCompactMode);
  let headerLines = useCompactMode ? [...compactHeaderLines] : [...baseHeaderLines];
  let emojiLines = [...topEmojiLineItems];
  let channelLines = [...topLocationLineItems];
  let posterLines = [...topPosterLineItems];
  let attachmentLines = useCompactMode ? [...compactAttachmentLines] : [...detailedAttachmentLines];
  let footerLines = useCompactMode ? [...compactFooterLines] : [...baseFooterLines];
  let content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  const maxStatusChars = 2000;

  if (content.length > maxStatusChars) {
    headerLines = [...compactHeaderLines];
    attachmentLines = [...compactAttachmentLines];
    footerLines = [...compactFooterLines];
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && posterLines.length > 0) {
    posterLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && emojiLines.length > 1) {
    emojiLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  while (content.length > maxStatusChars && channelLines.length > 1) {
    channelLines.pop();
    content = renderStatus(headerLines, emojiLines, channelLines, posterLines, attachmentLines, footerLines);
  }

  if (content.length <= maxStatusChars) {
    return content;
  }

  return `${content.slice(0, Math.max(0, maxStatusChars - 3))}...`;
}

function createStatusReporter(context = {}) {
  const {
    client,
    guildId,
    channelId,
    requestPacer,
    scanOptions,
    startedAt,
    updateIntervalMs,
    onMessageRefChanged
  } = context;

  const shouldReplaceStatusMessageOnError = (error) => {
    const code = Number(error?.code || error?.rawError?.code || 0);
    return code === 10008 || code === 10003 || code === 50001 || code === 50013;
  };

  return {
    enabled: Boolean(channelId),
    channelId,
    channel: null,
    canUseExternalEmojis: false,
    messageId: null,
    messageUrl: null,
    lastSentAt: 0,
    minIntervalMs: Math.max(1000, Number(updateIntervalMs || 5000)),
    updateInFlight: false,
    pendingUpdate: null,
    setUpdateIntervalMs(nextMs) {
      this.minIntervalMs = Math.max(1000, Number(nextMs || this.minIntervalMs || 5000));
      return this.minIntervalMs;
    },
    getUpdateIntervalMs() {
      return this.minIntervalMs;
    },
    async init(initialPayload, persistedStatusMessage = null) {
      if (!this.enabled) return;

      const guild = await executeWithRateLimitRetry(
        () => client.guilds.fetch(guildId),
        requestPacer,
        scanOptions
      );

      const channel = await executeWithRateLimitRetry(
        () => guild.channels.fetch(channelId),
        requestPacer,
        scanOptions
      );

      if (!channel?.isTextBased?.()) {
        throw new Error(`Status channel ${channelId} is not text-based.`);
      }
      this.channel = channel;
      this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

      if (persistedStatusMessage?.messageId) {
        try {
          const existing = await executeWithRateLimitRetry(
            () => channel.messages.fetch(persistedStatusMessage.messageId),
            requestPacer,
            scanOptions
          );
          await executeWithRateLimitRetry(
            () => existing.edit(initialPayload),
            requestPacer,
            scanOptions
          );

          this.messageId = existing.id;
          this.messageUrl = existing.url;
          this.lastSentAt = Date.now();
          if (typeof onMessageRefChanged === 'function') {
            await onMessageRefChanged({
              channelId: this.channelId,
              messageId: this.messageId,
              messageUrl: this.messageUrl
            });
          }
          return;
        } catch (error) {
          if (!shouldReplaceStatusMessageOnError(error)) {
            throw new Error(`Failed to reuse persisted updater message: ${error.message}`);
          }
          console.warn(`[scan][status] Persisted updater message is not reusable; creating a fresh one: ${error.message}`);
        }
      }

      const message = await executeWithRateLimitRetry(
        () => channel.send(initialPayload),
        requestPacer,
        scanOptions
      );

      this.messageId = message.id;
      this.messageUrl = message.url;
      this.lastSentAt = Date.now();
      if (typeof onMessageRefChanged === 'function') {
        await onMessageRefChanged({
          channelId: this.channelId,
          messageId: this.messageId,
          messageUrl: this.messageUrl
        });
      }
    },
    async update(payload, force = false) {
      if (!this.enabled) return;

      const existingPending = this.pendingUpdate;
      this.pendingUpdate = {
        payload,
        force: Boolean(force || existingPending?.force)
      };

      if (this.updateInFlight) {
        return;
      }

      this.updateInFlight = true;
      try {
        while (this.pendingUpdate) {
          const nextUpdate = this.pendingUpdate;
          this.pendingUpdate = null;

          const nextPayload = nextUpdate.payload;
          const nextForce = Boolean(nextUpdate.force);

          if (!this.messageId) {
            continue;
          }

          const now = Date.now();
          if (!nextForce && now - this.lastSentAt < this.minIntervalMs) {
            continue;
          }

          try {
            const channel = await executeWithRateLimitRetry(
              () => client.channels.fetch(channelId),
              requestPacer,
              scanOptions
            );
            if (!channel?.isTextBased?.()) {
              continue;
            }
            this.channel = channel;
            this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

            const message = await executeWithRateLimitRetry(
              () => channel.messages.fetch(this.messageId),
              requestPacer,
              scanOptions
            );
            await executeWithRateLimitRetry(
              () => message.edit(nextPayload),
              requestPacer,
              scanOptions
            );
            this.lastSentAt = Date.now();
          } catch (error) {
            if (error?.message === '__SCAN_CANCELLED__') {
              continue;
            }

            if (!shouldReplaceStatusMessageOnError(error)) {
              console.warn(`[scan][status] Updater message edit failed (keeping same message id): ${error.message}`);
              continue;
            }

            console.warn(`[scan][status] Updater message unavailable; attempting replacement: ${error.message}`);
            try {
              const channel = await executeWithRateLimitRetry(
                () => client.channels.fetch(channelId),
                requestPacer,
                scanOptions
              );
              if (!channel?.isTextBased?.()) {
                continue;
              }
              this.channel = channel;
              this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

              const replacement = await executeWithRateLimitRetry(
                () => channel.send(nextPayload),
                requestPacer,
                scanOptions
              );

              this.messageId = replacement.id;
              this.messageUrl = replacement.url;
              this.lastSentAt = Date.now();

              if (typeof onMessageRefChanged === 'function') {
                await onMessageRefChanged({
                  channelId: this.channelId,
                  messageId: this.messageId,
                  messageUrl: this.messageUrl
                });
              }
            } catch (replacementError) {
              if (replacementError?.message === '__SCAN_CANCELLED__') {
                continue;
              }

              console.warn(`[scan][status] Updater replacement send failed: ${replacementError.message}`);
            }
          }
        }
      } finally {
        this.updateInFlight = false;
      }
    }
  };
}

function buildMessageUrl(guildId, channelId, messageId) {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function captureAttachmentSummary(attachment) {
  return {
    id: attachment.id || null,
    name: attachment.name || null,
    size: Number(attachment.size || 0),
    contentType: attachment.contentType || null,
    url: attachment.url || null,
    proxyURL: attachment.proxyURL || null
  };
}

function captureEmbedSummary(embed) {
  const data = embed.toJSON ? embed.toJSON() : embed;
  return {
    title: data.title || null,
    type: data.type || null,
    url: data.url || null,
    lengthBytes: Buffer.byteLength(JSON.stringify(data || {}), 'utf8')
  };
}

function captureStickerSummary(sticker) {
  return {
    id: sticker.id || null,
    name: sticker.name || null,
    format: sticker.format ?? null,
    tags: sticker.tags || null
  };
}

function createLiveCaptureState(guildId, options = {}) {
  const initialRecords = Array.isArray(options.initialRecords) ? options.initialRecords : [];
  const queue = new Map();
  const seenIds = new Set();
  const updatedLocationIds = new Set();
  const uncertaintyLocationIds = new Set();
  const uncertaintyBoundaryByLocation = new Map();
  const uncertaintyLowerBoundByLocation = new Map();
  let initialLowerBoundMessages = 0;
  const initialLiveMessagesApproximate = Boolean(options.initialLiveMessagesApproximate);

  for (const record of initialRecords) {
    const locationId = String(record?.channelId || '').trim();
    if (!locationId) {
      continue;
    }

    const totalNewMessages = Math.max(0, Number(record?.totalNewMessages || 0));
    const boundaryIds = [...new Set([
      ...(Array.isArray(record?.lastMessageIds)
        ? record.lastMessageIds.map((id) => String(id || '').trim()).filter(Boolean)
        : []),
      ...(Array.isArray(record?.newestMessageIds)
        ? record.newestMessageIds.map((id) => String(id || '').trim()).filter(Boolean)
        : []),
      ...([String(record?.lastMessageId || '').trim()].filter(Boolean))
    ])];
    if (boundaryIds.length) {
      uncertaintyBoundaryByLocation.set(locationId, new Set(boundaryIds));
      uncertaintyLocationIds.add(locationId);
    } else if (initialLiveMessagesApproximate && totalNewMessages > 0) {
      uncertaintyLocationIds.add(locationId);
    }
    if (totalNewMessages > 0) {
      uncertaintyLowerBoundByLocation.set(locationId, totalNewMessages);
      initialLowerBoundMessages += totalNewMessages;
    }

    const syntheticId = String(record?.id || '').trim() || `idle-location:${locationId}`;
    const normalizedRecord = {
      id: syntheticId,
      channelId: locationId,
      parentId: String(record?.parentId || '').trim() || null,
      isThread: Boolean(String(record?.parentId || '').trim())
    };
    seenIds.add(syntheticId);
    queue.set(syntheticId, normalizedRecord);

    if (locationId) {
      updatedLocationIds.add(locationId);
    }
  }

  return {
    guildId,
    includeContent: options.includeContent !== false,
    queue,
    seenIds,
    updatedLocationIds,
    capturedMessages: [...initialRecords],
    lastEnqueueAt: Date.now(),
    initialBacklogRecords: initialRecords.length,
    initialLiveMessagesApproximate,
    initialLowerBoundMessages,
    uncertaintyLocationIds,
    uncertaintyBoundaryByLocation,
    uncertaintyLowerBoundByLocation,
    pendingLiveMessages: Math.max(0, Number(initialLowerBoundMessages || 0)),
    totalEnqueued: Math.max(0, Number(initialLowerBoundMessages || 0)),
    totalDeduped: 0,
    totalProcessed: 0,
    totalSkippedAlreadyScanned: 0,
    totalSkippedIgnored: 0,
    totalAppliedToReport: 0,
    iterations: 0
  };
}

function createLiveMessageRecord(message, options = {}) {
  const includeContent = options.includeContent !== false;
  const attachments = [...(message.attachments?.values() || [])].map(captureAttachmentSummary);
  const embeds = [...(message.embeds || [])].map(captureEmbedSummary);
  const stickers = [...(message.stickers?.values() || [])].map(captureStickerSummary);
  const artifactAnalysis = analyzeMessageArtifacts(message);
  const reactions = extractMessageReactions(message);
  const channel = message.channel;
  const isThread = Boolean(channel?.isThread?.());

  return {
    id: message.id,
    channelId: message.channelId,
    channelName: channel?.name || null,
    channelType: channel?.type ?? null,
    isThread,
    parentId: channel?.parentId || null,
    parentName: channel?.parent?.name || null,
    createdTimestamp: Number(message.createdTimestamp || Date.now()),
    authorId: message.author?.id || null,
    authorTag: message.author?.tag || null,
    messageUrl: buildMessageUrl(message.guildId, message.channelId, message.id),
    attachmentCount: attachments.length,
    embedCount: embeds.length,
    stickerCount: stickers.length,
    attachments,
    embeds,
    stickers,
    estimatedBytes: estimateMessageSize(message, { includeContent }),
    artifactAnalysis,
    reactions,
    reactionCount: reactions.totalReactions
  };
}

function enqueueLiveMessage(liveCaptureState, message) {
  if (!message || message.guildId !== liveCaptureState.guildId) {
    return;
  }

  if (liveCaptureState.seenIds.has(message.id)) {
    liveCaptureState.totalDeduped += 1;
    return;
  }

  const record = {
    id: String(message.id || '').trim(),
    channelId: String(message.channelId || '').trim(),
    parentId: String(message.channel?.parentId || '').trim() || null,
    isThread: Boolean(message.channel?.isThread?.())
  };
  if (!record.id || !record.channelId) {
    return;
  }

  liveCaptureState.seenIds.add(record.id);
  liveCaptureState.queue.set(record.id, record);
  const locationId = String(record.channelId || '').trim();
  if (locationId) {
    liveCaptureState.updatedLocationIds.add(locationId);
  }
  liveCaptureState.pendingLiveMessages = Math.max(0, Number(liveCaptureState.pendingLiveMessages || 0) + 1);
  liveCaptureState.totalEnqueued += 1;
  liveCaptureState.lastEnqueueAt = Date.now();
}

function getLivePendingMessageCount(liveCaptureState) {
  return Math.max(0, Number(liveCaptureState?.pendingLiveMessages ?? liveCaptureState?.totalEnqueued ?? 0));
}

function decreaseLivePendingMessages(liveCaptureState, locationId, amount = 1) {
  const decrement = Math.max(0, Math.floor(Number(amount || 0)));
  if (!decrement || !liveCaptureState) {
    return;
  }

  liveCaptureState.pendingLiveMessages = Math.max(
    0,
    Number(liveCaptureState.pendingLiveMessages || 0) - decrement
  );

  const normalizedLocationId = String(locationId || '').trim();
  if (!normalizedLocationId) {
    return;
  }

  const byLocation = liveCaptureState.uncertaintyLowerBoundByLocation;
  if (!(byLocation instanceof Map) || !byLocation.has(normalizedLocationId)) {
    return;
  }

  const current = Math.max(0, Number(byLocation.get(normalizedLocationId) || 0));
  const next = Math.max(0, current - decrement);
  if (next > 0) {
    byLocation.set(normalizedLocationId, next);
  } else {
    byLocation.delete(normalizedLocationId);
  }
}

function createEmptyChannelReport(record) {
  return {
    id: record.id,
    name: record.name || `channel-${record.id}`,
    type: record.type ?? null,
    parentId: null,
    messageCount: 0,
    estimatedBytes: 0,
    newestSeenId: null,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    threads: [],
    errors: []
  };
}

function createEmptyThreadReport(record) {
  return {
    id: record.id,
    name: record.name || `thread-${record.id}`,
    type: record.type ?? null,
    parentId: record.parentId || null,
    messageCount: 0,
    estimatedBytes: 0,
    newestSeenId: null,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    errors: []
  };
}

function buildReportIndex(channelsReport) {
  const channelById = new Map();
  const threadById = new Map();

  for (const channel of channelsReport) {
    channelById.set(channel.id, channel);
    for (const thread of channel.threads) {
      threadById.set(thread.id, thread);
    }
  }

  return {
    channelById,
    threadById
  };
}

function ensureParentChannelForThread(record, channelsReport, reportIndex) {
  const parentId = record.parentId;
  if (!parentId) {
    const orphanId = `orphan-parent-${record.channelId}`;
    if (!reportIndex.channelById.has(orphanId)) {
      const orphan = createEmptyChannelReport({
        id: orphanId,
        name: 'orphan-thread-parent',
        type: ChannelType.GuildText
      });
      channelsReport.push(orphan);
      reportIndex.channelById.set(orphan.id, orphan);
    }
    return reportIndex.channelById.get(orphanId);
  }

  if (!reportIndex.channelById.has(parentId)) {
    const channel = createEmptyChannelReport({
      id: parentId,
      name: record.parentName || `channel-${parentId}`,
      type: ChannelType.GuildText
    });
    channelsReport.push(channel);
    reportIndex.channelById.set(channel.id, channel);
  }

  return reportIndex.channelById.get(parentId);
}

function ensureReportTarget(record, channelsReport, reportIndex) {
  if (record.isThread) {
    if (!reportIndex.threadById.has(record.channelId)) {
      const parentChannel = ensureParentChannelForThread(record, channelsReport, reportIndex);
      const thread = createEmptyThreadReport({
        id: record.channelId,
        name: record.channelName,
        type: record.channelType,
        parentId: parentChannel.id
      });
      parentChannel.threads.push(thread);
      reportIndex.threadById.set(thread.id, thread);
    }
    return reportIndex.threadById.get(record.channelId);
  }

  if (!reportIndex.channelById.has(record.channelId)) {
    const channel = createEmptyChannelReport({
      id: record.channelId,
      name: record.channelName,
      type: record.channelType
    });
    channelsReport.push(channel);
    reportIndex.channelById.set(channel.id, channel);
  }

  return reportIndex.channelById.get(record.channelId);
}

function decrementReportTargetFromRecord(record, channelsReport) {
  for (const channel of channelsReport) {
    if (record.isThread) {
      const thread = (channel.threads || []).find((item) => item.id === record.channelId);
      if (!thread) {
        continue;
      }

      thread.messageCount = Math.max(0, Number(thread.messageCount || 0) - 1);
      thread.estimatedBytes = Math.max(0, Number(thread.estimatedBytes || 0) - Number(record.estimatedBytes || 0));
      thread.catchupMessageCount = Math.max(0, Number(thread.catchupMessageCount || 0) - 1);
      thread.catchupEstimatedBytes = Math.max(0, Number(thread.catchupEstimatedBytes || 0) - Number(record.estimatedBytes || 0));
      return;
    }

    if (channel.id !== record.channelId) {
      continue;
    }

    channel.messageCount = Math.max(0, Number(channel.messageCount || 0) - 1);
    channel.estimatedBytes = Math.max(0, Number(channel.estimatedBytes || 0) - Number(record.estimatedBytes || 0));
    channel.catchupMessageCount = Math.max(0, Number(channel.catchupMessageCount || 0) - 1);
    channel.catchupEstimatedBytes = Math.max(0, Number(channel.catchupEstimatedBytes || 0) - Number(record.estimatedBytes || 0));
    return;
  }
}

function pruneLiveCaptureByMessageId(liveCaptureState, messageId) {
  const normalized = String(messageId || '').trim();
  if (!normalized) {
    return null;
  }

  let removed = null;
  if (liveCaptureState.queue.has(normalized)) {
    removed = liveCaptureState.queue.get(normalized);
    liveCaptureState.queue.delete(normalized);
  }

  if (!removed) {
    const index = liveCaptureState.capturedMessages.findIndex((item) => item.id === normalized);
    if (index !== -1) {
      removed = liveCaptureState.capturedMessages[index];
      liveCaptureState.capturedMessages.splice(index, 1);
    }
  } else {
    liveCaptureState.capturedMessages = liveCaptureState.capturedMessages.filter((item) => item.id !== normalized);
  }

  if (removed) {
    liveCaptureState.seenIds.delete(normalized);
    decreaseLivePendingMessages(liveCaptureState, removed?.channelId, 1);
  }

  return removed;
}

function pruneLiveCaptureByLocation(liveCaptureState, locationId) {
  const normalized = String(locationId || '').trim();
  if (!normalized) {
    return [];
  }
  liveCaptureState.updatedLocationIds.delete(normalized);

  const removed = [];
  for (const [id, record] of liveCaptureState.queue.entries()) {
    if (record.channelId === normalized || record.parentId === normalized) {
      removed.push(record);
      liveCaptureState.queue.delete(id);
      liveCaptureState.seenIds.delete(id);
    }
  }

  const kept = [];
  for (const record of liveCaptureState.capturedMessages) {
    if (record.channelId === normalized || record.parentId === normalized) {
      removed.push(record);
      liveCaptureState.seenIds.delete(record.id);
    } else {
      kept.push(record);
    }
  }
  liveCaptureState.capturedMessages = kept;
  for (const removedRecord of removed) {
    decreaseLivePendingMessages(liveCaptureState, removedRecord?.channelId, 1);
  }

  return removed;
}

function getSortedUpdatedLocationIds(liveCaptureState) {
  const ids = [...(liveCaptureState?.updatedLocationIds || new Set())]
    .map((id) => String(id || '').trim())
    .filter(Boolean);

  return sortSnowflakesAscending(ids.map((id) => ({ id }))).map((entry) => String(entry.id));
}

function resolveLocationUncertaintyBoundary(liveCaptureState, locationId) {
  const normalized = String(locationId || '').trim();
  if (!normalized) {
    return;
  }
  liveCaptureState.uncertaintyLocationIds?.delete(normalized);
  liveCaptureState.uncertaintyBoundaryByLocation?.delete(normalized);
  liveCaptureState.uncertaintyLowerBoundByLocation?.delete(normalized);
}

function seedUpdatedLocationsForSafeguard(liveCaptureState, allChannels, threadMap, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  let added = 0;

  for (const channel of Array.isArray(allChannels) ? allChannels : []) {
    const channelId = String(channel?.id || '').trim();
    if (!channelId || !isMessageContainerChannel(channel)) {
      continue;
    }
    if (onlyChannelId && channelId !== onlyChannelId && String(channel?.parentId || '') !== onlyChannelId) {
      continue;
    }
    if (ignoredIds.has(channelId) || ignoredIds.has(String(channel?.parentId || ''))) {
      continue;
    }
    if (!liveCaptureState.updatedLocationIds.has(channelId)) {
      liveCaptureState.updatedLocationIds.add(channelId);
      added += 1;
    }
  }

  for (const threads of (threadMap?.values?.() || [])) {
    for (const thread of (threads?.values?.() || [])) {
      const threadId = String(thread?.id || '').trim();
      const parentId = String(thread?.parentId || '').trim();
      if (!threadId) {
        continue;
      }
      if (onlyChannelId && threadId !== onlyChannelId && parentId !== onlyChannelId) {
        continue;
      }
      if (ignoredIds.has(threadId) || ignoredIds.has(parentId)) {
        continue;
      }
      if (!liveCaptureState.updatedLocationIds.has(threadId)) {
        liveCaptureState.updatedLocationIds.add(threadId);
        added += 1;
      }
    }
  }

  return added;
}

async function probeNewestMessagesAgainstCheckpointBoundaries(guild, liveCaptureState, allChannels, threadMap, store, requestPacer, scanOptions = {}, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const locations = [];

  for (const channel of Array.isArray(allChannels) ? allChannels : []) {
    if (!channel?.id || !isMessageContainerChannel(channel)) {
      continue;
    }
    locations.push({
      id: String(channel.id),
      parentId: String(channel.parentId || '').trim() || null,
      ref: channel
    });
  }

  for (const threads of (threadMap?.values?.() || [])) {
    for (const thread of (threads?.values?.() || [])) {
      if (!thread?.id) {
        continue;
      }
      locations.push({
        id: String(thread.id),
        parentId: String(thread.parentId || '').trim() || null,
        ref: thread
      });
    }
  }

  let checked = 0;
  let withMessages = 0;
  let boundaryMatched = 0;
  let queuedRecheck = 0;
  let missingBoundary = 0;

  for (const location of locations) {
    const locationId = String(location.id || '').trim();
    const parentId = String(location.parentId || '').trim() || null;
    if (!locationId) {
      continue;
    }

    if (onlyChannelId && locationId !== onlyChannelId && parentId !== onlyChannelId) {
      continue;
    }
    if (!onlyChannelId && (ignoredIds.has(locationId) || ignoredIds.has(parentId))) {
      continue;
    }

    checked += 1;
    if (onProgress && checked % 20 === 0) {
      await onProgress({ checked, total: locations.length });
    }

    let latestMessage = null;
    try {
      const batch = await executeWithRateLimitRetry(
        () => location.ref.messages.fetch({ limit: 1, cache: false }),
        requestPacer,
        scanOptions
      );
      latestMessage = batch?.first?.() || null;
    } catch {
      latestMessage = null;
    }

    if (!latestMessage?.id) {
      continue;
    }
    withMessages += 1;

    const checkpoint = store.getCheckpoint(locationId) || {};
    const first10Ids = new Set(
      (Array.isArray(checkpoint?.first10MessageIds) ? checkpoint.first10MessageIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    );

    if (first10Ids.size <= 0) {
      missingBoundary += 1;
      if (!liveCaptureState.updatedLocationIds.has(locationId)) {
        liveCaptureState.updatedLocationIds.add(locationId);
        queuedRecheck += 1;
      }
      continue;
    }

    const newestId = String(latestMessage.id || '').trim();
    if (newestId && first10Ids.has(newestId)) {
      boundaryMatched += 1;
      continue;
    }

    if (!liveCaptureState.updatedLocationIds.has(locationId)) {
      liveCaptureState.updatedLocationIds.add(locationId);
      queuedRecheck += 1;
    }
  }

  return {
    checked,
    withMessages,
    boundaryMatched,
    queuedRecheck,
    missingBoundary
  };
}

function decrementCheckpointFromRecord(store, record) {
  const locationId = record.isThread ? record.channelId : record.channelId;
  const checkpoint = store.getCheckpoint(locationId);
  if (!checkpoint) {
    return;
  }

  const next = store.upsertCheckpoint(locationId, {
    id: locationId,
    type: record.isThread ? 'thread' : 'channel',
    parentId: record.parentId || null,
    messageCount: Math.max(0, Number(checkpoint.messageCount || 0) - 1),
    estimatedBytes: Math.max(0, Number(checkpoint.estimatedBytes || 0) - Number(record.estimatedBytes || 0))
  });

  queueReadStateRecord(store, {
    locationId,
    locationType: record.isThread ? 'thread' : 'channel',
    parentId: record.parentId || null,
    ...next
  });
}

function isRecordIgnored(record, ignoredIds = new Set(), onlyChannelId = null) {
  const normalizedOnly = String(onlyChannelId || '').trim();
  if (normalizedOnly && String(record.channelId || '') !== normalizedOnly && String(record.parentId || '') !== normalizedOnly) {
    return true;
  }
  return ignoredIds.has(record.channelId) || ignoredIds.has(record.parentId);
}

function applyLiveRecordToReport(
  record,
  channelsReport,
  reportIndex,
  liveCaptureState,
  runningStats,
  ignoredIds = new Set(),
  onlyChannelId = null,
  onEmojiAssetRefs = null
) {
  if (isRecordIgnored(record, ignoredIds, onlyChannelId)) {
    liveCaptureState.totalSkippedIgnored += 1;
    return false;
  }

  const target = ensureReportTarget(record, channelsReport, reportIndex);
  const targetNewest = snowflakeToBigInt(target.newestSeenId);
  const recordId = snowflakeToBigInt(record.id);

  if (target.newestSeenId && recordId <= targetNewest) {
    liveCaptureState.totalSkippedAlreadyScanned += 1;
    return false;
  }

  target.messageCount += 1;
  target.estimatedBytes += Number(record.estimatedBytes || 0);
  target.catchupMessageCount += 1;
  target.catchupEstimatedBytes += Number(record.estimatedBytes || 0);
  runningStats.totalEstimatedBytes += Number(record.estimatedBytes || 0);

  if (!target.newestSeenId || recordId > targetNewest) {
    target.newestSeenId = record.id;
  }

  applyArtifactAnalysisToStats(runningStats, record.artifactAnalysis || {}, 'live', record.reactions || null);
  if (typeof onEmojiAssetRefs === 'function') {
    onEmojiAssetRefs(record.artifactAnalysis || {}, record.reactions || null);
  }
  updateTopLocationStats(runningStats, {
    locationId: record.channelId,
    name: record.channelName,
    parentId: record.parentId || null,
    parentName: record.parentName || null,
    isThread: Boolean(record.isThread),
    messageDelta: 1,
    emojiDelta: Number(record.artifactAnalysis?.emojiCount || 0)
  });
  updateTopReactedMessages(runningStats, {
    messageId: record.id,
    messageUrl: record.messageUrl,
    channelId: record.channelId,
    channelName: record.channelName,
    parentId: record.parentId || null,
    parentName: record.parentName || null,
    isThread: Boolean(record.isThread),
    reactionCount: Number(record.reactionCount || record.reactions?.totalReactions || 0)
  });
  liveCaptureState.totalAppliedToReport += 1;
  return true;
}

async function drainLiveCaptureUntilSettled(channelsReport, liveCaptureState, runningStats, options = {}) {
  const reportIndex = buildReportIndex(channelsReport);
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const onEmojiAssetRefs = typeof options.onEmojiAssetRefs === 'function' ? options.onEmojiAssetRefs : null;
  const idleMs = Math.max(200, Number(options.catchupIdleMs || 3000));
  const pollMs = Math.max(100, Number(options.catchupPollMs || 500));
  const onProgress = options.onProgress;
  const onRecordApplied = options.onRecordApplied;
  let catchupMessages = 0;
  let catchupBytes = 0;

  for (;;) {
    liveCaptureState.iterations += 1;

    if (!liveCaptureState.queue.size) {
      const idleFor = Date.now() - liveCaptureState.lastEnqueueAt;
      if (idleFor >= idleMs) {
        break;
      }
      if (typeof onProgress === 'function') {
        await onProgress();
      }
      await sleep(Math.min(pollMs, idleMs - idleFor));
      continue;
    }

    const batch = sortSnowflakesAscending([...liveCaptureState.queue.values()]);
    liveCaptureState.queue.clear();

    for (const record of batch) {
      const applied = applyLiveRecordToReport(
        record,
        channelsReport,
        reportIndex,
        liveCaptureState,
        runningStats,
        ignoredIds,
        onlyChannelId,
        onEmojiAssetRefs
      );
      decreaseLivePendingMessages(liveCaptureState, record?.channelId, 1);
      liveCaptureState.totalProcessed += 1;
      if (applied) {
        catchupMessages += 1;
        catchupBytes += Number(record.estimatedBytes || 0);
        if (typeof onRecordApplied === 'function') {
          onRecordApplied(record);
        }
      }
    }

    if (typeof onProgress === 'function') {
      await onProgress();
    }
  }

  return {
    catchupMessages,
    catchupBytes,
    queueIterations: liveCaptureState.iterations,
    enqueuedMessages: liveCaptureState.totalEnqueued,
    dedupedMessages: liveCaptureState.totalDeduped,
    processedMessages: liveCaptureState.totalProcessed,
    skippedAlreadyScanned: liveCaptureState.totalSkippedAlreadyScanned,
    skippedIgnored: liveCaptureState.totalSkippedIgnored,
    appliedMessages: liveCaptureState.totalAppliedToReport,
    remainingQueue: liveCaptureState.queue.size
  };
}

async function drainLiveChannelUpdates(channelsReport, liveCaptureState, runningStats, options = {}) {
  const guild = options.guild;
  const requestPacer = options.requestPacer;
  const requestOptions = options.requestOptions || {};
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const onRecordApplied = options.onRecordApplied;
  const onProgress = options.onProgress;
  const onEmojiAssetRefs = typeof options.onEmojiAssetRefs === 'function' ? options.onEmojiAssetRefs : null;
  const firstBoundaryReplaceThreshold = Math.max(10, Number(options.firstBoundaryReplaceThreshold || 200));
  const reportIndex = buildReportIndex(channelsReport);
  const updatedLocationIds = getSortedUpdatedLocationIds(liveCaptureState);
  const maxPerLocationFetchesRaw = Number(options.maxPerLocationFetches || 0);
  const maxPerLocationFetches = Number.isFinite(maxPerLocationFetchesRaw)
    ? Math.max(0, Math.floor(maxPerLocationFetchesRaw))
    : 0;

  let catchupMessages = 0;
  let catchupBytes = 0;
  let processedMessages = 0;
  let appliedMessages = 0;
  let skippedAlreadyScanned = 0;
  let skippedIgnored = 0;
  let queueIterations = 0;

  for (const locationId of updatedLocationIds) {
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      break;
    }

    let location = null;
    try {
      location = guild?.channels?.cache?.get(locationId) || await guild.channels.fetch(locationId);
    } catch {
      continue;
    }

    if (!location?.isTextBased?.()) {
      continue;
    }

    const isThread = Boolean(location?.isThread?.());
    if (!isThread && !isMessageContainerChannel(location)) {
      continue;
    }

    const locationParentId = isThread ? (location.parentId || null) : null;
    if (onlyChannelId && locationId !== onlyChannelId && String(locationParentId || '') !== onlyChannelId) {
      skippedIgnored += 1;
      continue;
    }
    if (ignoredIds.has(locationId) || (locationParentId && ignoredIds.has(locationParentId))) {
      skippedIgnored += 1;
      continue;
    }

    const synthetic = {
      isThread,
      channelId: locationId,
      channelName: location.name || null,
      channelType: location.type ?? null,
      parentId: locationParentId,
      parentName: location.parent?.name || null
    };
    const target = ensureReportTarget(synthetic, channelsReport, reportIndex);
    const persistedBoundaryIds = liveCaptureState?.uncertaintyBoundaryByLocation?.get(locationId) || new Set();
    let hitPersistedBoundary = false;
    const baselineNewestSeenId = String(target?.newestSeenId || '').trim() || null;
    const baselineNewestSeenBig = baselineNewestSeenId ? snowflakeToBigInt(baselineNewestSeenId) : null;

    const checkpoint = store?.getCheckpoint(locationId) || {};
    const firstBoundaryEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
      channelId: locationId,
      parentId: locationParentId
    });
    const firstBoundaryIds = new Set(
      firstBoundaryEntries.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
    );
    let runBoundaryTemp = [];
    let newMessagesUntilBoundary = 0;
    let hitStoredBoundary = false;

    let before = undefined;
    let done = false;
    let fetchCount = 0;
    while (!done) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        done = true;
        break;
      }
      if (maxPerLocationFetches > 0 && fetchCount >= maxPerLocationFetches) {
        done = true;
        break;
      }

      const batch = await executeWithRateLimitRetry(
        () => location.messages.fetch({
          limit: 100,
          before,
          cache: false
        }),
        requestPacer,
        requestOptions
      );

      queueIterations += 1;
      fetchCount += 1;
      if (!batch.size) {
        break;
      }

      const orderedDescending = sortSnowflakesAscending([...batch.values()]).reverse();
      for (const message of orderedDescending) {
        const messageId = String(message?.id || '').trim();
        if (!messageId) {
          continue;
        }
        if (persistedBoundaryIds.has(messageId)) {
          hitPersistedBoundary = true;
        }

        processedMessages += 1;
        if (firstBoundaryIds.has(messageId)) {
          hitStoredBoundary = true;
          done = true;
          break;
        }

        if (baselineNewestSeenBig && snowflakeToBigInt(messageId) <= baselineNewestSeenBig) {
          done = true;
          break;
        }

        runBoundaryTemp = recordRunBoundaryNewestCandidate(runBoundaryTemp, message, 10);
        newMessagesUntilBoundary += 1;
        decreaseLivePendingMessages(liveCaptureState, locationId, 1);

        const record = createLiveMessageRecord(message, {
          includeContent: liveCaptureState.includeContent
        });
        const applied = applyLiveRecordToReport(
          record,
          channelsReport,
          reportIndex,
          liveCaptureState,
          runningStats,
          ignoredIds,
          onlyChannelId,
          onEmojiAssetRefs
        );
        if (applied) {
          appliedMessages += 1;
          catchupMessages += 1;
          catchupBytes += Number(record.estimatedBytes || 0);
          if (typeof onRecordApplied === 'function') {
            onRecordApplied(record);
          }
        } else {
          skippedAlreadyScanned += 1;
        }
      }

      before = batch.last()?.id;
      if (!before || batch.size < 100) {
        break;
      }

      if (typeof onProgress === 'function') {
        await onProgress();
      }
    }

    await persistFirstBoundaryTempForLocation(store, {
      channelId: locationId,
      parentId: locationParentId
    }, runBoundaryTemp);

    if (runBoundaryTemp.length > 0) {
      let nextFirstBoundary = null;
      if (newMessagesUntilBoundary >= firstBoundaryReplaceThreshold) {
        nextFirstBoundary = [...runBoundaryTemp];
      } else if (hitStoredBoundary && newMessagesUntilBoundary > 0) {
        const rotateCount = Math.max(1, Math.min(10, newMessagesUntilBoundary, runBoundaryTemp.length));
        const prepend = runBoundaryTemp.slice(0, rotateCount);
        const prependIds = new Set(prepend.map((entry) => String(entry?.id || '').trim()));
        nextFirstBoundary = [
          ...prepend,
          ...firstBoundaryEntries.filter((entry) => !prependIds.has(String(entry?.id || '').trim()))
        ].slice(0, 10);
      }

      if (Array.isArray(nextFirstBoundary) && nextFirstBoundary.length > 0) {
        await persistFirstBoundaryForLocation(store, {
          channelId: locationId,
          parentId: locationParentId
        }, nextFirstBoundary);

        const existingCheckpoint = store?.getCheckpoint?.(locationId) || {};
        const nextCheckpoint = store?.upsertCheckpoint?.(locationId, {
          id: locationId,
          type: String(existingCheckpoint?.type || (isThread ? 'thread' : 'channel')),
          name: String(existingCheckpoint?.name || location?.name || `${isThread ? 'thread' : 'channel'}-${locationId}`),
          parentId: locationParentId || null,
          first10MessageIds: nextFirstBoundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
        });

        if (nextCheckpoint) {
          queueReadStateRecord(store, {
            locationId,
            locationType: isThread ? 'thread' : 'channel',
            parentId: locationParentId || null,
            ...nextCheckpoint
          });
        }
      }
    }

    if (hitPersistedBoundary || (persistedBoundaryIds.size === 0 && liveCaptureState?.uncertaintyLocationIds?.has(locationId))) {
      resolveLocationUncertaintyBoundary(liveCaptureState, locationId);
    }
  }

  liveCaptureState.queue.clear();
  return {
    catchupMessages,
    catchupBytes,
    queueIterations,
    enqueuedMessages: liveCaptureState.totalEnqueued,
    dedupedMessages: liveCaptureState.totalDeduped,
    processedMessages,
    skippedAlreadyScanned,
    skippedIgnored,
    appliedMessages,
    remainingQueue: 0,
    channelsWithUpdates: updatedLocationIds
  };
}

function getOrCreateThreadCollection(parentThreadMap, parentId) {
  if (!parentThreadMap.has(parentId)) {
    parentThreadMap.set(parentId, new Map());
  }
  return parentThreadMap.get(parentId);
}

async function collectThreadsByParent(guild, channels, errors, requestPacer, options = {}) {
  const parentThreadMap = new Map();
  const onThreadDiscoveryProgress = typeof options.onThreadDiscoveryProgress === 'function'
    ? options.onThreadDiscoveryProgress
    : null;

  try {
    const active = await executeWithRateLimitRetry(
      () => guild.channels.fetchActiveThreads(),
      requestPacer,
      options
    );
    for (const thread of active.threads.values()) {
      if (!thread.parentId) continue;
      const parentCollection = getOrCreateThreadCollection(parentThreadMap, thread.parentId);
      parentCollection.set(thread.id, thread);
    }
  } catch (error) {
    errors.push(`Failed to fetch active threads: ${error.message}`);
  }

  const parents = channels.filter((channel) => channel && isThreadCapableParent(channel));
  let parentsProcessed = 0;
  const totalParents = parents.length;

  for (const parent of parents) {
    if (!parent.threads?.fetchArchived) {
      continue;
    }

    for (const archiveType of ['public', 'private']) {
      try {
        const archived = await executeWithRateLimitRetry(
          () => parent.threads.fetchArchived({ type: archiveType }),
          requestPacer,
          options
        );
        for (const thread of archived.threads.values()) {
          const parentCollection = getOrCreateThreadCollection(parentThreadMap, parent.id);
          parentCollection.set(thread.id, thread);
        }
      } catch (error) {
        errors.push(`Failed archived ${archiveType} thread fetch for #${parent.name}: ${error.message}`);
      }
    }

    parentsProcessed += 1;
    if (onThreadDiscoveryProgress) {
      let discoveredThreads = 0;
      for (const collection of parentThreadMap.values()) {
        discoveredThreads += Number(collection?.size || 0);
      }

      await onThreadDiscoveryProgress({
        parentId: parent.id,
        parentName: parent.name,
        parentsProcessed,
        totalParents,
        discoveredThreads
      });
    }
  }

  return parentThreadMap;
}

async function tryJoinThread(thread, errors, requestPacer, options = {}) {
  if (thread.joined || !thread.joinable) {
    return;
  }

  try {
    await executeWithRateLimitRetry(() => thread.join(), requestPacer, options);
  } catch (error) {
    errors.push(`Thread join failed for ${thread.name} (${thread.id}): ${error.message}`);
  }
}

function requiresFullHistoryBackfill(checkpoint = {}) {
  const newestSeenId = resolveCheckpointNewestSeenId(checkpoint);
  const resumeBeforeId = String(checkpoint?.resumeBeforeId || '').trim();

  if (!newestSeenId) {
    return true;
  }

  if (resumeBeforeId) {
    return true;
  }

  return false;
}

async function scanThread(thread, requestPacer, options = {}) {
  const errors = [];
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const shouldSkipLocation = options.shouldSkipLocation;
  const checkpoint = store.getCheckpoint(thread.id) || {};
  const needsFullHistory = requiresFullHistoryBackfill(checkpoint);
  if (needsFullHistory) {
    await tryJoinThread(thread, errors, requestPacer, options);
  }

  let count = Number(checkpoint.messageCount || 0);
  let bytes = Number(checkpoint.estimatedBytes || 0);
  let newestSeenId = checkpoint.newestSeenId || null;
  let firstBoundaryCandidates = await loadFirstBoundaryForLocation(store, checkpoint, {
    channelId: thread.id,
    parentId: thread.parentId || null
  });

  const checkpointPatchBase = {
    id: thread.id,
    type: 'thread',
    name: thread.name,
    parentId: thread.parentId || null,
    expectedTotalMessages: getThreadApiMessageCount(thread)
  };

  if (needsFullHistory) {
    if (typeof shouldSkipLocation === 'function' && shouldSkipLocation(thread.id, thread.parentId || null)) {
      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: false,
        lastError: null,
        resumeBeforeId: checkpoint.resumeBeforeId || null,
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();
      return {
        ...toChannelDescriptor(thread),
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        catchupMessageCount: 0,
        catchupEstimatedBytes: 0,
        errors
      };
    }

    try {
      const result = await fetchAllMessages(thread.messages, requestPacer, {
        ...options,
        requestLabel: `history thread ${thread.name || thread.id} (${thread.id})`,
        shouldSkipCurrent: () =>
          typeof shouldSkipLocation === 'function' && shouldSkipLocation(thread.id, thread.parentId || null),
        startBeforeId: checkpoint.resumeBeforeId || undefined,
        onBatchProgress: async ({ resumeBeforeId }) => {
          const nextCheckpoint = store.upsertCheckpoint(thread.id, {
            ...checkpointPatchBase,
            completed: false,
            needsRetry: false,
            lastError: null,
            resumeBeforeId: resumeBeforeId || checkpoint.resumeBeforeId || null,
            messageCount: count,
            estimatedBytes: bytes,
            newestSeenId,
            first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
          });
          queueReadStateRecord(store, {
            locationId: thread.id,
            locationType: 'thread',
            parentId: thread.parentId || null,
            ...nextCheckpoint
          });
          await store.saveStateQueued();
        },
        shouldCancel
        ,
        onMessageScanned: (msg) => {
          firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, msg, 10);
          if (typeof options.onMessageScanned === 'function') {
            options.onMessageScanned(msg);
          }
        }
      });

      count += result.count;
      bytes += result.bytes;
      const resultNewest = result.newestSeenId;
      const existingNewest = snowflakeToBigInt(newestSeenId);
      const incomingNewest = snowflakeToBigInt(resultNewest);
      if (!newestSeenId || incomingNewest > existingNewest) {
        newestSeenId = resultNewest || newestSeenId;
      }

      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: Boolean(result.exhausted),
        needsRetry: false,
        lastError: null,
        resumeBeforeId: result.exhausted ? null : (result.lastCursor || checkpoint.resumeBeforeId || null),
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();

      if (result.cancelled) {
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }
    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') {
        const latestCheckpoint = store.getCheckpoint(thread.id) || checkpoint;
        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          ...checkpointPatchBase,
          completed: false,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: latestCheckpoint.resumeBeforeId || checkpoint.resumeBeforeId || null,
          messageCount: Number(latestCheckpoint.messageCount || count),
          estimatedBytes: Number(latestCheckpoint.estimatedBytes || bytes),
          newestSeenId: latestCheckpoint.newestSeenId || newestSeenId
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });
        await store.saveStateQueued();
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }
      if (error.message === '__SCAN_LOCATION_SKIPPED__') {
        const nextCheckpoint = store.upsertCheckpoint(thread.id, {
          ...checkpointPatchBase,
          completed: false,
          needsRetry: false,
          lastError: null,
          resumeBeforeId: checkpoint.resumeBeforeId || null,
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId
        });
        queueReadStateRecord(store, {
          locationId: thread.id,
          locationType: 'thread',
          parentId: thread.parentId || null,
          ...nextCheckpoint
        });
        await store.saveStateQueued();
        return {
          ...toChannelDescriptor(thread),
          messageCount: count,
          estimatedBytes: bytes,
          newestSeenId,
          catchupMessageCount: 0,
          catchupEstimatedBytes: 0,
          errors
        };
      }

      errors.push(`Thread history scan failed: ${error.message}`);
      const nextCheckpoint = store.upsertCheckpoint(thread.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: error.message,
        messageCount: count,
        estimatedBytes: bytes,
        newestSeenId,
        first10MessageIds: firstBoundaryCandidates.map((entry) => String(entry?.id || '').trim()).filter(Boolean)
      });
      queueReadStateRecord(store, {
        locationId: thread.id,
        locationType: 'thread',
        parentId: thread.parentId || null,
        ...nextCheckpoint
      });
      await store.saveStateQueued();
    }
  }

  return {
    ...toChannelDescriptor(thread),
    messageCount: count,
    estimatedBytes: bytes,
    newestSeenId,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    errors
  };
}

function recordFirstBoundaryCandidate(boundary = [], message = null, limit = 10) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const seen = new Set(boundary.map((entry) => String(entry?.id || '')));
  if (seen.has(String(message.id))) {
    return boundary;
  }

  const createdTimestamp = Number(message.createdTimestamp || snowflakeToTimestampMs(message.id));
  const next = [
    ...boundary,
    {
      id: String(message.id),
      createdTimestamp: Number.isFinite(createdTimestamp) ? createdTimestamp : null
    }
  ];

  next.sort((a, b) => {
    const aTs = Number.isFinite(Number(a?.createdTimestamp)) ? Number(a.createdTimestamp) : Number.MAX_SAFE_INTEGER;
    const bTs = Number.isFinite(Number(b?.createdTimestamp)) ? Number(b.createdTimestamp) : Number.MAX_SAFE_INTEGER;
    if (aTs !== bTs) {
      return aTs - bTs;
    }
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });

  return next.slice(0, normalizedLimit);
}

function recordRunBoundaryNewestCandidate(boundary = [], message = null, limit = 10) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const id = String(message.id);
  if (boundary.some((entry) => String(entry?.id || '') === id)) {
    return boundary;
  }

  if (boundary.length >= normalizedLimit) {
    return boundary;
  }

  const createdTimestamp = Number(message.createdTimestamp || snowflakeToTimestampMs(message.id));
  return [
    ...boundary,
    {
      id,
      createdTimestamp: Number.isFinite(createdTimestamp) ? createdTimestamp : null
    }
  ];
}

async function loadFirstBoundaryForLocation(store, checkpoint = {}, location = {}) {
  return Array.isArray(checkpoint?.first10MessageIds)
    ? checkpoint.first10MessageIds.map((id) => ({ id: String(id), createdTimestamp: null }))
    : [];
}

async function persistFirstBoundaryForLocation(store, location = {}, boundary = []) {
  const channelId = String(location?.channelId || '').trim();
  const parentId = String(location?.parentId || '').trim() || null;
  if (!store || !channelId) {
    return;
  }

  const nextFirst10 = Array.isArray(boundary)
    ? boundary.map((entry) => String(entry?.id || '').trim()).filter(Boolean).slice(0, 10)
    : [];
  const checkpoint = store.getCheckpoint(channelId) || {};
  const type = String(checkpoint?.type || (parentId ? 'thread' : 'channel'));
  const name = String(checkpoint?.name || `${type}-${channelId}`);

  store.upsertCheckpoint(channelId, {
    id: channelId,
    type,
    name,
    parentId: parentId || checkpoint?.parentId || null,
    first10MessageIds: nextFirst10
  });
}

async function persistFirstBoundaryTempForLocation(store, location = {}, boundary = []) {
  void store;
  void location;
  void boundary;
}

async function scanChannel(channel, threadMap, requestPacer, options = {}) {
  const channelErrors = [];
  const store = options.store;
  const shouldCancel = options.shouldCancel;
  const shouldSkipLocation = options.shouldSkipLocation;
  const checkpoint = store.getCheckpoint(channel.id) || {};
  const needsFullHistory = requiresFullHistoryBackfill(checkpoint);
  let messageCount = Number(checkpoint.messageCount || 0);
  let estimatedBytes = Number(checkpoint.estimatedBytes || 0);
  let newestSeenId = checkpoint.newestSeenId || null;
  let scannedDeltaCount = 0;
  let scannedDeltaBytes = 0;
  let scannedDeltaNewestSeenId = null;
  const checkpointPatchBase = {
    id: channel.id,
    type: 'channel',
    name: channel.name,
    parentId: null
  };

  if (isMessageContainerChannel(channel) && needsFullHistory) {
    const previousFirstEntries = await loadFirstBoundaryForLocation(store, checkpoint, {
      channelId: channel.id,
      parentId: null
    });
    const previousFirst10 = previousFirstEntries.map((entry) => String(entry?.id || '')).filter(Boolean);
    let foundPrevious = false;
    let scannedMessages = [];
    let firstBoundaryCandidates = [];
    let inferredDeletedCount = 0;
    const boundaryDeletedIds = new Set();
    try {
      const previousFirst10Empty = !Array.isArray(previousFirst10) || previousFirst10.length === 0;
      const treatAsFreshChannel =
        previousFirst10Empty ||
        Math.max(0, Number(checkpoint?.messageCount || 0)) === 0;
      if (treatAsFreshChannel) {
        const startBeforeId = checkpoint.resumeBeforeId || undefined;
        const fetchResult = await fetchAllMessages(channel.messages, requestPacer, {
          ...options,
          requestLabel: `history channel ${channel.name || channel.id} (${channel.id})`,
          startBeforeId,
          shouldCancel,
          onMessageScanned: (msg) => {
            try {
              scannedMessages.push(msg.id);
              firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, msg, 10);
              scannedDeltaCount += 1;
              scannedDeltaBytes += estimateMessageSize(msg, { includeContent: options.includeContent });
              const msgId = String(msg?.id || '').trim();
              if (msgId) {
                const currentNewest = snowflakeToBigInt(scannedDeltaNewestSeenId);
                const incoming = snowflakeToBigInt(msgId);
                if (!scannedDeltaNewestSeenId || incoming > currentNewest) {
                  scannedDeltaNewestSeenId = msgId;
                }
              }
              if (typeof options.onMessageScanned === 'function') {
                options.onMessageScanned(msg);
              }
            } catch (e) {
            }
          }
        });

        messageCount += Number(fetchResult.count || 0);
        estimatedBytes += Number(fetchResult.bytes || 0);
        if (fetchResult.newestSeenId) {
          const existingNewest = snowflakeToBigInt(newestSeenId);
          const incomingNewest = snowflakeToBigInt(fetchResult.newestSeenId);
          if (!newestSeenId || incomingNewest > existingNewest) {
            newestSeenId = fetchResult.newestSeenId;
          }
        }

        const first10 = firstBoundaryCandidates.map((entry) => entry.id);

        const nextCheckpoint = store.upsertCheckpoint(channel.id, {
          ...checkpointPatchBase,
          first10MessageIds: first10,
          messageCount,
          estimatedBytes,
          newestSeenId,
          completed: Boolean(fetchResult.exhausted),
          needsRetry: false,
          lastError: null,
          resumeBeforeId: fetchResult.exhausted ? null : (fetchResult.lastCursor || null),
          deletedSweepCount: 0
        });

        queueReadStateRecord(store, {
          locationId: channel.id,
          locationType: 'channel',
          ...checkpointPatchBase,
          first10MessageIds: first10,
          deletedSweepCount: 0
        });
        await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, firstBoundaryCandidates);
        await store.saveStateQueued();
      } else {
        const previousFirstIndexById = new Map(previousFirst10.map((id, index) => [String(id), index]));
        const foundPreviousIds = new Set();
        let matchedPreviousIndex = null;
        let beforeId = undefined;
        let done = false;
        while (!done) {
          const batch = await channel.messages.fetch({ limit: 100, before: beforeId, cache: false });
          if (!batch.size) break;
          const ordered = sortSnowflakesAscending([...batch.values()]);
          for (const message of ordered) {
            if (typeof shouldCancel === 'function' && shouldCancel()) throw new Error('__SCAN_CANCELLED__');
            scannedMessages.push(message.id);
            firstBoundaryCandidates = recordFirstBoundaryCandidate(firstBoundaryCandidates, message, 10);
            scannedDeltaCount += 1;
            scannedDeltaBytes += estimateMessageSize(message, { includeContent: options.includeContent });
            const messageId = String(message?.id || '').trim();
            if (messageId) {
              const currentNewest = snowflakeToBigInt(scannedDeltaNewestSeenId);
              const incoming = snowflakeToBigInt(messageId);
              if (!scannedDeltaNewestSeenId || incoming > currentNewest) {
                scannedDeltaNewestSeenId = messageId;
              }
            }
            if (typeof options.onMessageScanned === 'function') {
              options.onMessageScanned(message);
            }

            const boundaryIndex = previousFirstIndexById.get(String(message.id));
            if (boundaryIndex != null) {
              foundPreviousIds.add(String(message.id));
              foundPrevious = true;
              matchedPreviousIndex = boundaryIndex;
              done = true;
              break;
            }
          }
          beforeId = ordered.length ? ordered[ordered.length - 1].id : undefined;
          if (!beforeId) break;
        }

        if (matchedPreviousIndex != null) {
          const inferredDeleted = previousFirst10
            .slice(0, matchedPreviousIndex)
            .filter((id) => !foundPreviousIds.has(String(id)));
          if (inferredDeleted.length) {
            inferredDeletedCount = inferredDeleted.length;
            for (const deletedId of inferredDeleted) {
              boundaryDeletedIds.add(String(deletedId));
              store.queueMessage({
                recordType: 'message-delete',
                at: new Date().toISOString(),
                id: String(deletedId),
                channelId: channel.id,
                parentId: null,
                source: 'first-boundary-reconcile'
              });
            }
          }
          channelErrors.push(
            inferredDeleted.length
              ? `Boundary reconcile removed ${inferredDeleted.length} missing checkpoint boundary id(s).`
              : 'Boundary reconcile completed with no missing checkpoint boundary ids.'
          );
        }
      }

      const resolvedFirstBoundary = firstBoundaryCandidates.length
        ? firstBoundaryCandidates
        : previousFirstEntries.slice(0, 10);
      const first10 = resolvedFirstBoundary.map((entry) => String(entry?.id || '')).filter(Boolean);
      await persistFirstBoundaryForLocation(store, { channelId: channel.id, parentId: null }, resolvedFirstBoundary);

      let deletedCount = inferredDeletedCount;
      let continuationCount = 0;
      let continuationBytes = 0;
      let continuationResumeBeforeId = checkpoint.resumeBeforeId || null;
      let continuationExhausted = Boolean(checkpoint.completed);
      try {
        if (typeof options.onPostScanGapClosed === 'function') {
          const scanState = {
            summary: { totalMessages: messageCount + scannedMessages.length },
            channels: []
          };
          await options.onPostScanGapClosed(scanState);
        } else {
          for (const msgId of previousFirst10) {
            if (boundaryDeletedIds.has(String(msgId))) {
              continue;
            }
            try {
              await channel.messages.fetch(msgId, { cache: false });
            } catch (err) {
              if (err && err.code === 10008) {
                deletedCount++;
                boundaryDeletedIds.add(String(msgId));
              }
            }
          }

          const resumeCursor = String(checkpoint.resumeBeforeId || '').trim();
          if (resumeCursor) {
            const continuationResult = await fetchAllMessages(channel.messages, requestPacer, {
              ...options,
              requestLabel: `history channel ${channel.name || channel.id} (${channel.id})`,
              startBeforeId: resumeCursor,
              shouldCancel,
              onBatchProgress: async ({ resumeBeforeId }) => {
                const progressCheckpoint = store.upsertCheckpoint(channel.id, {
                  ...checkpointPatchBase,
                  first10MessageIds: first10,
                  messageCount: Math.max(0, messageCount + scannedDeltaCount + continuationCount - deletedCount),
                  estimatedBytes: Math.max(0, estimatedBytes + scannedDeltaBytes + continuationBytes),
                  newestSeenId: scannedDeltaNewestSeenId || newestSeenId,
                  completed: false,
                  needsRetry: false,
                  lastError: null,
                  resumeBeforeId: resumeBeforeId || continuationResumeBeforeId || null,
                  deletedSweepCount: deletedCount
                });
                queueReadStateRecord(store, {
                  locationId: channel.id,
                  locationType: 'channel',
                  ...progressCheckpoint
                });
                await store.saveStateQueued();
              },
              onMessageScanned: (msg) => {
                continuationCount += 1;
                continuationBytes += estimateMessageSize(msg, { includeContent: options.includeContent });
                if (typeof options.onMessageScanned === 'function') {
                  options.onMessageScanned(msg);
                }
              }
            });
            continuationResumeBeforeId = continuationResult.exhausted
              ? null
              : (continuationResult.lastCursor || resumeCursor || null);
            continuationExhausted = Boolean(continuationResult.exhausted);
          } else {
            continuationExhausted = Boolean(foundPrevious || checkpoint.completed);
            continuationResumeBeforeId = null;
          }

          store.upsertCheckpoint(channel.id, {
            ...checkpointPatchBase,
            first10MessageIds: first10,
            messageCount: Math.max(0, messageCount + scannedDeltaCount + continuationCount - deletedCount),
            estimatedBytes: Math.max(0, estimatedBytes + scannedDeltaBytes + continuationBytes),
            newestSeenId: scannedDeltaNewestSeenId || newestSeenId,
            completed: continuationExhausted,
            needsRetry: false,
            lastError: null,
            resumeBeforeId: continuationResumeBeforeId,
            deletedSweepCount: deletedCount
          });
          queueReadStateRecord(store, {
            locationId: channel.id,
            locationType: 'channel',
            ...checkpointPatchBase,
            first10MessageIds: first10,
            deletedSweepCount: deletedCount
          });
          await store.saveStateQueued();
        }
      } catch (err) {
        throw err;
      }
    } catch (error) {
      if (error.message === '__SCAN_CANCELLED__') throw error;
      channelErrors.push(`Channel history scan failed: ${error.message}`);
      const nextCheckpoint = store.upsertCheckpoint(channel.id, {
        ...checkpointPatchBase,
        completed: false,
        needsRetry: true,
        retryCount: Number(checkpoint.retryCount || 0) + 1,
        lastError: error.message,
        messageCount,
        estimatedBytes,
        newestSeenId
      });
      queueReadStateRecord(store, {
        locationId: channel.id,
        locationType: 'channel',
        ...nextCheckpoint
      });
      await store.saveStateQueued();
    }
  }

  const threadReports = [];
  const threadCollection = threadMap.get(channel.id);
  const ignoredIds = options.ignoredIds || new Set();

  if (threadCollection?.size) {
    const sortedThreads = sortLocationsByResumeOldestFirst(
      [...threadCollection.values()].filter(
        (thread) => !ignoredIds.has(thread.id) && !ignoredIds.has(thread.parentId)
      ),
      store
    );

    const threadScanPlan = sortedThreads.reduce((acc, thread) => {
      const checkpoint = store.getCheckpoint(thread.id) || {};
      if (requiresFullHistoryBackfill(checkpoint)) {
        acc.full += 1;
      } else {
        acc.resumeOrAlreadyComplete += 1;
      }
      return acc;
    }, { full: 0, resumeOrAlreadyComplete: 0 });

    if (sortedThreads.length > 0) {
      console.log(
        `[scan][channel-threads] #${channel.name || channel.id} (${channel.id}) planned threads=${sortedThreads.length} ` +
        `(full=${threadScanPlan.full}, incremental-or-complete=${threadScanPlan.resumeOrAlreadyComplete})`
      );
    }

    for (const thread of sortedThreads) {
      if (typeof options.onScanLocationChange === 'function') {
        options.onScanLocationChange('thread', {
          id: thread.id,
          name: thread.name,
          createdTimestamp: Number(thread.createdTimestamp || snowflakeToTimestampMs(thread.id) || Date.now())
        });
      }
      const threadReport = await scanThread(thread, requestPacer, options);
      threadReports.push(threadReport);
    }

    if (sortedThreads.length > 0) {
      const completedCount = threadReports.filter((report) => !(report?.errors || []).length).length;
      const erroredCount = Math.max(0, threadReports.length - completedCount);
      console.log(
        `[scan][channel-threads] #${channel.name || channel.id} (${channel.id}) finished threads=${threadReports.length} ` +
        `(ok=${completedCount}, errors=${erroredCount})`
      );
    }
  }

  return {
    ...toChannelDescriptor(channel),
    messageCount,
    estimatedBytes,
    newestSeenId,
    catchupMessageCount: 0,
    catchupEstimatedBytes: 0,
    threads: threadReports,
    errors: channelErrors
  };
}

function calculateSummary(channelsReport, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  let totalChannelMessages = 0;
  let totalThreadMessages = 0;
  let totalChannelBytes = 0;
  let totalThreadBytes = 0;
  let threadCount = 0;
  let errorCount = 0;

  for (const channel of channelsReport) {
    if (ignoredIds.has(channel.id)) {
      continue;
    }

    totalChannelMessages += channel.messageCount;
    totalChannelBytes += channel.estimatedBytes;
    errorCount += channel.errors.length;

    for (const thread of channel.threads) {
      if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
        continue;
      }

      totalThreadMessages += thread.messageCount;
      totalThreadBytes += thread.estimatedBytes;
      errorCount += thread.errors.length;
      threadCount += 1;
    }
  }

  return {
    channelCount: channelsReport.length,
    threadCount,
    totalMessages: totalChannelMessages + totalThreadMessages,
    totalEstimatedBytes: totalChannelBytes + totalThreadBytes,
    totalChannelMessages,
    totalThreadMessages,
    totalChannelEstimatedBytes: totalChannelBytes,
    totalThreadEstimatedBytes: totalThreadBytes,
    includeContentBytes: options.includeContent !== false,
    totalErrors: errorCount
  };
}

async function persistReportTotalsToCheckpoints(channelsReport, store) {
  for (const channel of channelsReport) {
    const existing = store.getCheckpoint(channel.id) || {};
    store.upsertCheckpoint(channel.id, {
      id: channel.id,
      type: 'channel',
      name: channel.name,
      parentId: null,
      completed: !(channel.errors || []).length,
      needsRetry: Boolean((channel.errors || []).length),
      retryCount: Number(existing.retryCount || 0),
      lastError: (channel.errors || []).length ? channel.errors[channel.errors.length - 1] : null,
      resumeBeforeId: existing.resumeBeforeId || null,
      messageCount: Number(channel.messageCount || 0),
      estimatedBytes: Number(channel.estimatedBytes || 0),
      newestSeenId: channel.newestSeenId || existing.newestSeenId || null,
      catchupMessageCount: Number(channel.catchupMessageCount || 0),
      catchupEstimatedBytes: Number(channel.catchupEstimatedBytes || 0)
    });

    for (const thread of channel.threads || []) {
      const existingThread = store.getCheckpoint(thread.id) || {};
      store.upsertCheckpoint(thread.id, {
        id: thread.id,
        type: 'thread',
        name: thread.name,
        parentId: thread.parentId || channel.id,
        completed: !(thread.errors || []).length,
        needsRetry: Boolean((thread.errors || []).length),
        retryCount: Number(existingThread.retryCount || 0),
        lastError: (thread.errors || []).length ? thread.errors[thread.errors.length - 1] : null,
        resumeBeforeId: existingThread.resumeBeforeId || null,
        messageCount: Number(thread.messageCount || 0),
        estimatedBytes: Number(thread.estimatedBytes || 0),
        newestSeenId: thread.newestSeenId || existingThread.newestSeenId || null,
        catchupMessageCount: Number(thread.catchupMessageCount || 0),
        catchupEstimatedBytes: Number(thread.catchupEstimatedBytes || 0)
      });
    }
  }

  await store.saveStateQueued();
}

async function runGuildScan(config) {
  const ownsClient = !config.client;
  const client = config.client || new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent
    ]
  });

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const globalErrors = [];
  const rateLimitEvents = [];
  const store = await PersistentScanStore.create({
    statePath: config.statePath,
    checkpointsPath: config.checkpointsPath,
    emojiSyncPath: config.emojiSyncPath,
    messagesRootPath: config.messagesRootPath,
    flushEvery: config.messagesFlushEvery,
    appVersion: config.appVersion,
    snapshotIntervalMs: config.checkpointSnapshotIntervalMs,
    maxSnapshots: config.checkpointSnapshotKeep,
    snapshotDir: config.snapshotPath,
    enableSnapshots: true
  });
  store.markRunStarted();
  await store.saveStateQueued();

  let cancellationRequested = false;
  let cancelled = false;
  const externalCancelCheck = typeof config.shouldCancel === 'function' ? config.shouldCancel : () => false;
  const shouldCancelScan = () => cancellationRequested || externalCancelCheck();

  const handleSignal = async (signal) => {
    cancellationRequested = true;
    cancelled = true;
    globalErrors.push(`Cancellation signal received: ${signal}`);
    store.markInterrupted();
    await store.saveStateQueued();
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  const runningStats = createRunningStats();
  const hasHistoricalState = Number(store.getTotalStoredMessages?.() || 0) > 0 || Number(store.getCheckpointCount?.() || 0) > 0;
  if (hasHistoricalState) {
    await hydrateRunningStatsFromPersistedData(runningStats, {
      outputPath: config.outputPath,
      messagesRootPath: config.messagesRootPath
    });
    const checkpointBaselineMessages = Math.max(0, Number(store.getTotalStoredMessages?.() || 0));
    const hydratedMessages = Math.max(
      0,
      Number(runningStats.historyMessagesScanned || 0) + Number(runningStats.liveMessagesApplied || 0)
    );
    if (checkpointBaselineMessages > hydratedMessages) {
      runningStats.historyMessagesScanned = checkpointBaselineMessages;
      runningStats.liveMessagesApplied = 0;
    }
  }
  const liveCaptureState = createLiveCaptureState(config.guildId, {
    includeContent: config.includeContent,
    initialRecords: config.initialLiveRecords || [],
    initialLiveMessagesApproximate: Boolean(config.initialLiveMessagesApproximate)
  });
  const persistedEmojiSyncAtStart = typeof store.getEmojiSyncState === 'function'
    ? (store.getEmojiSyncState() || {})
    : (store.getState()?.emojiSync || {});
  const initialEmojiAssetSizePairs = Array.isArray(persistedEmojiSyncAtStart?.emojiAssetSizePairs)
    ? persistedEmojiSyncAtStart.emojiAssetSizePairs
    : [];
  for (const pair of initialEmojiAssetSizePairs) {
    if (!Array.isArray(pair) || pair.length < 2) {
      continue;
    }
    const emojiId = String(pair[0] || '').trim();
    const sizeBytes = Math.max(0, Number(pair[1] || 0));
    if (!emojiId || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      continue;
    }
    runningStats.customEmojiAssetSizeById.set(emojiId, sizeBytes);
  }
  if (runningStats.uniqueEmojiRefCounts.size > 0) {
    recalculateUniqueEmojiAssetTotals(runningStats);
  } else if (Number(runningStats.uniqueEmojiAssetBytes || 0) <= 0) {
    let knownEmojiAssetBytes = 0;
    for (const size of runningStats.customEmojiAssetSizeById.values()) {
      knownEmojiAssetBytes += Math.max(0, Number(size || 0));
    }
    runningStats.uniqueEmojiAssetBytes = Math.max(0, knownEmojiAssetBytes);
  }
  const pendingEmojiSizeIds = new Set();
  const pendingEmojiAnimatedHints = new Map();
  let emojiSizeResolveInFlight = 0;
  let emojiSizePersistQueued = false;
  let emojiSizePersistTimer = null;
  const maxEmojiSizeResolveConcurrency = 3;

  const persistEmojiAssetSizeCacheNow = async () => {
    if (emojiSizePersistQueued) {
      return;
    }
    emojiSizePersistQueued = true;
    try {
      const current = typeof store.getEmojiSyncState === 'function'
        ? store.getEmojiSyncState()
        : (store.getState()?.emojiSync || {});
      const mergedPairs = [...runningStats.customEmojiAssetSizeById.entries()]
        .map(([id, size]) => [String(id), Math.max(0, Number(size || 0))])
        .filter((pair) => pair[0] && Number.isFinite(pair[1]) && pair[1] > 0);
      if (typeof store.setEmojiSyncState === 'function') {
        store.setEmojiSyncState({
          ...(current || {}),
          emojiAssetSizePairs: mergedPairs
        });
      } else {
        store.getState().emojiSync = {
          ...(current || {}),
          emojiAssetSizePairs: mergedPairs,
          updatedAt: new Date().toISOString()
        };
      }
      await store.saveStateQueued();
    } catch {
    } finally {
      emojiSizePersistQueued = false;
    }
  };

  const queueEmojiAssetSizePersist = () => {
    if (emojiSizePersistTimer) {
      return;
    }
    emojiSizePersistTimer = setTimeout(async () => {
      emojiSizePersistTimer = null;
      await persistEmojiAssetSizeCacheNow();
    }, 1000);
  };

  const drainEmojiSizeResolutionQueue = async () => {
    while (!shouldCancelScan() && emojiSizeResolveInFlight < maxEmojiSizeResolveConcurrency && pendingEmojiSizeIds.size > 0) {
      const [emojiId] = pendingEmojiSizeIds;
      pendingEmojiSizeIds.delete(emojiId);
      const animatedHint = pendingEmojiAnimatedHints.get(emojiId);
      pendingEmojiAnimatedHints.delete(emojiId);
      if (runningStats.customEmojiAssetSizeById.has(emojiId)) {
        continue;
      }

      emojiSizeResolveInFlight += 1;
      void (async () => {
        try {
          const sizeBytes = await resolveEmojiAssetSizeBytes(emojiId, animatedHint);
          if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
            runningStats.customEmojiAssetSizeById.set(String(emojiId), Number(sizeBytes));
            recalculateUniqueEmojiAssetTotals(runningStats);
            queueEmojiAssetSizePersist();
          }
        } catch {
        } finally {
          emojiSizeResolveInFlight = Math.max(0, emojiSizeResolveInFlight - 1);
          void drainEmojiSizeResolutionQueue();
        }
      })();
    }
  };

  const enqueueEmojiAssetSizeResolutionFromArtifacts = (analysis = {}, reactions = null) => {
    const ids = extractUniqueCustomEmojiIds(analysis, reactions);
    for (const emojiId of ids) {
      if (!emojiId || runningStats.customEmojiAssetSizeById.has(emojiId) || pendingEmojiSizeIds.has(emojiId)) {
        continue;
      }
      let animatedHint = null;
      for (const ref of (analysis?.emojiRefs || [])) {
        if (String(ref?.id || '').trim() === emojiId) {
          const parsed = parseCustomEmojiToken(ref?.token);
          if (parsed) {
            animatedHint = Boolean(parsed.animated);
            break;
          }
        }
      }
      if (animatedHint == null) {
        for (const entry of (reactions?.entries || [])) {
          if (String(entry?.id || '').trim() === emojiId) {
            animatedHint = Boolean(entry?.animated);
            break;
          }
        }
      }
      pendingEmojiSizeIds.add(emojiId);
      pendingEmojiAnimatedHints.set(emojiId, animatedHint);
    }
    if (pendingEmojiSizeIds.size > 0) {
      void drainEmojiSizeResolutionQueue();
    }
  };
  const ignoredIds = config.dynamicIgnoredIds instanceof Set
    ? config.dynamicIgnoredIds
    : new Set((config.ignoredChannelIds || []).map((id) => String(id)));
  const topIgnoredIds = config.dynamicTopIgnoredIds instanceof Set
    ? config.dynamicTopIgnoredIds
    : new Set((config.topIgnoredChannelIds || []).map((id) => String(id)));
  const onlyChannelId = String(config.singleChannelModeChannelId || config.onlyChannelId || '').trim() || null;
  const deletedLocationIds = new Set();
  const messageAccounting = new Map();
  let allChannels = [];
  let historyBackfillQueue = [];
  let threadMap = new Map();
  let channelsReport = [];
  let channelsDone = 0;
  let historyBackfillChannelsTotal = 0;
  const locationById = new Map();
  let historyBackfillLocation = null;
  const baseConsoleProgressIntervalMs = Math.max(5000, Number(config.consoleProgressIntervalMs || 30000));
  const baselineConsoleRps = Math.max(1, Number(1000 / Math.max(1, Number(config.requestIntervalMs || 80))));
  let lastConsoleProgressAt = 0;
  let lastConsoleTotalMessages = 0;
  let activeScanLocation = 'n/a';
  const outputFolderPath = path.dirname(config.outputPath);
  const topOutputFolderPath = path.join(outputFolderPath, 'top');
  const topEmojiPath = path.join(topOutputFolderPath, 'emoji.json');
  const topChannelsPath = path.join(topOutputFolderPath, 'channel.json');
  const topReactedPath = path.join(topOutputFolderPath, 'react.json');
  let outputFolderSizeBytes = 0;
  let outputFolderSizeKnown = false;
  let outputFolderSizeLastRefreshAt = 0;
  let outputFolderSizeInFlight = false;
  let latestStatusPayload = null;
  let statusHeartbeatInterval = null;
  let statusHeartbeatInFlight = false;
  let historyBackfillStatusInterval = null;
  let scopeChannelCreatedAtMs = null;
  let topTempWriteInFlight = false;
  let topTempWriteQueued = false;
  let lastTopTempWriteAt = 0;
  let cachedStatusTopEmojiEntries = [];
  let cachedStatusTopEmojiResolvedViaAppSync = false;

  const defaultTopAmounts = {
    emoji: 10,
    channel: 5,
    reacts: 3,
    member: 5
  };
  const normalizeTopAmountValue = (value, fallback) => {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(1, Math.min(100, parsed));
  };
  const readTopAmounts = () => {
    const raw = typeof config.getTopAmounts === 'function'
      ? config.getTopAmounts()
      : config.topAmounts;
    return {
      emoji: normalizeTopAmountValue(raw?.emoji, defaultTopAmounts.emoji),
      channel: normalizeTopAmountValue(raw?.channel, defaultTopAmounts.channel),
      reacts: normalizeTopAmountValue(raw?.reacts, defaultTopAmounts.reacts),
      member: normalizeTopAmountValue(raw?.member, defaultTopAmounts.member)
    };
  };
  const readCompactMode = () => Boolean(
    typeof config.getCompactMode === 'function'
      ? config.getCompactMode()
      : config.compactMode
  );
  const getStatusTopEmojiLimit = (minimum = 20) => {
    const dynamic = Number(readTopAmounts().emoji || 0);
    return Math.max(minimum, dynamic);
  };
  const getStatusTopLocationEntries = () => getTopPostedLocations(runningStats, Math.max(10, Number(readTopAmounts().channel || 0)));
  const getStatusTopReactedEntries = () => getTopReactedMessages(runningStats, Math.max(10, Number(readTopAmounts().reacts || 0)));

  const writeTopSnapshots = async (guildId, force = false) => {
    const now = Date.now();
    if (!force && now - lastTopTempWriteAt < 1500) {
      topTempWriteQueued = true;
      return;
    }

    if (topTempWriteInFlight) {
      topTempWriteQueued = true;
      return;
    }

    topTempWriteInFlight = true;
    topTempWriteQueued = false;
    try {
      let resolvedTopEmojis = [];
      if (cachedStatusTopEmojiResolvedViaAppSync && Array.isArray(cachedStatusTopEmojiEntries)) {
        resolvedTopEmojis = cachedStatusTopEmojiEntries.slice(0, 100);
      } else {
        try {
          const existingRaw = await fs.readFile(topEmojiPath, 'utf8');
          const existingParsed = JSON.parse(existingRaw);
          if (Array.isArray(existingParsed?.emojis) && existingParsed.emojis.length) {
            resolvedTopEmojis = existingParsed.emojis.slice(0, 100);
          } else if (Array.isArray(existingParsed?.topEmojisResolved) && existingParsed.topEmojisResolved.length) {
            resolvedTopEmojis = existingParsed.topEmojisResolved.slice(0, 100);
          } else if (Array.isArray(existingParsed?.topEmojis) && existingParsed.topEmojis.length) {
            resolvedTopEmojis = existingParsed.topEmojis.slice(0, 100);
          }
        } catch {
        }
      }

      const payload = buildTopTempSnapshotPayload(runningStats, guildId, {
        resolvedTopEmojis
      });
      await Promise.all([
        writeJsonAtomic(topEmojiPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          emojis: payload.emojis,
          topEmojis: payload.topEmojis
        }),
        writeJsonAtomic(topChannelsPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          topLocations: payload.topLocations
        }),
        writeJsonAtomic(topReactedPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          topReactedMessages: payload.topReactedMessages
        })
      ]);
      lastTopTempWriteAt = Date.now();
    } catch {
    } finally {
      topTempWriteInFlight = false;
      if (topTempWriteQueued) {
        void writeTopSnapshots(guildId, false);
      }
    }
  };

  const setActiveScanLocation = (kind, location) => {
    const label = location
      ? `${location.name || `${kind}-${location.id}`} (${location.id})`
      : 'n/a';
    activeScanLocation = `${kind}:${label}`;
  };

  const getConsoleProgressIntervalMs = () => {
    const currentRps = Math.max(0.1, Number(requestPacer?.getRequestsPerSecond?.() || baselineConsoleRps));
    const scaled = Math.round(baseConsoleProgressIntervalMs * (baselineConsoleRps / currentRps));
    return Math.max(1000, Math.min(baseConsoleProgressIntervalMs, scaled));
  };

  const maybeLogConsoleProgress = (phase = 'Running', force = false) => {
    if (cancellationRequested) {
      return;
    }

    const now = Date.now();
    maybeAdaptiveSpeedTune(false);
    const currentConsoleProgressIntervalMs = getConsoleProgressIntervalMs();
    if (!force && (now - lastConsoleProgressAt) < currentConsoleProgressIntervalMs) {
      return;
    }

    if (!outputFolderSizeInFlight && (force || (now - outputFolderSizeLastRefreshAt) >= currentConsoleProgressIntervalMs)) {
      outputFolderSizeInFlight = true;
      outputFolderSizeLastRefreshAt = now;
      void calculateDirectorySizeBytes(outputFolderPath)
        .then((sizeBytes) => {
          outputFolderSizeBytes = Math.max(0, Number(sizeBytes || 0));
          outputFolderSizeKnown = true;
        })
        .catch(() => {
        })
        .finally(() => {
          outputFolderSizeInFlight = false;
        });
    }

    const totalMessages = Number(runningStats.historyMessagesScanned || 0) + Number(runningStats.liveMessagesApplied || 0);
    const deltaMessages = Math.max(0, totalMessages - lastConsoleTotalMessages);
    const channelsTotal = historyBackfillChannelsTotal > 0
      ? historyBackfillChannelsTotal
      : (allChannels.length || 0);
    const outputFolderLabel = outputFolderSizeKnown ? formatBytes(outputFolderSizeBytes) : 'calculating...';
    const pressure = readRateLimitPressure();
    const pressurePct = Number(pressure.rateLimitPressurePct || 0);
    const pressureLevel = pressurePct >= 20 ? 'high' : pressurePct >= 10 ? 'moderate' : 'low';
    const combinedRequestsPerMinute = Number(pressure.recentRequests || 0);
    const combinedRequestsPerSecond = combinedRequestsPerMinute / 60;
    const scanTargetRps = Number(requestPacer.getRequestsPerSecond() || 0);
    console.log(
      `[scan] ${phase} | channels ${channelsDone}/${channelsTotal} | current ${activeScanLocation} | ` +
      `messages ${totalMessages} (+${deltaMessages}) | liveQueue ${liveCaptureState.queue.size} | ` +
      `apiLoad ${pressureLevel} (${pressurePct.toFixed(1)}%) | ` +
      `apiCalls ${formatLocalizedDecimal(combinedRequestsPerSecond, 1)}/s (${formatGroupedNumber(combinedRequestsPerMinute)}/min), target ${formatLocalizedDecimal(scanTargetRps, 0)}/s | ` +
      `logInterval ${(currentConsoleProgressIntervalMs / 1000).toFixed(1)}s | outputDir ${outputFolderLabel}`
    );

    lastConsoleProgressAt = now;
    lastConsoleTotalMessages = totalMessages;
  };

  const clampPercent = (value) => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return 0;
    }
    return Math.max(0, Math.min(100, numeric));
  };

  const setHistoryBackfillLocation = (kind, location) => {
    const locationId = String(location?.id || '').trim();
    if (!locationId) {
      return;
    }

    const reference = locationById.get(locationId) || {};
    const checkpoint = store.getCheckpoint(locationId) || {};
    const createdAtMs = Math.max(
      0,
      Number(location?.createdTimestamp || reference.createdTimestamp || snowflakeToTimestampMs(locationId) || Date.now())
    );

    const checkpointNewestTs = checkpoint.newestSeenId ? snowflakeToTimestampMs(checkpoint.newestSeenId) : null;
    const newestBoundaryTs = Math.max(createdAtMs + 1, Number(checkpointNewestTs || Date.now()));
    const checkpointCursorTs = checkpoint.resumeBeforeId ? snowflakeToTimestampMs(checkpoint.resumeBeforeId) : null;
    const cursorTs = Math.max(createdAtMs, Number(checkpointCursorTs || newestBoundaryTs));

    historyBackfillLocation = {
      kind,
      id: locationId,
      name: String(location?.name || reference.name || `${kind}-${locationId}`),
      createdAtMs,
      newestBoundaryTs,
      cursorTs,
      completed: Boolean(checkpoint.completed)
    };
  };

  const updateHistoryBackfillProgress = (progress = {}) => {
    if (!historyBackfillLocation) {
      return;
    }

    if (progress?.resumeBeforeId) {
      const nextCursorTs = snowflakeToTimestampMs(progress.resumeBeforeId);
      historyBackfillLocation.cursorTs = Math.max(historyBackfillLocation.createdAtMs, Number(nextCursorTs || historyBackfillLocation.cursorTs));
    }
  };

  const markHistoryBackfillLocationCompleted = (locationId) => {
    const normalizedId = String(locationId || '').trim();
    if (!historyBackfillLocation || !normalizedId || historyBackfillLocation.id !== normalizedId) {
      return;
    }
    historyBackfillLocation.completed = true;
  };

  const getHistoryBackfillCoveragePercent = () => {
    if (!historyBackfillLocation) {
      return null;
    }

    if (historyBackfillLocation.completed) {
      return 100;
    }

    const denominator = Number(historyBackfillLocation.newestBoundaryTs || 0) - Number(historyBackfillLocation.createdAtMs || 0);
    if (!Number.isFinite(denominator) || denominator <= 0) {
      return null;
    }

    const numerator = Number(historyBackfillLocation.newestBoundaryTs || 0) - Number(historyBackfillLocation.cursorTs || historyBackfillLocation.newestBoundaryTs || 0);
    return clampPercent((numerator / denominator) * 100);
  };

  const formatHistoryBackfillPhase = () => {
    if (!historyBackfillLocation?.id) {
      return 'History Backfill';
    }

    const coverage = getHistoryBackfillCoveragePercent();
    const coverageLabel = Number.isFinite(Number(coverage))
      ? String(Math.round(Number(coverage)))
      : '0';
    return `History Backfill - <#${historyBackfillLocation.id}> (History ${coverageLabel}%)`;
  };

  const touchStatusPayloadTimestamp = (payload = {}) => {
    const content = String(payload.content || '');
    const epoch = Math.floor(Date.now() / 1000);
    const nextStamp = `_Last updated: <t:${epoch}:F> | <t:${epoch}:R>_`;
    const lines = content
      .split('\n')
      .filter((line) => !/^_Last updated: .*_$/.test(String(line || '').trim()));

    const stamped = lines.length
      ? `${lines.join('\n')}\n${nextStamp}`
      : nextStamp;
    return {
      ...payload,
      content: stamped
    };
  };

  const updateStatus = async (statusReporter, payload, force = false) => {
    latestStatusPayload = payload;
    await statusReporter.update(payload, force);
  };

  const buildScopedStatusContent = (params = {}) => buildStatusContent({
    ...params,
    liveMessagesApproximate: params.liveMessagesApproximate != null
      ? Boolean(params.liveMessagesApproximate)
      : Boolean(
        liveCaptureState.initialLiveMessagesApproximate &&
        (liveCaptureState.uncertaintyLocationIds?.size || 0) > 0
      ),
    maxDynamicRps: Number(config.maxDynamicRps || 40),
    forceCompactMode: readCompactMode(),
    topCustomEmojiOnly: Boolean(
      typeof config.getTopCustomEmojiOnly === 'function'
        ? config.getTopCustomEmojiOnly()
        : config.topCustomEmojiOnly
    ),
    topAmounts: readTopAmounts(),
    topIgnoredIds,
    threadsTotal: params.threadsTotal != null ? Number(params.threadsTotal) : (() => {
      let total = 0;
      for (const threads of threadMap.values()) {
        for (const thread of threads.values()) {
          if (ignoredIds.has(thread.id) || ignoredIds.has(thread.parentId)) {
            continue;
          }
          total += 1;
        }
      }
      return total;
    })(),
    scopeCreatedAtMs: onlyChannelId
      ? Number(scopeChannelCreatedAtMs || locationById.get(onlyChannelId)?.createdTimestamp || 0)
      : null
  });

  const startStatusHeartbeat = (statusReporter) => {
    if (!statusReporter?.enabled) {
      return;
    }

    if (statusHeartbeatInterval) {
      clearInterval(statusHeartbeatInterval);
      statusHeartbeatInterval = null;
    }

    statusHeartbeatInterval = setInterval(async () => {
      if (statusHeartbeatInFlight || !latestStatusPayload || !statusReporter.messageId) {
        return;
      }

      statusHeartbeatInFlight = true;
      try {
        const payload = touchStatusPayloadTimestamp(latestStatusPayload);
        latestStatusPayload = payload;
        await statusReporter.update(payload, false);
      } catch {
      } finally {
        statusHeartbeatInFlight = false;
      }
    }, 1000);
  };

  const stopStatusHeartbeat = () => {
    if (statusHeartbeatInterval) {
      clearInterval(statusHeartbeatInterval);
      statusHeartbeatInterval = null;
    }
  };
  const scanCommandName = '/scan';
  const maxDynamicRps = Math.max(1, Number(config.maxDynamicRps || 40));
  const enableInternalRateCommand = config.enableInternalRateCommand !== false;
  const onMessageCreate = (message) => {
    if (cancellationRequested) {
      return;
    }

    enqueueLiveMessage(liveCaptureState, message);
    if (typeof config.onLiveRecordObserved === 'function') {
      const liveRecord = {
        id: String(message?.id || '').trim() || null,
        channelId: String(message?.channelId || '').trim() || null,
        parentId: String(message?.channel?.parentId || '').trim() || null,
        lastMessageIds: message?.id ? [String(message.id)] : [],
        totalNewMessages: 1
      };
      if (liveRecord.channelId) {
        Promise.resolve(config.onLiveRecordObserved(liveRecord)).catch(() => {
        });
      }
    }

    const persisted = createLiveMessageRecord(message, {
      includeContent: config.includeContent
    });
    persisted.source = 'live-listener';
    store.queueMessage(persisted);
    store.touchRunUpdatedAt();

    if (message.guildId !== config.guildId || !message.content || message.author?.bot) {
      return;
    }

    if (!enableInternalRateCommand) {
      return;
    }

    const content = message.content.trim();
    const lower = content.toLowerCase();
    const parts = content.split(/\s+/g).filter(Boolean);
    const commandLower = scanCommandName.toLowerCase();

    if (parts[0]?.toLowerCase() !== commandLower || parts[1]?.toLowerCase() !== 'set' || parts[2]?.toLowerCase() !== 'rate') {
      return;
    }

    const memberPerms = message.member?.permissions;
    const isMod = Boolean(
      memberPerms?.has(PermissionsBitField.Flags.ManageGuild) ||
      memberPerms?.has(PermissionsBitField.Flags.Administrator)
    );

    if (!isMod) {
      void message.reply('You need Manage Guild or Administrator permission to change scan speed.');
      return;
    }

    if (parts.length < 4) {
      void message.reply(`Usage: \`${scanCommandName} set rate rps:<1-${maxDynamicRps}>\``);
      return;
    }

    const requestedRps = Number(parts[3]);
    if (!Number.isFinite(requestedRps) || requestedRps < 1 || requestedRps > maxDynamicRps) {
      void message.reply(`Invalid speed. Use a value between 1 and ${maxDynamicRps}.`);
      return;
    }

    const changed = requestPacer.setRequestsPerSecond(requestedRps);
    if (!changed) {
      void message.reply('Failed to update scan speed.');
      return;
    }

    void message.reply(`Scan speed updated to ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec (max ${maxDynamicRps}).`);
  };

  const removeAccountedRecord = (entry) => {
    if (!entry?.record) {
      return;
    }

    decrementReportTargetFromRecord(entry.record, channelsReport);
    removeArtifactAnalysisFromStats(
      runningStats,
      entry.record.artifactAnalysis || {},
      entry.source === 'live' ? 'live' : 'history',
      entry.record.reactions || null
    );
    updateTopLocationStats(runningStats, {
      locationId: entry.record.channelId,
      name: entry.record.channelName,
      parentId: entry.record.parentId || null,
      parentName: entry.record.parentName || null,
      isThread: Boolean(entry.record.isThread),
      messageDelta: -1,
      emojiDelta: -Number(entry.record.artifactAnalysis?.emojiCount || 0)
    });
    updateTopReactedMessages(runningStats, {
      messageId: entry.record.id,
      reactionCount: 0
    });
    decrementCheckpointFromRecord(store, entry.record);
    store.touchRunUpdatedAt();
    void store.saveStateQueued();
  };

  const onMessageDelete = (message) => {
    if (cancellationRequested) {
      return;
    }

    if (message?.guildId !== config.guildId) {
      return;
    }

    const messageId = String(message?.id || '').trim();
    if (!messageId) {
      return;
    }

    const pending = pruneLiveCaptureByMessageId(liveCaptureState, messageId);
    if (pending) {
      store.queueMessage({
        recordType: 'message-delete',
        at: new Date().toISOString(),
        id: pending.id,
        channelId: pending.channelId,
        parentId: pending.parentId || null,
        source: 'live-queue'
      });
    }

    const accounted = messageAccounting.get(messageId);
    if (accounted) {
      removeAccountedRecord(accounted);
      messageAccounting.delete(messageId);
      store.queueMessage({
        recordType: 'message-delete',
        at: new Date().toISOString(),
        id: messageId,
        channelId: accounted.record.channelId,
        parentId: accounted.record.parentId || null,
        source: accounted.source
      });
    }
  };

  const removeAccountedByLocation = (locationId) => {
    const normalized = String(locationId || '').trim();
    if (!normalized) {
      return;
    }

    for (const [messageId, entry] of messageAccounting.entries()) {
      if (entry.record.channelId === normalized || entry.record.parentId === normalized) {
        removeAccountedRecord(entry);
        messageAccounting.delete(messageId);
      }
    }
  };

  const onChannelCreate = (channel) => {
    if (!channel || channel.guildId !== config.guildId || channel.isThread?.()) {
      return;
    }
    if (!isScannableParentChannel(channel)) {
      return;
    }
    if (allChannels.some((item) => item.id === channel.id)) {
      return;
    }
    allChannels.push(channel);
    const channelId = String(channel.id || '').trim();
    const parentId = String(channel.parentId || '').trim();
    const inScope = onlyChannelId
      ? (channelId === onlyChannelId || parentId === onlyChannelId)
      : (!ignoredIds.has(channelId) && !ignoredIds.has(parentId));
    if (inScope) {
      historyBackfillChannelsTotal += 1;
      liveCaptureState.updatedLocationIds.add(channelId);
    }
  };

  const onChannelDelete = (channel) => {
    if (!channel || channel.guildId !== config.guildId || channel.isThread?.()) {
      return;
    }

    const channelId = String(channel.id || '');
    deletedLocationIds.add(channelId);
    pruneLiveCaptureByLocation(liveCaptureState, channelId);
    removeAccountedByLocation(channelId);

    const removedThreadIds = [...(threadMap.get(channelId)?.keys?.() || [])].map((id) => String(id));
    const parentId = String(channel.parentId || '').trim();
    const inScope = onlyChannelId
      ? (channelId === onlyChannelId || parentId === onlyChannelId)
      : (!ignoredIds.has(channelId) && !ignoredIds.has(parentId));
    if (inScope) {
      historyBackfillChannelsTotal = Math.max(0, historyBackfillChannelsTotal - 1);
    }
    allChannels = allChannels.filter((item) => item.id !== channelId);
    historyBackfillQueue = historyBackfillQueue.filter((item) => item.id !== channelId);
    threadMap.delete(channelId);
    channelsReport = channelsReport
      .filter((item) => item.id !== channelId)
      .map((item) => ({
        ...item,
        threads: (item.threads || []).filter((thread) => thread.parentId !== channelId)
      }));
    liveCaptureState.updatedLocationIds.delete(channelId);
    for (const threadId of removedThreadIds) {
      liveCaptureState.updatedLocationIds.delete(threadId);
      store.removeCheckpoint(threadId);
    }
    store.removeCheckpoint(channelId);
    void removeLocationStorage(store.messagesRootPath, { channelId }, { removeParentTree: true }).catch(() => {});

    store.touchRunUpdatedAt();
    void store.saveStateQueued();
  };

  const onThreadCreate = (thread) => {
    if (!thread || thread.guildId !== config.guildId || !thread.parentId) {
      return;
    }

    if (!threadMap.has(thread.parentId)) {
      threadMap.set(thread.parentId, new Map());
    }
    threadMap.get(thread.parentId).set(thread.id, thread);
    const threadId = String(thread.id || '').trim();
    const parentId = String(thread.parentId || '').trim();
    const inScope = onlyChannelId
      ? (threadId === onlyChannelId || parentId === onlyChannelId)
      : (!ignoredIds.has(threadId) && !ignoredIds.has(parentId));
    if (inScope) {
      liveCaptureState.updatedLocationIds.add(threadId);
    }
  };

  const onThreadDelete = (thread) => {
    if (!thread || thread.guildId !== config.guildId) {
      return;
    }

    const threadId = String(thread.id || '');
    deletedLocationIds.add(threadId);
    pruneLiveCaptureByLocation(liveCaptureState, threadId);
    removeAccountedByLocation(threadId);
    historyBackfillQueue = historyBackfillQueue.filter((item) => item.id !== threadId);
    liveCaptureState.updatedLocationIds.delete(threadId);

    if (thread.parentId && threadMap.has(thread.parentId)) {
      threadMap.get(thread.parentId).delete(threadId);
    }

    for (const channel of channelsReport) {
      channel.threads = (channel.threads || []).filter((item) => item.id !== threadId);
    }
    store.removeCheckpoint(threadId);
    void removeLocationStorage(store.messagesRootPath, {
      channelId: threadId,
      parentId: thread.parentId || null
    }).catch(() => {});

    store.touchRunUpdatedAt();
    void store.saveStateQueued();
  };

  const requestPacer = new RequestPacer({
    minIntervalMs: config.requestIntervalMs,
    retryBufferMs: config.retryBufferMs
  });

  const statusRequestPacer = new RequestPacer({
    minIntervalMs: Math.max(250, Number(config.requestIntervalMs || 80)),
    retryBufferMs: config.retryBufferMs
  });

  let lastAutoThrottleDownAt = 0;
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
  let lastAdaptiveSpeedTuneAt = 0;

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
    if (cancellationRequested || !adaptiveSpeedEnabled) {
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
    console.log(
      `[scan][adaptive-speed] ${reason} -> ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec ` +
      `(pressure=${pressurePct.toFixed(1)}%, recentRequests=${recentRequests}, recent429=${recentRateLimitEvents}, recentTimeouts=${recentTimeoutEvents}, ` +
      `429Pressure=${rateLimitPressurePct.toFixed(1)}%, timeoutPressure=${timeoutPressurePct.toFixed(1)}%)`
    );
  };

  const maybeAutoThrottleDown = () => {
    if (cancellationRequested || !autoThrottleEnabled) {
      return;
    }

    const now = Date.now();
    if ((now - lastAutoThrottleDownAt) < autoThrottleCooldownMs) {
      return;
    }

    const {
      recentRequests,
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
    console.log(
      `[scan][auto-throttle] Reducing request rate to ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec ` +
      `(recent 429/rest events: ${recentRateLimitEvents}, recent timeouts: ${recentTimeoutEvents} in last minute).`
    );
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

    if (cancellationRequested) {
      return;
    }

    maybeAutoThrottleDown();
    maybeAdaptiveSpeedTune(true);

    if (source !== 'rest') {
      console.warn(
        `[scan][${source}-rate-limit] status=${safeEvent.status} retryAfter=${safeEvent.retryAfterMs}ms ` +
        `attempt=${safeEvent.attempt}/${safeEvent.maxRetries} message=${safeEvent.message}`
      );
      return;
    }

    if (!recordRateLimitEvent.restLogState) {
      recordRateLimitEvent.restLogState = {
        lastLoggedAt: 0,
        countSinceLastLog: 0,
        totalRetryAfterMs: 0,
        maxRetryAfterMs: 0
      };
    }

    const state = recordRateLimitEvent.restLogState;
    state.countSinceLastLog += 1;
    state.totalRetryAfterMs += Number(safeEvent.retryAfterMs || 0);
    state.maxRetryAfterMs = Math.max(state.maxRetryAfterMs, Number(safeEvent.retryAfterMs || 0));

    const now = Date.now();
    const logIntervalMs = 15_000;
    if (now - state.lastLoggedAt >= logIntervalMs) {
      const count = Math.max(1, Number(state.countSinceLastLog || 0));
      const avgRetryAfterMs = Math.round((state.totalRetryAfterMs || 0) / count);
      const severity = avgRetryAfterMs >= 8000 ? 'high' : avgRetryAfterMs >= 4000 ? 'moderate' : 'low';
      console.log(
        `[scan][api-backoff] Discord requested temporary slowing: ${count} event(s), avg wait ${avgRetryAfterMs}ms, max wait ${state.maxRetryAfterMs}ms ` +
        `(last 15s, load=${severity}, scan continues normally)`
      );
      state.lastLoggedAt = now;
      state.countSinceLastLog = 0;
      state.totalRetryAfterMs = 0;
      state.maxRetryAfterMs = 0;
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

    if (cancellationRequested) {
      return;
    }

    maybeAutoThrottleDown();
    maybeAdaptiveSpeedTune(true);

    if (!recordRequestTimeoutEvent.logState) {
      recordRequestTimeoutEvent.logState = {
        lastLoggedAt: 0,
        countSinceLastLog: 0,
        maxTimeoutMs: 0,
        lastLabel: null
      };
    }

    const state = recordRequestTimeoutEvent.logState;
    state.countSinceLastLog += 1;
    state.maxTimeoutMs = Math.max(state.maxTimeoutMs, Number(safeEvent.timeoutMs || 0));
    state.lastLabel = safeEvent.requestLabel;

    const now = Date.now();
    const logIntervalMs = 15_000;
    const isFinalAttempt = safeEvent.maxRetries > 0 && safeEvent.attempt >= safeEvent.maxRetries;
    if (isFinalAttempt || now - state.lastLoggedAt >= logIntervalMs) {
      console.warn(
        `[scan][request-timeout] ${state.countSinceLastLog} timeout event(s) in last 15s, max timeout ${state.maxTimeoutMs}ms, ` +
        `last=${state.lastLabel || 'request'} (scan retries ${safeEvent.timeoutRetriesPerRequest}x before marking location)`
      );
      state.lastLoggedAt = now;
      state.countSinceLastLog = 0;
      state.maxTimeoutMs = 0;
      state.lastLabel = null;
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

  if (typeof config.onRequestPacerReady === 'function') {
    config.onRequestPacerReady(requestPacer);
  }

  client.rest.on('rateLimited', (rateLimitInfo) => {
    requestPacer.stats.eventCount += 1;
    if (typeof requestPacer.markRateLimit === 'function') {
      requestPacer.markRateLimit();
    }
    const timeoutMs = Number(rateLimitInfo?.timeToReset || 0);
    if (timeoutMs > 0) {
      const nextAt = Date.now() + timeoutMs + requestPacer.retryBufferMs;
      if (nextAt > requestPacer.nextAllowedAt) {
        requestPacer.nextAllowedAt = nextAt;
      }
    }

    recordRateLimitEvent({
      at: new Date().toISOString(),
      timeoutMs,
      global: Boolean(rateLimitInfo?.global),
      limit: Number(rateLimitInfo?.limit || 0),
      method: rateLimitInfo?.method || null,
      route: rateLimitInfo?.route || null,
      message: 'Discord REST rateLimited event'
    }, 'rest');
  });

  try {
    if (ownsClient) {
      await client.login(config.token);
    }

    const scanOptions = {
      includeContent: config.includeContent,
      maxRetriesPerRequest: config.maxRetriesPerRequest,
      requestOperationTimeoutMs: Math.max(1_000, Number(config.requestOperationTimeoutMs || 20_000)),
      timeoutRetriesPerRequest: Math.max(0, Number(config.timeoutRetriesPerRequest || 1)),
      shouldCancel: () => shouldCancelScan(),
      ignoredIds,
      shouldSkipLocation: (locationId, parentId) => (
        (onlyChannelId
          ? (String(locationId || '') !== onlyChannelId && String(parentId || '') !== onlyChannelId)
          : false) ||
        (!onlyChannelId && ignoredIds.has(locationId)) ||
        (!onlyChannelId && ignoredIds.has(parentId)) ||
        deletedLocationIds.has(String(locationId || '')) ||
        deletedLocationIds.has(String(parentId || ''))
      ),
      store,
      onPostScanGapClosed: config.onPostScanGapClosed,
      messagesRootPath: config.messagesRootPath,
      onRateLimit: (event) => recordRateLimitEvent(event, 'scan'),
      onRequestTimeout: (event) => recordRequestTimeoutEvent(event, 'scan'),
      batchProgressTimeoutMs: Math.max(200, Number(config.historyBatchProgressTimeoutMs || 1500)),
      onMessageScanned: (message) => {
        setActiveScanLocation(message.channel?.isThread?.() ? 'thread' : 'channel', {
          id: message.channelId,
          name: message.channel?.name || null
        });
        const analysis = analyzeMessageArtifacts(message);
        const reactions = extractMessageReactions(message);
        applyArtifactAnalysisToStats(runningStats, analysis, 'history', reactions);
        enqueueEmojiAssetSizeResolutionFromArtifacts(analysis, reactions);
        updateTopLocationStats(runningStats, {
          locationId: message.channelId,
          name: message.channel?.name || null,
          parentId: message.channel?.parentId || null,
          parentName: message.channel?.parent?.name || null,
          isThread: Boolean(message.channel?.isThread?.()),
          messageDelta: 1,
          emojiDelta: Number(analysis.emojiCount || 0),
          gifDelta: Number(analysis.gifCount || 0)
        });
        updateTopReactedMessages(runningStats, {
          messageId: message.id,
          messageUrl: buildMessageUrl(message.guildId, message.channelId, message.id),
          channelId: message.channelId,
          channelName: message.channel?.name || null,
          parentId: message.channel?.parentId || null,
          parentName: message.channel?.parent?.name || null,
          isThread: Boolean(message.channel?.isThread?.()),
          reactionCount: reactions.totalReactions
        });

        const persisted = createLiveMessageRecord(message, {
          includeContent: config.includeContent
        });
        runningStats.totalEstimatedBytes += Number(persisted.estimatedBytes || 0);
        persisted.source = 'history';
        messageAccounting.set(persisted.id, {
          source: 'history',
          record: persisted
        });
        store.queueMessage(persisted);
        store.touchRunUpdatedAt();
        void writeTopSnapshots(message.guildId, false);
        maybeLogConsoleProgress(formatHistoryBackfillPhase());
      },
      onScanLocationChange: (kind, location) => {
        setActiveScanLocation(kind, location);
        setHistoryBackfillLocation(kind, location);
        maybeLogConsoleProgress(formatHistoryBackfillPhase());
      }
    };

    if (store.getState().interrupted) {
      globalErrors.push('Previous run was interrupted. Resuming from checkpoints.');
    }

    console.log('[scan][init] Fetching guild metadata...');
    const guild = await executeWithRateLimitRetry(
      () => client.guilds.fetch(config.guildId),
      requestPacer,
      scanOptions
    );
    const guildCreatedAtMs = Number(guild?.createdTimestamp || 0);

    console.log('[scan][init] Fetching guild channel cache...');
    await executeWithRateLimitRetry(
      () => guild.channels.fetch(),
      requestPacer,
      scanOptions
    );

    if (onlyChannelId) {
      const cachedScoped = guild.channels?.cache?.get(onlyChannelId) || null;
      if (cachedScoped?.createdTimestamp) {
        scopeChannelCreatedAtMs = Number(cachedScoped.createdTimestamp || 0);
      }
    }

    console.log('[scan][init] Preparing status reporter...');
    const statusReporter = createStatusReporter({
      client,
      guildId: guild.id,
      channelId: config.statusChannelId,
      requestPacer: statusRequestPacer,
      scanOptions: {
        ...scanOptions,
        onRateLimit: (event) => recordRateLimitEvent(event, 'status')
      },
      startedAt: startedAtMs,
      updateIntervalMs: config.statusUpdateIntervalMs,
      onMessageRefChanged: async (status) => {
        if (typeof config.onStatusMessageRefChanged === 'function') {
          try {
            await config.onStatusMessageRefChanged({
              guildId: guild.id,
              channelId: status.channelId,
              messageId: status.messageId,
              messageUrl: status.messageUrl
            });
          } catch {
          }
        }
      }
    });

    if (typeof config.onStatusReporterReady === 'function') {
      config.onStatusReporterReady(statusReporter);
    }

    const applicationEmojiSyncer = createApplicationEmojiSyncer({
      client,
      requestPacer,
      scanOptions,
      globalErrors,
      enabled: config.syncTop20ApplicationEmojis !== false,
      maxManagedEmojis: config.appEmojiPoolLimit,
      token: config.token,
      loadPersistedState: () => {
        if (typeof store.getEmojiSyncState === 'function') {
          return store.getEmojiSyncState();
        }

        return store.getState()?.emojiSync || {};
      },
      persistState: async (nextState = {}) => {
        if (typeof store.setEmojiSyncState === 'function') {
          store.setEmojiSyncState(nextState);
        } else {
          store.getState().emojiSync = {
            ...(store.getState().emojiSync || {}),
            ...nextState,
            updatedAt: new Date().toISOString()
          };
          store.touchRunUpdatedAt();
        }
        await store.saveStateQueued();
      }
    });

    const oneTimeEmojiRebuildMarker = path.join(path.dirname(config.outputPath), '.emoji-rebuild-once');
    const runOneTimeEmojiRebuildIfRequested = async () => {
      let shouldRunOneTimeEmojiRebuild = false;
      try {
        await fs.access(oneTimeEmojiRebuildMarker);
        shouldRunOneTimeEmojiRebuild = true;
      } catch {
        shouldRunOneTimeEmojiRebuild = false;
      }

      if (!shouldRunOneTimeEmojiRebuild) {
        return;
      }

      const seedEntries = await readTopEmojiSeedFromOutput(config.outputPath, 100);
      console.log(`[scan][emoji-rebuild] One-time rebuild requested. Purging app emojis and reseeding from ${seedEntries.length} prior top-emoji entries.`);
      const rebuildResult = await applicationEmojiSyncer.rebuildFromEntries(seedEntries);
      if (rebuildResult?.applied) {
        console.log(`[scan][emoji-rebuild] One-time rebuild completed. Managed app emojis now: ${rebuildResult.rebuiltCount}.`);
        try {
          await fs.unlink(oneTimeEmojiRebuildMarker);
          console.log('[scan][emoji-rebuild] Marker removed; rebuild will not run on subsequent restarts.');
        } catch (error) {
          console.warn(`[scan][emoji-rebuild] Rebuild succeeded but failed to remove marker: ${error.message}`);
        }
      } else {
        console.warn('[scan][emoji-rebuild] Rebuild could not run successfully; marker retained for next restart.');
      }
    };

    const prepareTopEmojiEntries = async (options = {}) => {
      const limit = Math.max(1, Math.min(100, Number(options.limit || getStatusTopEmojiLimit(20))));
      const skipApplicationSync = Boolean(options.skipApplicationSync);
      const emojiResolveTimeoutMs = Math.max(1_500, Number(config.historyTopEmojiResolveTimeoutMs || 4_000));
      const resolvedTop20 = resolveTopEmojiEntries(runningStats, {
        client,
        guildId: guild.id,
        canUseExternalEmojis: statusReporter.canUseExternalEmojis,
        limit
      });
      if (skipApplicationSync) {
        return resolvedTop20;
      }
      const topPoolEntries = getTopEmojis(runningStats, Math.max(1, Number(config.appEmojiPoolLimit || 100)));
      const syncTimedOut = Symbol('emojiResolveTimeout');
      const syncOutcome = await Promise.race([
        applicationEmojiSyncer.resolve(resolvedTop20, {
          topPoolEntries,
          forceReconcile: Boolean(options.forceReconcile)
        }),
        sleep(emojiResolveTimeoutMs).then(() => syncTimedOut)
      ]);

      if (syncOutcome === syncTimedOut) {
        throw new Error(`Top emoji resolve timed out after ${emojiResolveTimeoutMs}ms`);
      }

      return syncOutcome;
    };

    const readTopCustomEmojiOnly = () => Boolean(
      typeof config.getTopCustomEmojiOnly === 'function'
        ? config.getTopCustomEmojiOnly()
        : config.topCustomEmojiOnly
    );
    const buildVisibleTopEmojiSignature = () => {
      const dynamicTopEmojiAmount = Math.max(1, Number(readTopAmounts().emoji || 0));
      const statusTopEmojiLimit = getStatusTopEmojiLimit(20);
      const customEmojiOnly = readTopCustomEmojiOnly();
      const rawTopEntries = getTopEmojis(runningStats, statusTopEmojiLimit);
      const visibleEntries = (customEmojiOnly
        ? rawTopEntries.filter((entry) => Boolean(entry?.isCustom))
        : rawTopEntries)
        .slice(0, dynamicTopEmojiAmount);

      const entrySignature = visibleEntries
        .map((entry) => `${String(entry?.emoji || '')}:${Number(entry?.count || 0)}`)
        .join('|');

      return `${statusTopEmojiLimit}|${dynamicTopEmojiAmount}|${customEmojiOnly ? 1 : 0}|${entrySignature}`;
    };

    cachedStatusTopEmojiEntries = getTopEmojis(runningStats, getStatusTopEmojiLimit(20));
    let cachedStatusTopEmojiSignature = buildVisibleTopEmojiSignature();
    cachedStatusTopEmojiResolvedViaAppSync = false;
    let lastStatusTopEmojiAppSyncAt = 0;
    let statusTopEmojiUpdateTick = 0;
    const statusTopEmojiAppSyncIntervalMs = Math.max(
      5_000,
      Number(config.statusTopEmojiAppSyncIntervalMs || 20_000)
    );
    const statusTopEmojiResolveEveryUpdates = Math.max(
      1,
      Math.floor(Number(config.statusTopEmojiResolveEveryUpdates || 2))
    );
    const getCachedStatusTopEmojiEntries = async (options = {}) => {
      const force = Boolean(options.force);
      const nextSignature = buildVisibleTopEmojiSignature();
      const resolveApplicationSync = Boolean(options.resolveApplicationSync || options.forceReconcile);
      const previousCachedEntries = Array.isArray(cachedStatusTopEmojiEntries)
        ? cachedStatusTopEmojiEntries
        : [];
      const previousResolvedViaAppSync = Boolean(cachedStatusTopEmojiResolvedViaAppSync);
      const canReuseCached = !force &&
        Array.isArray(cachedStatusTopEmojiEntries) &&
        cachedStatusTopEmojiSignature === nextSignature &&
        (!resolveApplicationSync || cachedStatusTopEmojiResolvedViaAppSync);
      if (canReuseCached) {
        return cachedStatusTopEmojiEntries;
      }

      try {
        const skipApplicationSync = !resolveApplicationSync;
        cachedStatusTopEmojiEntries = await prepareTopEmojiEntries({
          limit: options.limit,
          forceReconcile: options.forceReconcile,
          skipApplicationSync
        });
        cachedStatusTopEmojiResolvedViaAppSync = !skipApplicationSync;
        if (!skipApplicationSync) {
          lastStatusTopEmojiAppSyncAt = Date.now();
        }
      } catch {
        const freshBase = resolveTopEmojiEntries(runningStats, {
          limit: Math.max(1, Number(options.limit || getStatusTopEmojiLimit(20))),
          client,
          guildId: guild.id,
          canUseExternalEmojis: statusReporter.canUseExternalEmojis
        });

        if (previousCachedEntries.length > 0) {
          const previousByEmoji = new Map(
            previousCachedEntries.map((entry) => [String(entry?.emoji || ''), entry])
          );
          const previousByName = new Map();

          for (const previousEntry of previousCachedEntries) {
            const previousDisplayParsed = parseCustomEmojiToken(previousEntry?.display);
            const previousEmojiParsed = parseCustomEmojiToken(previousEntry?.emoji);
            const previousParsed = previousDisplayParsed || previousEmojiParsed;
            const previousName = normalizeEmojiLookupName(previousParsed?.name || previousEntry?.name);
            if (!previousName) {
              continue;
            }

            if (!previousByName.has(previousName)) {
              previousByName.set(previousName, []);
            }
            previousByName.get(previousName).push(previousEntry);
          }

          cachedStatusTopEmojiEntries = freshBase.map((entry) => {
            const previous = previousByEmoji.get(String(entry?.emoji || ''));
            if (previous) {
              const merged = {
                ...entry,
                status: previous?.status || entry?.status,
                postable: previous?.postable != null ? Boolean(previous.postable) : entry?.postable,
                applicationEmojiId: previous?.applicationEmojiId || entry?.applicationEmojiId,
                applicationEmojiName: previous?.applicationEmojiName || entry?.applicationEmojiName,
                applicationEmojiAnimated: previous?.applicationEmojiAnimated ?? entry?.applicationEmojiAnimated
              };

              return {
                ...merged,
                display: resolvePreferredTopEmojiDisplay(merged)
              };
            }

            const entryParsed = parseCustomEmojiToken(entry?.emoji) || parseCustomEmojiToken(entry?.display);
            const entryName = normalizeEmojiLookupName(entryParsed?.name || entry?.name);
            const nameCandidates = entryName ? (previousByName.get(entryName) || []) : [];

            if (nameCandidates.length > 0) {
              const preferAnimated = entryParsed ? Boolean(entryParsed.animated) : null;
              let chosen = nameCandidates[0];
              if (preferAnimated != null) {
                const animatedMatch = nameCandidates.find((candidate) => {
                  const candidateParsed = parseCustomEmojiToken(candidate?.display) || parseCustomEmojiToken(candidate?.emoji);
                  return candidateParsed ? Boolean(candidateParsed.animated) === preferAnimated : false;
                });
                if (animatedMatch) {
                  chosen = animatedMatch;
                }
              }

              const merged = {
                ...entry,
                status: chosen?.status || entry?.status,
                postable: chosen?.postable != null ? Boolean(chosen.postable) : entry?.postable,
                applicationEmojiId: chosen?.applicationEmojiId || entry?.applicationEmojiId,
                applicationEmojiName: chosen?.applicationEmojiName || entry?.applicationEmojiName,
                applicationEmojiAnimated: chosen?.applicationEmojiAnimated ?? entry?.applicationEmojiAnimated
              };
              return {
                ...merged,
                display: resolvePreferredTopEmojiDisplay(merged)
              };
            }

            return {
              ...entry,
              display: resolvePreferredTopEmojiDisplay(entry)
            };
          });
          cachedStatusTopEmojiResolvedViaAppSync = previousResolvedViaAppSync;
        } else {
          cachedStatusTopEmojiEntries = freshBase;
          cachedStatusTopEmojiResolvedViaAppSync = false;
        }
      }
      cachedStatusTopEmojiSignature = nextSignature;
      return cachedStatusTopEmojiEntries;
    };

    const getStatusTopEmojiEntriesForStatusUpdate = async (options = {}) => {
      const now = Date.now();
      statusTopEmojiUpdateTick += 1;
      const reconcileByCadence = (statusTopEmojiUpdateTick % statusTopEmojiResolveEveryUpdates) === 0;
      const shouldResolveApplicationSync =
        Boolean(options.forceResolveApplicationSync) ||
        !cachedStatusTopEmojiResolvedViaAppSync ||
        ((now - lastStatusTopEmojiAppSyncAt) >= statusTopEmojiAppSyncIntervalMs && reconcileByCadence);

      return getCachedStatusTopEmojiEntries({
        ...options,
        resolveApplicationSync: shouldResolveApplicationSync
      });
    };

    if (typeof config.onTopEmojiRefreshReady === 'function') {
      config.onTopEmojiRefreshReady(async (options = {}) => {
        const limit = Math.max(1, Math.min(100, Number(options.limit || getStatusTopEmojiLimit(20))));
        const ensureTopCoverageCount = Math.max(
          1,
          Math.min(limit, Number(options.ensureTopCoverageCount || limit))
        );
        const customOnly = options.customOnly !== false;
        const existingEntries = await getCachedStatusTopEmojiEntries({
          force: false,
          forceReconcile: false,
          resolveApplicationSync: false,
          limit
        });

        const coverageSlice = (Array.isArray(existingEntries) ? existingEntries : [])
          .filter((entry) => (customOnly ? Boolean(entry?.isCustom) : true))
          .slice(0, ensureTopCoverageCount);

        const missingCustomSync = coverageSlice.some((entry) => {
          if (!entry?.isCustom) {
            return false;
          }
          return String(entry?.status || '') !== 'application-synced';
        });

        const shouldForceReconcile = Boolean(options.forceReconcile) || missingCustomSync;

        await getCachedStatusTopEmojiEntries({
          force: shouldForceReconcile,
          forceReconcile: shouldForceReconcile,
          resolveApplicationSync: shouldForceReconcile,
          limit
        });
        await writeTopSnapshots(guild.id, true);
        return {
          ok: true,
          refreshedAt: new Date().toISOString(),
          limit,
          reconciled: shouldForceReconcile,
          coverageChecked: coverageSlice.length
        };
      });
    }

    if (typeof config.onEmojiStorageResetReady === 'function') {
      config.onEmojiStorageResetReady(async () => {
        return applicationEmojiSyncer.clearStorage();
      });
    }

    if (statusReporter.enabled) {
      try {
        const initialStatusPayload = {
          content: buildScopedStatusContent({
            guildName: guild.name,
            guildCreatedAtMs,
            phase: 'Initializing',
            startedAt: startedAtMs,
            stats: runningStats,
            channelsDone: 0,
            channelsTotal: 0,
            queueSize: liveCaptureState.queue.size,
            liveSentMessages: getLivePendingMessageCount(liveCaptureState),
            targetRps: requestPacer.getRequestsPerSecond(),
            ...readRateLimitPressure(),
            topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate({
              forceResolveApplicationSync: true
            }),
            topLocationEntries: getStatusTopLocationEntries(),
            topReactedMessageEntries: getStatusTopReactedEntries(),
            suppressTopChannels: Boolean(onlyChannelId),
            scopeChannelId: onlyChannelId,
          })
        };

        const persistedStatusMessage =
          typeof config.getPersistedStatusMessage === 'function'
            ? (await config.getPersistedStatusMessage())
            : null;
        const reusableStatus =
          hasHistoricalState &&
          persistedStatusMessage &&
          (!persistedStatusMessage.guildId || persistedStatusMessage.guildId === guild.id) &&
          persistedStatusMessage.channelId === config.statusChannelId
            ? persistedStatusMessage
            : null;

        await statusReporter.init(initialStatusPayload, reusableStatus);
        latestStatusPayload = initialStatusPayload;
        startStatusHeartbeat(statusReporter);

        void writeTopSnapshots(guild.id, true);
      } catch (error) {
        globalErrors.push(`Status message initialization failed: ${error.message}`);
      }
    }

    let initStatusUpdateInFlight = false;
    const updateInitStatusBestEffort = async (content, force = true) => {
      if (!statusReporter?.enabled || !statusReporter?.messageId || initStatusUpdateInFlight) {
        return;
      }

      initStatusUpdateInFlight = true;
      const maxWaitMs = Math.max(500, Number(config.initStatusUpdateTimeoutMs || 1500));
      try {
        await Promise.race([
          updateStatus(statusReporter, { content }, force),
          sleep(maxWaitMs)
        ]);
      } catch {
      } finally {
        initStatusUpdateInFlight = false;
      }
    };

    void runOneTimeEmojiRebuildIfRequested().catch((error) => {
      console.warn(`[scan][emoji-rebuild] Deferred rebuild failed: ${error.message}`);
    });

    const initDiscoveryProgress = {
      active: false,
      channelsDone: 0,
      channelsTotal: 0,
      threadEligibleTotal: 0,
      otherChannels: 0,
      threadsDone: 0,
      threadsTotal: 0
    };

    const updateInitializationPhase = async (phaseLabel, options = {}) => {
      const logToConsole = options.logToConsole !== false;
      if (logToConsole) {
        console.log(`[scan][init] ${phaseLabel}`);
      }
      if (!statusReporter?.enabled || !statusReporter?.messageId) {
        return;
      }

      const threadEstimate = calculateThreadRoughEstimate(threadMap, store);
      const initChannelsDone = initDiscoveryProgress.active
        ? Math.max(0, Number(initDiscoveryProgress.channelsDone || 0))
        : 0;
      const initChannelsTotal = initDiscoveryProgress.active
        ? Math.max(0, Number(initDiscoveryProgress.channelsTotal || 0))
        : (historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length);
      const initThreadsDone = initDiscoveryProgress.active
        ? Math.max(0, Number(initDiscoveryProgress.threadsDone || 0))
        : undefined;
      const initThreadsTotal = initDiscoveryProgress.active
        ? Math.max(0, Number(initDiscoveryProgress.threadsTotal || 0))
        : undefined;
      await updateInitStatusBestEffort(buildScopedStatusContent({
        guildName: guild.name,
        guildCreatedAtMs,
        phase: `Initializing - ${phaseLabel}`,
        startedAt: startedAtMs,
        stats: runningStats,
        channelsDone: initChannelsDone,
        channelsTotal: initChannelsTotal,
        threadsDone: initThreadsDone,
        threadsTotal: initThreadsTotal,
        queueSize: liveCaptureState.queue.size,
        liveSentMessages: getLivePendingMessageCount(liveCaptureState),
        retryPendingChannels: 0,
        retryPendingThreads: 0,
        targetRps: requestPacer.getRequestsPerSecond(),
        ...readRateLimitPressure(),
        threadEstimatedRemaining: threadEstimate.estimatedRemaining,
        threadEstimatedTotal: threadEstimate.estimatedTotal,
        topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate({
          forceResolveApplicationSync: true
        }),
        topLocationEntries: getStatusTopLocationEntries(),
        topReactedMessageEntries: getStatusTopReactedEntries(),
        suppressTopChannels: Boolean(onlyChannelId),
        scopeChannelId: onlyChannelId,
        reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
      }), true);
    };

    await updateInitializationPhase('Wiring live event listeners');

    client.on('messageCreate', onMessageCreate);
    client.on('messageDelete', onMessageDelete);
    client.on('channelCreate', onChannelCreate);
    client.on('channelDelete', onChannelDelete);
    client.on('threadCreate', onThreadCreate);
    client.on('threadDelete', onThreadDelete);

    allChannels = sortLocationsByResumeOldestFirst(
      [...guild.channels.cache.values()].filter(
        (channel) => channel && isScannableParentChannel(channel)
      ),
      store
    );

    for (const channel of allChannels) {
      if (!channel?.id) {
        continue;
      }
      locationById.set(String(channel.id), {
        id: String(channel.id),
        name: String(channel.name || ''),
        createdTimestamp: Number(channel.createdTimestamp || snowflakeToTimestampMs(channel.id) || Date.now())
      });

      if (onlyChannelId && String(channel.id) === onlyChannelId && !scopeChannelCreatedAtMs) {
        scopeChannelCreatedAtMs = Number(channel.createdTimestamp || snowflakeToTimestampMs(channel.id) || 0);
      }
    }

    await updateInitializationPhase('Resolving bot member identity');
    let me = guild.members?.me || null;
    if (!me) {
      try {
        me = await executeWithRateLimitRetry(
          () => guild.members.fetchMe(),
          requestPacer,
          scanOptions
        );
      } catch (error) {
        globalErrors.push(`Failed to fetch bot guild member for permission check: ${error.message}`);
      }
    }

    await updateInitializationPhase('Checking channel read permissions');
    if (me) {
      let skippedDueToPermissions = 0;
      const filteredChannels = [];
      for (const channel of allChannels) {
        if (!isMessageContainerChannel(channel)) {
          filteredChannels.push(channel);
          continue;
        }

        const missing = getMissingScanPermissions(channel, me);
        if (missing.length) {
          skippedDueToPermissions += 1;
          console.warn(
            `[scan][permissions] Skipping #${channel.name || channel.id} (${channel.id}) missing: ${missing.join(', ')} | ` +
            `quick-fix: /scan set read-permissions channel-id:${channel.id}`
          );
          continue;
        }

        filteredChannels.push(channel);
      }

      allChannels = filteredChannels;

      if (skippedDueToPermissions > 0) {
        console.warn(`[scan][permissions] Total channels skipped due to missing permissions: ${skippedDueToPermissions}.`);
      } else {
        console.log('[scan][permissions] Bot has message-history access to all scannable channels.');
      }
    } else {
      console.warn('[scan][permissions] Unable to verify per-channel permissions; continuing without pre-check filtering.');
    }

    await updateInitializationPhase('Collecting active/archived threads');
    let lastThreadDiscoveryProgressAt = 0;
    threadMap = await collectThreadsByParent(guild, allChannels, globalErrors, requestPacer, {
      ...scanOptions,
      onThreadDiscoveryProgress: async (progress = {}) => {
        const now = Date.now();
        if ((now - lastThreadDiscoveryProgressAt) < 1500) {
          return;
        }
        lastThreadDiscoveryProgressAt = now;

        const parentsProcessed = Number(progress.parentsProcessed || 0);
        const totalParents = Number(progress.totalParents || 0);
        const discovered = Number(progress.discoveredThreads || 0);
        const totalChannels = Math.max(0, Number(allChannels.length || 0));
        const otherChannels = Math.max(0, totalChannels - totalParents);
        initDiscoveryProgress.active = true;
        initDiscoveryProgress.threadEligibleTotal = Math.max(0, totalParents);
        initDiscoveryProgress.otherChannels = otherChannels;
        initDiscoveryProgress.channelsTotal = totalChannels;
        initDiscoveryProgress.channelsDone = Math.min(totalChannels, parentsProcessed + otherChannels);
        initDiscoveryProgress.threadsDone = discovered;
        initDiscoveryProgress.threadsTotal = discovered;
        const label = `Collecting active/archived threads (${parentsProcessed}/${totalParents}(+${otherChannels}) channels - ${discovered} threads)`;
        await updateInitializationPhase(label);
      }
    });
    for (const threads of threadMap.values()) {
      for (const thread of threads.values()) {
        if (!thread?.id) {
          continue;
        }
        locationById.set(String(thread.id), {
          id: String(thread.id),
          name: String(thread.name || ''),
          createdTimestamp: Number(thread.createdTimestamp || snowflakeToTimestampMs(thread.id) || Date.now())
        });

        if (onlyChannelId && String(thread.id) === onlyChannelId && !scopeChannelCreatedAtMs) {
          scopeChannelCreatedAtMs = Number(thread.createdTimestamp || snowflakeToTimestampMs(thread.id) || 0);
        }
      }
    }
    const discoveredThreads = [...threadMap.values()].reduce((sum, threads) => sum + Number(threads?.size || 0), 0);
    initDiscoveryProgress.active = false;
    await updateInitializationPhase(`Thread discovery complete (${discoveredThreads} threads)`);

    const hadExistingHistoryBeforeSeed = (
      Number(store.getTotalStoredMessages?.() || 0) > 0 ||
      Number(store.getCheckpointCount?.() || 0) > 0
    );

    const seededThreadEstimateCheckpoints = seedThreadEstimateCheckpoints(threadMap, store);
    if (seededThreadEstimateCheckpoints > 0) {
      await store.saveStateQueued();
    }

    const hasExistingHistory = Boolean(hadExistingHistoryBeforeSeed);
    const hasStartupChannelUpdates = liveCaptureState.updatedLocationIds.size > 0;
    if (!hasStartupChannelUpdates && hasExistingHistory) {
      const seededLocationCount = seedUpdatedLocationsForSafeguard(
        liveCaptureState,
        allChannels,
        threadMap,
        { ignoredIds, onlyChannelId }
      );
      if (seededLocationCount > 0) {
        console.log(
          `[scan][init] channel_updates empty with existing history; ` +
          `queued safeguard update checks for ${seededLocationCount} channel/thread locations.`
        );
      }
    }

    const readRetryPending = () => getRetryPendingCounts(allChannels, threadMap, store, ignoredIds);
    let incrementalStatusInFlight = false;
    let lastIncrementalStatusAt = 0;
    const historyStatusUpdateTimeoutMs = Math.max(
      500,
      Number(config.historyStatusUpdateTimeoutMs || config.historyBatchProgressTimeoutMs || 1500)
    );
    const updateHistoryStatusBestEffort = async (content, force = false) => {
      if (!statusReporter?.enabled || !statusReporter?.messageId) {
        return;
      }

      try {
        await Promise.race([
          updateStatus(statusReporter, { content }, force),
          sleep(historyStatusUpdateTimeoutMs)
        ]);
      } catch {
      }
    };
    const maybeUpdateIncrementalStatus = async (phase = formatHistoryBackfillPhase()) => {
      if (!statusReporter?.enabled || !statusReporter?.messageId || incrementalStatusInFlight) {
        return;
      }

      const now = Date.now();
      if ((now - lastIncrementalStatusAt) < 1500) {
        return;
      }

      incrementalStatusInFlight = true;
      try {
        const threadEstimate = calculateThreadRoughEstimate(threadMap, store);
        const topEmojiEntries = await getStatusTopEmojiEntriesForStatusUpdate();
        await updateHistoryStatusBestEffort(buildScopedStatusContent({
          ...readRetryPending(),
          guildName: guild.name,
          guildCreatedAtMs,
          phase,
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone,
          channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...readRateLimitPressure(),
          threadEstimatedRemaining: threadEstimate.estimatedRemaining,
          threadEstimatedTotal: threadEstimate.estimatedTotal,
          topEmojiEntries,
          topLocationEntries: getStatusTopLocationEntries(),
          topReactedMessageEntries: getStatusTopReactedEntries(),
          suppressTopChannels: Boolean(onlyChannelId),
          scopeChannelId: onlyChannelId,
          reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
        }));
        void writeTopSnapshots(guild.id, false);
      } finally {
        incrementalStatusInFlight = false;
        lastIncrementalStatusAt = Date.now();
      }
    };

    scanOptions.onHistoryBatchProgress = async (progress = {}) => {
      if (shouldCancelScan()) {
        return;
      }
      updateHistoryBackfillProgress(progress);
      void maybeUpdateIncrementalStatus(formatHistoryBackfillPhase());
    };

    await updateInitializationPhase('Running startup delta backfill');
    let lastStartupDeltaProgressAt = 0;
    const startupDelta = await runStartupDeltaBackfill(guild, allChannels, threadMap, requestPacer, {
      ...scanOptions,
      ignoredIds,
      onProgress: async (progress = {}) => {
        const now = Date.now();
        if ((now - lastStartupDeltaProgressAt) < 1500) {
          return;
        }
        lastStartupDeltaProgressAt = now;

        const channelProcessed = Number(progress.channelProcessed || 0);
        const channelTargets = Number(progress.channelTargets || 0);
        const threadProcessed = Number(progress.threadProcessed || 0);
        const threadTargets = Number(progress.threadTargets || 0);
        const totalDelta = Number(progress.totalDeltaMessages || 0);

        const label = `Startup delta backfill (${channelProcessed}/${channelTargets} channels, ${threadProcessed}/${threadTargets} threads, +${totalDelta} msgs)`;
        await updateInitializationPhase(label);
      }
    });
    setActiveScanLocation('queue-prep', {
      id: 'history-backfill',
      name: 'history-backfill-queue'
    });
    maybeLogConsoleProgress('Preparing history backfill queue', true);
    historyBackfillQueue = buildHistoryBackfillQueue(allChannels, store, {
      ignoredIds,
      onlyChannelId,
      liveCaptureState,
      threadMap
    });
    const queueSummary = summarizeHistoryBackfillQueue(historyBackfillQueue, store, ignoredIds, onlyChannelId);
    historyBackfillChannelsTotal = Number(queueSummary.total || 0);
    await updateInitializationPhase(
      `Preparing history backfill queue (${formatGroupedNumber(queueSummary.full)} new, ` +
      `${formatGroupedNumber(queueSummary.incremental)} unfinished, ${formatGroupedNumber(queueSummary.completed)} already-complete)`,
      { logToConsole: false }
    );
    console.log(
      `[scan][init] Backfill queue ready: total=${queueSummary.total}, incremental=${queueSummary.incremental}, ` +
      `full=${queueSummary.full}, completed=${queueSummary.completed}`
    );

    globalErrors.push(
      `Startup delta backfill applied messages: ${startupDelta.totalDeltaMessages} (channels=${startupDelta.channelDeltaMessages}, threads=${startupDelta.threadDeltaMessages}, deletion-sweep checked=${startupDelta.sweepChecked || 0}, deleted=${startupDelta.sweepDeleted || 0})`
    );

    const readThreadEstimate = () => calculateThreadRoughEstimate(threadMap, store);

    channelsReport = [];
    channelsDone = 0;

    const firstBackfillChannel = historyBackfillQueue.find((channel) => {
      if (!channel?.id || !isMessageContainerChannel(channel)) {
        return false;
      }
      const channelId = String(channel.id || '').trim();
      if (!channelId) {
        return false;
      }
      if (onlyChannelId) {
        return channelId === String(onlyChannelId);
      }
      return !ignoredIds.has(channelId) && !ignoredIds.has(String(channel.parentId || ''));
    }) || null;

    if (firstBackfillChannel) {
      setActiveScanLocation('channel', {
        id: firstBackfillChannel.id,
        name: firstBackfillChannel.name
      });
      setHistoryBackfillLocation('channel', {
        id: firstBackfillChannel.id,
        name: firstBackfillChannel.name,
        createdTimestamp: Number(
          firstBackfillChannel.createdTimestamp ||
          snowflakeToTimestampMs(firstBackfillChannel.id) ||
          Date.now()
        )
      });
    }

    void maybeUpdateIncrementalStatus(formatHistoryBackfillPhase());
    maybeLogConsoleProgress(formatHistoryBackfillPhase(), true);

    if (historyBackfillStatusInterval) {
      clearInterval(historyBackfillStatusInterval);
      historyBackfillStatusInterval = null;
    }

    historyBackfillStatusInterval = setInterval(() => {
      maybeLogConsoleProgress(formatHistoryBackfillPhase(), false);
      void maybeUpdateIncrementalStatus(formatHistoryBackfillPhase());
    }, 2000);

    for (const channel of historyBackfillQueue) {
      if (shouldCancelScan()) {
        break;
      }

      setActiveScanLocation('channel', {
        id: channel.id,
        name: channel.name
      });
      setHistoryBackfillLocation('channel', {
        id: channel.id,
        name: channel.name,
        createdTimestamp: Number(channel.createdTimestamp || snowflakeToTimestampMs(channel.id) || Date.now())
      });
      maybeLogConsoleProgress(formatHistoryBackfillPhase());


      const report = await scanChannel(channel, threadMap, requestPacer, scanOptions);
      if (!ignoredIds.has(channel.id)) {
        channelsReport.push(report);
      }
      markHistoryBackfillLocationCompleted(channel.id);
      channelsDone += ignoredIds.has(channel.id) ? 0 : 1;
      store.touchRunUpdatedAt();
      await store.saveStateQueued();

      const threadEstimate = readThreadEstimate();

      await updateStatus(statusReporter, {
        content: buildScopedStatusContent({
          ...readRetryPending(),
          guildName: guild.name,
          guildCreatedAtMs,
          phase: formatHistoryBackfillPhase(),
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone,
          channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...readRateLimitPressure(),
          threadEstimatedRemaining: threadEstimate.estimatedRemaining,
          threadEstimatedTotal: threadEstimate.estimatedTotal,
          topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate(),
          topLocationEntries: getStatusTopLocationEntries(),
          topReactedMessageEntries: getStatusTopReactedEntries(),
          suppressTopChannels: Boolean(onlyChannelId),
          scopeChannelId: onlyChannelId,
          reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
        })
      });
    }

    if (historyBackfillStatusInterval) {
      clearInterval(historyBackfillStatusInterval);
      historyBackfillStatusInterval = null;
    }

    const retryRounds = Math.max(0, Number(config.errorRetryRounds || 0));
    for (let retryRound = 1; retryRound <= retryRounds; retryRound += 1) {
      if (shouldCancelScan()) {
        break;
      }

      let { channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds);
      if (!channelTargets.length && !threadTargets.length) {
        break;
      }

      globalErrors.push(
        `Retry round ${retryRound}: channels=${channelTargets.length}, threads=${threadTargets.length}`
      );

      for (const channelTarget of channelTargets) {
        if (shouldCancelScan()) {
          break;
        }

        if (ignoredIds.has(channelTarget.id)) {
          continue;
        }

        setActiveScanLocation('channel-retry', {
          id: channelTarget.id,
          name: channelTarget.name
        });
        maybeLogConsoleProgress(`Retry Round ${retryRound}`);

        const retriedReport = await scanChannel(channelTarget, threadMap, requestPacer, scanOptions);
        upsertChannelReport(channelsReport, retriedReport);
        store.touchRunUpdatedAt();

        const threadEstimate = readThreadEstimate();

        ({ channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds));
        await updateStatus(statusReporter, {
          content: buildScopedStatusContent({
            guildName: guild.name,
            guildCreatedAtMs,
            phase: `Retry Round ${retryRound}`,
            startedAt: startedAtMs,
            stats: runningStats,
            channelsDone,
            channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
            queueSize: liveCaptureState.queue.size,
            liveSentMessages: getLivePendingMessageCount(liveCaptureState),
            retryPendingChannels: channelTargets.length,
            retryPendingThreads: threadTargets.length,
            targetRps: requestPacer.getRequestsPerSecond(),
            ...readRateLimitPressure(),
            threadEstimatedRemaining: threadEstimate.estimatedRemaining,
            threadEstimatedTotal: threadEstimate.estimatedTotal,
            topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate(),
            topLocationEntries: getStatusTopLocationEntries(),
            topReactedMessageEntries: getStatusTopReactedEntries(),
            suppressTopChannels: Boolean(onlyChannelId),
            scopeChannelId: onlyChannelId,
            reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
          })
        });
      }

      for (const threadTarget of threadTargets) {
        if (shouldCancelScan()) {
          break;
        }

        const parentChannel = allChannels.find((item) => item.id === threadTarget.parentId);
        if (!parentChannel) {
          continue;
        }
        if (ignoredIds.has(threadTarget.id) || ignoredIds.has(threadTarget.parentId)) {
          continue;
        }

        setActiveScanLocation('thread-retry', {
          id: threadTarget.id,
          name: threadTarget.name
        });
        maybeLogConsoleProgress(`Retry Round ${retryRound}`);

        const retriedThreadReport = await scanThread(threadTarget, requestPacer, scanOptions);
        upsertThreadReport(channelsReport, parentChannel, retriedThreadReport);
        store.touchRunUpdatedAt();

        const threadEstimate = readThreadEstimate();

        ({ channelTargets, threadTargets } = collectRetryTargets(allChannels, threadMap, store, ignoredIds));
        await updateStatus(statusReporter, {
          content: buildScopedStatusContent({
            guildName: guild.name,
            guildCreatedAtMs,
            phase: `Retry Round ${retryRound}`,
            startedAt: startedAtMs,
            stats: runningStats,
            channelsDone,
            channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
            queueSize: liveCaptureState.queue.size,
            liveSentMessages: getLivePendingMessageCount(liveCaptureState),
            retryPendingChannels: channelTargets.length,
            retryPendingThreads: threadTargets.length,
            targetRps: requestPacer.getRequestsPerSecond(),
            ...readRateLimitPressure(),
            threadEstimatedRemaining: threadEstimate.estimatedRemaining,
            threadEstimatedTotal: threadEstimate.estimatedTotal,
            topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate(),
            topLocationEntries: getStatusTopLocationEntries(),
            topReactedMessageEntries: getStatusTopReactedEntries(),
            suppressTopChannels: Boolean(onlyChannelId),
            scopeChannelId: onlyChannelId,
            reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
          })
        });
      }

      await store.saveStateQueued();
      const threadEstimate = readThreadEstimate();

      await updateStatus(statusReporter, {
        content: buildScopedStatusContent({
          ...readRetryPending(),
          guildName: guild.name,
          guildCreatedAtMs,
          phase: `Retry Round ${retryRound}`,
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone,
          channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...readRateLimitPressure(),
          threadEstimatedRemaining: threadEstimate.estimatedRemaining,
          threadEstimatedTotal: threadEstimate.estimatedTotal,
          topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate(),
          topLocationEntries: getStatusTopLocationEntries(),
          topReactedMessageEntries: getStatusTopReactedEntries(),
          suppressTopChannels: Boolean(onlyChannelId),
          scopeChannelId: onlyChannelId,
          reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
        })
      }, true);
    }

    if (cancellationRequested) {
      const threadEstimate = readThreadEstimate();
      await updateStatus(statusReporter, {
        content: buildScopedStatusContent({
          ...readRetryPending(),
          guildName: guild.name,
          guildCreatedAtMs,
          phase: 'Stopping...',
          startedAt: startedAtMs,
          stats: runningStats,
          channelsDone,
          channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
          queueSize: liveCaptureState.queue.size,
          liveSentMessages: getLivePendingMessageCount(liveCaptureState),
          targetRps: requestPacer.getRequestsPerSecond(),
          ...readRateLimitPressure(),
          threadEstimatedRemaining: threadEstimate.estimatedRemaining,
          threadEstimatedTotal: threadEstimate.estimatedTotal,
          topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate({
            forceResolveApplicationSync: true
          }),
          topLocationEntries: getStatusTopLocationEntries(),
          topReactedMessageEntries: getStatusTopReactedEntries(),
          suppressTopChannels: Boolean(onlyChannelId),
          scopeChannelId: onlyChannelId,
          reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
        })
      }, true);
    }

    const catchupByLocation = await drainLiveChannelUpdates(channelsReport, liveCaptureState, runningStats, {
      guild,
      requestPacer,
      requestOptions: scanOptions,
      store,
      firstBoundaryReplaceThreshold: Math.max(10, Number(config.firstBoundaryReplaceThreshold || 2000)),
      shouldCancel: shouldCancelScan,
      ignoredIds,
      onlyChannelId,
      onEmojiAssetRefs: enqueueEmojiAssetSizeResolutionFromArtifacts,
      onRecordApplied: (record) => {
        messageAccounting.set(record.id, {
          source: 'live',
          record
        });
      },
      onProgress: async () => {
        store.touchRunUpdatedAt();
        maybeLogConsoleProgress(cancellationRequested ? 'Stopping...' : 'Live Channel Catch-up');
        const threadEstimate = readThreadEstimate();
        const stopping = Boolean(cancellationRequested);
        await updateStatus(statusReporter, {
          content: buildScopedStatusContent({
            ...readRetryPending(),
            guildName: guild.name,
            guildCreatedAtMs,
            phase: stopping ? 'Stopping...' : 'Live Catch-up Convergence',
            startedAt: startedAtMs,
            stats: runningStats,
            channelsDone,
            channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
            queueSize: liveCaptureState.queue.size,
            liveSentMessages: getLivePendingMessageCount(liveCaptureState),
            targetRps: requestPacer.getRequestsPerSecond(),
            ...readRateLimitPressure(),
            threadEstimatedRemaining: threadEstimate.estimatedRemaining,
            threadEstimatedTotal: threadEstimate.estimatedTotal,
            topEmojiEntries: stopping
              ? getTopEmojis(runningStats, getStatusTopEmojiLimit(20))
              : await getStatusTopEmojiEntriesForStatusUpdate(),
            topLocationEntries: getStatusTopLocationEntries(),
            topReactedMessageEntries: getStatusTopReactedEntries(),
            suppressTopChannels: Boolean(onlyChannelId),
            scopeChannelId: onlyChannelId,
            reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
          })
        });
      }
    });
    const catchupFromQueue = !cancellationRequested
      ? await drainLiveCaptureUntilSettled(channelsReport, liveCaptureState, runningStats, {
        ignoredIds,
        onlyChannelId,
        onEmojiAssetRefs: enqueueEmojiAssetSizeResolutionFromArtifacts,
        catchupIdleMs: Math.max(200, Number(config.catchupIdleMs || 3000)),
        catchupPollMs: Math.max(100, Number(config.catchupPollMs || 500)),
        onRecordApplied: (record) => {
          messageAccounting.set(record.id, {
            source: 'live',
            record
          });
        },
        onProgress: async () => {
          store.touchRunUpdatedAt();
          maybeLogConsoleProgress('Live Catch-up Final Pass');
          const threadEstimate = readThreadEstimate();
          await updateStatus(statusReporter, {
            content: buildScopedStatusContent({
              ...readRetryPending(),
              guildName: guild.name,
              guildCreatedAtMs,
              phase: 'Live Catch-up Final Pass',
              startedAt: startedAtMs,
              stats: runningStats,
              channelsDone,
              channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
              queueSize: liveCaptureState.queue.size,
              liveSentMessages: getLivePendingMessageCount(liveCaptureState),
              targetRps: requestPacer.getRequestsPerSecond(),
              ...readRateLimitPressure(),
              threadEstimatedRemaining: threadEstimate.estimatedRemaining,
              threadEstimatedTotal: threadEstimate.estimatedTotal,
              topEmojiEntries: await getStatusTopEmojiEntriesForStatusUpdate(),
              topLocationEntries: getStatusTopLocationEntries(),
              topReactedMessageEntries: getStatusTopReactedEntries(),
              suppressTopChannels: Boolean(onlyChannelId),
              scopeChannelId: onlyChannelId,
              reportSummary: calculateSummary(channelsReport, { ...scanOptions, ignoredIds })
            })
          });
        }
      })
      : {
        catchupMessages: 0,
        catchupBytes: 0,
        queueIterations: 0,
        enqueuedMessages: liveCaptureState.totalEnqueued,
        dedupedMessages: liveCaptureState.totalDeduped,
        processedMessages: 0,
        skippedAlreadyScanned: 0,
        skippedIgnored: 0,
        appliedMessages: 0,
        remainingQueue: liveCaptureState.queue.size
      };

    const catchup = {
      catchupMessages: Number(catchupByLocation.catchupMessages || 0) + Number(catchupFromQueue.catchupMessages || 0),
      catchupBytes: Number(catchupByLocation.catchupBytes || 0) + Number(catchupFromQueue.catchupBytes || 0),
      queueIterations: Number(catchupByLocation.queueIterations || 0) + Number(catchupFromQueue.queueIterations || 0),
      channelsWithUpdates: Array.isArray(catchupByLocation.channelsWithUpdates) ? catchupByLocation.channelsWithUpdates : [],
      enqueuedMessages: Math.max(
        Number(catchupByLocation.enqueuedMessages || 0),
        Number(catchupFromQueue.enqueuedMessages || 0)
      ),
      dedupedMessages: Math.max(
        Number(catchupByLocation.dedupedMessages || 0),
        Number(catchupFromQueue.dedupedMessages || 0)
      ),
      processedMessages: Number(catchupByLocation.processedMessages || 0) + Number(catchupFromQueue.processedMessages || 0),
      skippedAlreadyScanned: Number(catchupByLocation.skippedAlreadyScanned || 0) + Number(catchupFromQueue.skippedAlreadyScanned || 0),
      skippedIgnored: Number(catchupByLocation.skippedIgnored || 0) + Number(catchupFromQueue.skippedIgnored || 0),
      appliedMessages: Number(catchupByLocation.appliedMessages || 0) + Number(catchupFromQueue.appliedMessages || 0),
      remainingQueue: Number(catchupFromQueue.remainingQueue || catchupByLocation.remainingQueue || 0)
    };

    const summary = calculateSummary(channelsReport, { ...scanOptions, ignoredIds });
    const finalThreadEstimate = readThreadEstimate();
    if (!cancellationRequested) {
      maybeLogConsoleProgress('Finalizing', true);
    }

    if (!cancellationRequested) {
      const elapsedMinutesForIdle = Math.max(1 / 60, (Date.now() - startedAtMs) / 60_000);
      const liveMessagesPerMinuteAvg = Number(liveCaptureState.totalEnqueued || 0) / elapsedMinutesForIdle;
      const adaptiveIdleRps = Math.max(
        1,
        Math.min(maxDynamicRps, (liveMessagesPerMinuteAvg / 60) + 1)
      );
      requestPacer.setRequestsPerSecond(adaptiveIdleRps);
    }

    await persistReportTotalsToCheckpoints(channelsReport, store);
    const finalTopEmojiEntries = await getCachedStatusTopEmojiEntries({
      force: true,
      forceReconcile: true,
      resolveApplicationSync: true
    });

    await updateStatus(statusReporter, {
      content: buildScopedStatusContent({
        ...readRetryPending(),
        guildName: guild.name,
        guildCreatedAtMs,
        phase: shouldCancelScan() ? 'Stopped' : 'Idle - Check documentation',
        startedAt: startedAtMs,
        stats: runningStats,
        channelsDone,
        channelsTotal: historyBackfillChannelsTotal > 0 ? historyBackfillChannelsTotal : allChannels.length,
        queueSize: liveCaptureState.queue.size,
        liveSentMessages: getLivePendingMessageCount(liveCaptureState),
        targetRps: requestPacer.getRequestsPerSecond(),
        ...readRateLimitPressure(),
        threadEstimatedRemaining: finalThreadEstimate.estimatedRemaining,
        threadEstimatedTotal: finalThreadEstimate.estimatedTotal,
        topEmojiEntries: finalTopEmojiEntries,
        topLocationEntries: getStatusTopLocationEntries(),
        topReactedMessageEntries: getStatusTopReactedEntries(),
        suppressTopChannels: Boolean(onlyChannelId),
        scopeChannelId: onlyChannelId,
        reportSummary: summary
      })
    }, true);
    await writeTopSnapshots(guild.id, true);

    await applicationEmojiSyncer.persistQueueState();
    if (emojiSizePersistTimer) {
      clearTimeout(emojiSizePersistTimer);
      emojiSizePersistTimer = null;
    }
    await persistEmojiAssetSizeCacheNow();

    if (!shouldCancelScan()) {
      store.markRunFinished();
    } else {
      cancelled = true;
      store.markInterrupted();
    }
    await store.flushMessages();
    await store.saveStateQueued();

    const persistedTopAmounts = readTopAmounts();
    const normalizedAttachmentTotals = normalizeAttachmentTotals(runningStats);
    const output = {
      metadata: {
        scannedStartedAt: startedAt,
        scannedFinishedAt: new Date().toISOString(),
        cancelled,
        botUserId: client.user?.id || null,
        botTag: client.user?.tag || null,
        requiredPermissions: new PermissionsBitField(PermissionsBitField.Flags.Administrator).bitfield.toString(),
        catchupMessagesAdded: catchup.catchupMessages,
        catchupEstimatedBytesAdded: catchup.catchupBytes,
        requestIntervalMs: requestPacer.minIntervalMs,
        retryBufferMs: requestPacer.retryBufferMs,
        maxRetriesPerRequest: Math.max(1, Number(config.maxRetriesPerRequest || 10)),
        catchupIdleMs: Math.max(200, Number(config.catchupIdleMs || 3000)),
        catchupPollMs: Math.max(100, Number(config.catchupPollMs || 500)),
        persistence: {
          statePath: config.statePath,
          checkpointsPath: config.checkpointsPath || null,
          messagesRootPath: config.messagesRootPath,
          totalStoredMessages: store.getTotalStoredMessages(),
          messagesFlushEvery: config.messagesFlushEvery,
          errorRetryRounds: Math.max(0, Number(config.errorRetryRounds || 0)),
          lastRunUpdatedAt: store.getState().lastRunUpdatedAt,
          interrupted: store.getState().interrupted,
          checkpointCount: store.getCheckpointCount()
        },
        startupDelta: {
          totalDeltaMessages: startupDelta.totalDeltaMessages,
          channelDeltaMessages: startupDelta.channelDeltaMessages,
          threadDeltaMessages: startupDelta.threadDeltaMessages
        },
        threadRoughEstimate: {
          estimatedTotalMessages: finalThreadEstimate.estimatedTotal,
          estimatedRemainingMessages: finalThreadEstimate.estimatedRemaining,
          threadCountWithEstimate: finalThreadEstimate.threadCountWithEstimate
        },
        rateLimitHandling: {
          explicit429Count: requestPacer.stats.explicit429Count,
          requestTimeoutCount: requestPacer.stats.requestTimeoutCount,
          retryCount: requestPacer.stats.totalRetries,
          waitMs: requestPacer.stats.totalWaitMs,
          throttleBackoffMs: requestPacer.stats.totalBackoffWaitMs,
          statusThrottleBackoffMs: statusRequestPacer.stats.totalBackoffWaitMs,
          combinedThrottleBackoffMs: Number(requestPacer.stats.totalBackoffWaitMs || 0) + Number(statusRequestPacer.stats.totalBackoffWaitMs || 0),
          eventCount: requestPacer.stats.eventCount,
          recentEvents: rateLimitEvents.slice(-100)
        },
        liveCapture: {
          channelsWithUpdatesCount: Array.isArray(catchup.channelsWithUpdates) ? catchup.channelsWithUpdates.length : 0,
          enqueuedMessages: catchup.enqueuedMessages,
          dedupedMessages: catchup.dedupedMessages,
          processedMessages: catchup.processedMessages,
          appliedMessages: catchup.appliedMessages,
          skippedAlreadyScanned: catchup.skippedAlreadyScanned,
          skippedIgnored: catchup.skippedIgnored,
          queueIterations: catchup.queueIterations,
          remainingQueue: catchup.remainingQueue
        },
        artifactStats: {
          historyMessagesScanned: runningStats.historyMessagesScanned,
          liveMessagesApplied: runningStats.liveMessagesApplied,
          apiPayloadBytes: runningStats.apiPayloadBytes,
          declaredMediaBytes: runningStats.declaredMediaBytes,
          dedupDeclaredMediaBytes: runningStats.dedupDeclaredMediaBytes,
          unknownMediaReferenceCount: runningStats.unknownMediaReferenceCount,
          dedupUnknownMediaReferenceCount: runningStats.dedupUnknownMediaReferenceCount,
          attachmentCount: Math.max(runningStats.attachmentCount, normalizedAttachmentTotals.attachmentCount),
          attachmentBytes: Math.max(runningStats.attachmentBytes, normalizedAttachmentTotals.attachmentBytes),
          attachmentImageCount: runningStats.attachmentImageCount,
          attachmentImageBytes: runningStats.attachmentImageBytes,
          attachmentVideoCount: runningStats.attachmentVideoCount,
          attachmentVideoBytes: runningStats.attachmentVideoBytes,
          attachmentOtherCount: runningStats.attachmentOtherCount,
          attachmentOtherBytes: runningStats.attachmentOtherBytes,
          gifCount: runningStats.gifCount,
          gifBytes: runningStats.gifBytes,
          emojiCount: runningStats.emojiCount,
          emojiBytes: runningStats.emojiBytes,
          reactionEmojiCount: runningStats.reactionEmojiCount,
          reactionEmojiBytes: runningStats.reactionEmojiBytes,
          uniqueEmojiCount: runningStats.uniqueEmojiCount,
          uniqueEmojiAssetBytes: runningStats.uniqueEmojiAssetBytes,
          uniqueEmojiAssetFallbackCount: runningStats.uniqueEmojiAssetFallbackCount,
          embedCount: runningStats.embedCount,
          embedBytes: runningStats.embedBytes,
          stickerCount: runningStats.stickerCount,
          stickerBytes: runningStats.stickerBytes,
          topEmojis: getTopEmojis(runningStats, Math.max(1, Number(persistedTopAmounts.emoji || 10))),
          topEmojisResolved: finalTopEmojiEntries.slice(0, Math.max(1, Number(persistedTopAmounts.emoji || 10))),
          topLocations: getTopPostedLocations(runningStats, Math.max(1, Number(persistedTopAmounts.channel || 5))),
          topReactedMessages: getTopReactedMessages(runningStats, Math.max(1, Number(persistedTopAmounts.reacts || 3)))
        },
        statusReporting: {
          channelId: statusReporter.channelId || null,
          messageId: statusReporter.messageId,
          messageUrl: statusReporter.messageUrl
        }
      },
      guild: {
        id: guild.id,
        name: guild.name,
        description: guild.description || null,
        memberCount: guild.memberCount || null,
        created: guild.createdAt ? guild.createdAt.toISOString() : null
      },
      summary,
      channelsWithUpdates: Array.isArray(catchup.channelsWithUpdates)
        ? catchup.channelsWithUpdates
        : getSortedUpdatedLocationIds(liveCaptureState),
      channels: channelsReport,
      errors: globalErrors
    };

    const persistedState = { ...store.getState() };
    delete persistedState.checkpoints;
    delete persistedState.statusMessage;
    delete persistedState.emojiSync;
    const updaterOutput = {
      ...persistedState,
      guild: output.guild,
      summary: output.summary,
      metadata: {
        scannedStartedAt: output.metadata.scannedStartedAt,
        scannedFinishedAt: output.metadata.scannedFinishedAt,
        cancelled: output.metadata.cancelled,
        persistence: {
          ...output.metadata.persistence
        },
        threadRoughEstimate: {
          ...output.metadata.threadRoughEstimate
        },
        rateLimitHandling: {
          explicit429Count: output.metadata.rateLimitHandling.explicit429Count,
          requestTimeoutCount: output.metadata.rateLimitHandling.requestTimeoutCount,
          retryCount: output.metadata.rateLimitHandling.retryCount,
          waitMs: output.metadata.rateLimitHandling.waitMs,
          throttleBackoffMs: output.metadata.rateLimitHandling.throttleBackoffMs,
          statusThrottleBackoffMs: output.metadata.rateLimitHandling.statusThrottleBackoffMs,
          combinedThrottleBackoffMs: output.metadata.rateLimitHandling.combinedThrottleBackoffMs,
          eventCount: output.metadata.rateLimitHandling.eventCount
        },
        liveCapture: {
          ...output.metadata.liveCapture
        },
        artifactStats: {
          ...output.metadata.artifactStats
        }
      }
    };

    const outputDir = path.dirname(config.outputPath);
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(config.outputPath, JSON.stringify(updaterOutput, null, 2), 'utf8');

    return output;
  } finally {
    if (historyBackfillStatusInterval) {
      clearInterval(historyBackfillStatusInterval);
      historyBackfillStatusInterval = null;
    }
    stopStatusHeartbeat();
    if (typeof config.onRequestPacerReady === 'function') {
      config.onRequestPacerReady(null);
    }
    if (typeof config.onStatusReporterReady === 'function') {
      config.onStatusReporterReady(null);
    }
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    await store.close({ skipStateSave: true });
    client.off('messageCreate', onMessageCreate);
    client.off('messageDelete', onMessageDelete);
    client.off('channelCreate', onChannelCreate);
    client.off('channelDelete', onChannelDelete);
    client.off('threadCreate', onThreadCreate);
    client.off('threadDelete', onThreadDelete);
    if (ownsClient) {
      client.destroy();
    }
  }
}

async function runIdleEmojiSyncMaintenance(config = {}) {
  if (config.syncTop20ApplicationEmojis === false) {
    return {
      applied: false,
      reason: 'disabled'
    };
  }

  const statePath = String(config.statePath || '').trim();
  const outputPath = String(config.outputPath || '').trim();
  if (!statePath || !outputPath) {
    return {
      applied: false,
      reason: 'missing-state-or-output-path'
    };
  }

  const shouldCancel = typeof config.shouldCancel === 'function'
    ? config.shouldCancel
    : () => false;

  const store = await PersistentScanStore.create({
    statePath,
    checkpointsPath: config.checkpointsPath,
    emojiSyncPath: config.emojiSyncPath,
    messagesRootPath: config.messagesRootPath,
    flushEvery: config.messagesFlushEvery,
    appVersion: config.appVersion,
    snapshotIntervalMs: config.checkpointSnapshotIntervalMs,
    maxSnapshots: config.checkpointSnapshotKeep,
    snapshotDir: config.snapshotPath,
    enableSnapshots: false
  });

  const requestPacer = new RequestPacer({
    minIntervalMs: config.requestIntervalMs,
    retryBufferMs: config.retryBufferMs
  });

  const scanOptions = {
    maxRetriesPerRequest: Math.max(1, Number(config.maxRetriesPerRequest || 10)),
    requestOperationTimeoutMs: Math.max(1_000, Number(config.requestOperationTimeoutMs || 20_000)),
    timeoutRetriesPerRequest: Math.max(0, Number(config.timeoutRetriesPerRequest || 1)),
    shouldCancel
  };

  const globalErrors = [];

  const syncer = createApplicationEmojiSyncer({
    client: config.client,
    guildId: config.guildId,
    requestPacer,
    scanOptions,
    globalErrors,
    enabled: true,
    maxManagedEmojis: config.appEmojiPoolLimit,
    token: config.token,
    loadPersistedState: () => {
      if (typeof store.getEmojiSyncState === 'function') {
        return store.getEmojiSyncState();
      }

      return store.getState()?.emojiSync || {};
    },
    persistState: async (nextState = {}) => {
      if (typeof store.setEmojiSyncState === 'function') {
        store.setEmojiSyncState(nextState);
      } else {
        store.getState().emojiSync = {
          ...(store.getState().emojiSync || {}),
          ...nextState,
          updatedAt: new Date().toISOString()
        };
        store.touchRunUpdatedAt();
      }
      await store.saveStateQueued();
    }
  });

  try {
    const persistedEmojiSyncState = typeof store.getEmojiSyncState === 'function'
      ? store.getEmojiSyncState()
      : (store.getState()?.emojiSync || {});
    const queuedDeleteCount = Array.isArray(persistedEmojiSyncState?.queuedDeleteOrder)
      ? persistedEmojiSyncState.queuedDeleteOrder.length
      : 0;
    const deferredCreateCount = Array.isArray(persistedEmojiSyncState?.deferredCreates)
      ? persistedEmojiSyncState.deferredCreates.length
      : 0;

    if (queuedDeleteCount <= 0 && deferredCreateCount <= 0) {
      return {
        applied: true,
        reason: 'no-pending-backlog',
        passes: 0,
        created: 0,
        deleted: 0,
        remainingDeferredCreates: 0,
        remainingQueuedDeletes: 0,
        errors: globalErrors
      };
    }

    const seedEntries = await readTopEmojiSeedFromOutput(outputPath, 100);
    const result = await syncer.drainPending({
      desiredPoolEntries: seedEntries,
      maxDurationMs: Math.max(10_000, Number(config.emojiSyncResumeMaxDurationMs || 120_000)),
      maxPasses: Math.max(25, Number(config.emojiSyncResumeMaxPasses || 400)),
      forceDelete: false
    });
    await syncer.persistQueueState();

    return {
      applied: true,
      reason: 'drained',
      ...result,
      errors: globalErrors
    };
  } finally {
    await store.close({ skipStateSave: true });
  }
}

module.exports = {
  runGuildScan,
  runIdleEmojiSyncMaintenance,
  buildStatusContent
};
