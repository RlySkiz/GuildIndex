function createDefaultState() {
  return {
    version: 4,
    appVersion: null,
    lastRunStartedAt: null,
    lastRunUpdatedAt: null,
    lastRunFinishedAt: null,
    interrupted: false,
    counters: {
      totalStoredMessages: 0,
      retryPendingChannels: 0,
      retryPendingThreads: 0,
      threadEstimatedTotal: 0,
      threadEstimatedRemaining: 0,
      threadCountWithEstimate: 0
    },
    checkpoints: {},
    statusMessage: null,
    emojiSync: {
      queuedDeleteOrder: [],
      deferredCreates: [],
      sourceToAppEmojiPairs: [],
      emojiAssetSizePairs: [],
      updatedAt: null
    },
    runtime: {
      stats: null,
      reportSummary: null,
      updatedAt: null
    }
  };
}

function getRetryContribution(checkpoint = {}) {
  if (!checkpoint?.needsRetry) {
    return { channels: 0, threads: 0 };
  }

  const type = String(checkpoint?.type || '').trim().toLowerCase();
  if (type === 'thread') {
    return { channels: 0, threads: 1 };
  }

  if (type === 'channel') {
    return { channels: 1, threads: 0 };
  }

  return { channels: 0, threads: 0 };
}

function getThreadEstimateContribution(checkpoint = {}) {
  const type = String(checkpoint?.type || '').trim().toLowerCase();
  if (type !== 'thread') {
    return {
      estimatedTotal: 0,
      estimatedRemaining: 0,
      threadCountWithEstimate: 0
    };
  }

  const expectedTotal = Math.max(0, Number(checkpoint?.expectedTotalMessages || 0));
  if (expectedTotal <= 0) {
    return {
      estimatedTotal: 0,
      estimatedRemaining: 0,
      threadCountWithEstimate: 0
    };
  }

  const scanned = Math.max(0, Number(checkpoint?.messageCount || 0));
  return {
    estimatedTotal: expectedTotal,
    estimatedRemaining: Math.max(0, expectedTotal - scanned),
    threadCountWithEstimate: 1
  };
}

function recomputeDerivedCountersFromCheckpoints(state = {}) {
  let retryPendingChannels = 0;
  let retryPendingThreads = 0;
  let threadEstimatedTotal = 0;
  let threadEstimatedRemaining = 0;
  let threadCountWithEstimate = 0;

  for (const checkpoint of Object.values(state?.checkpoints || {})) {
    const retry = getRetryContribution(checkpoint);
    retryPendingChannels += Number(retry.channels || 0);
    retryPendingThreads += Number(retry.threads || 0);

    const threadEstimate = getThreadEstimateContribution(checkpoint);
    threadEstimatedTotal += Number(threadEstimate.estimatedTotal || 0);
    threadEstimatedRemaining += Number(threadEstimate.estimatedRemaining || 0);
    threadCountWithEstimate += Number(threadEstimate.threadCountWithEstimate || 0);
  }

  return {
    ...(state?.counters || {}),
    totalStoredMessages: Math.max(0, Number(state?.counters?.totalStoredMessages || 0)),
    retryPendingChannels: Math.max(0, retryPendingChannels),
    retryPendingThreads: Math.max(0, retryPendingThreads),
    threadEstimatedTotal: Math.max(0, threadEstimatedTotal),
    threadEstimatedRemaining: Math.max(0, threadEstimatedRemaining),
    threadCountWithEstimate: Math.max(0, threadCountWithEstimate)
  };
}

module.exports = {
  createDefaultState,
  getRetryContribution,
  getThreadEstimateContribution,
  recomputeDerivedCountersFromCheckpoints
};
