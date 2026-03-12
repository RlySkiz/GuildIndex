function buildCheckpointShardPath(id, patch = {}, current = {}, resolveMessageShardRelativePath) {
  const type = String(patch?.type || current?.type || '').trim();
  if (type !== 'channel' && type !== 'thread') {
    return current?.messageShardPath || null;
  }

  const relativePath = resolveMessageShardRelativePath({
    channelId: String(id || ''),
    parentId: patch?.parentId != null
      ? patch.parentId
      : (current?.parentId || null)
  });
  return String(relativePath || '').trim() || current?.messageShardPath || null;
}

function applyCheckpointCounterDelta(counters = {}, delta = {}) {
  return {
    ...(counters || {}),
    totalStoredMessages: Math.max(0, Number(counters?.totalStoredMessages || 0) + Number(delta.totalStoredMessages || 0)),
    retryPendingChannels: Math.max(0, Number(counters?.retryPendingChannels || 0) + Number(delta.retryPendingChannels || 0)),
    retryPendingThreads: Math.max(0, Number(counters?.retryPendingThreads || 0) + Number(delta.retryPendingThreads || 0)),
    threadEstimatedTotal: Math.max(0, Number(counters?.threadEstimatedTotal || 0) + Number(delta.threadEstimatedTotal || 0)),
    threadEstimatedRemaining: Math.max(0, Number(counters?.threadEstimatedRemaining || 0) + Number(delta.threadEstimatedRemaining || 0)),
    threadCountWithEstimate: Math.max(0, Number(counters?.threadCountWithEstimate || 0) + Number(delta.threadCountWithEstimate || 0))
  };
}

function cloneTrackedIds(values = [], limit = 10) {
  const output = [];
  const seen = new Set();
  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));

  for (const value of Array.isArray(values) ? values : []) {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(normalized);
    if (output.length >= normalizedLimit) {
      break;
    }
  }

  return output;
}

function buildUpsertCheckpointResult(params = {}) {
  const {
    id,
    patch,
    current,
    counters,
    getRetryContribution,
    getThreadEstimateContribution,
    resolveMessageShardRelativePath,
    createDefaultCheckpoint
  } = params;

  const base = current || createDefaultCheckpoint(id);
  const next = {
    ...base,
    ...patch,
    id,
    messageShardPath: buildCheckpointShardPath(id, patch, base, resolveMessageShardRelativePath),
    updatedAt: new Date().toISOString()
  };

  next.first10MessageIds = cloneTrackedIds(next.first10MessageIds || [], 10);
  next.last10ScannedIds = cloneTrackedIds(next.last10ScannedIds || [], 10);

  const prevRetry = getRetryContribution(base);
  const nextRetry = getRetryContribution(next);
  const prevThreadEstimate = getThreadEstimateContribution(base);
  const nextThreadEstimate = getThreadEstimateContribution(next);

  return {
    checkpoint: next,
    counters: applyCheckpointCounterDelta(counters, {
      totalStoredMessages: 0,
      retryPendingChannels: Number(nextRetry.channels || 0) - Number(prevRetry.channels || 0),
      retryPendingThreads: Number(nextRetry.threads || 0) - Number(prevRetry.threads || 0),
      threadEstimatedTotal: Number(nextThreadEstimate.estimatedTotal || 0) - Number(prevThreadEstimate.estimatedTotal || 0),
      threadEstimatedRemaining: Number(nextThreadEstimate.estimatedRemaining || 0) - Number(prevThreadEstimate.estimatedRemaining || 0),
      threadCountWithEstimate: Number(nextThreadEstimate.threadCountWithEstimate || 0) - Number(prevThreadEstimate.threadCountWithEstimate || 0)
    })
  };
}

function buildRemoveCheckpointResult(params = {}) {
  const {
    current,
    counters,
    getRetryContribution,
    getThreadEstimateContribution
  } = params;

  const retry = getRetryContribution(current);
  const threadEstimate = getThreadEstimateContribution(current);
  const removedMessages = Math.max(0, Number(current?.messageCount || 0));

  return {
    counters: applyCheckpointCounterDelta(counters, {
      totalStoredMessages: -removedMessages,
      retryPendingChannels: -Number(retry.channels || 0),
      retryPendingThreads: -Number(retry.threads || 0),
      threadEstimatedTotal: -Number(threadEstimate.estimatedTotal || 0),
      threadEstimatedRemaining: -Number(threadEstimate.estimatedRemaining || 0),
      threadCountWithEstimate: -Number(threadEstimate.threadCountWithEstimate || 0)
    })
  };
}

module.exports = {
  buildCheckpointShardPath,
  applyCheckpointCounterDelta,
  buildUpsertCheckpointResult,
  buildRemoveCheckpointResult
};
