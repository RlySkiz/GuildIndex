const { Helper } = require('../../../util/Helper');
const {
  hasMeaningfulChannelUpdateRecord,
  indexChannelUpdateRecords
} = require('../../storage/Services/Control/StateService');
const {
  sortLocationsByResumeOldestFirst,
  isScannableParentChannel,
  isThreadOnlyParentChannel
} = require('../Flow/LocationService');
const {
  hasStoredBoundaryForCheckpoint,
  currentHeadMatchesStoredBoundary
} = require('../Flow/BoundaryService');

const normalizeStartupBacklogRecords = indexChannelUpdateRecords;

function hasMeaningfulStartupBacklogRecord(record = null) {
  return hasMeaningfulChannelUpdateRecord(record);
}

function collectStartupBacklogState(channelId, threadMap, startupBacklogByLocation = new Map()) {
  const state = {
    hasAnyRecord: false,
    hasTouched: false
  };

  const markRecord = (record) => {
    if (!record) {
      return;
    }
    state.hasAnyRecord = true;
    if (hasMeaningfulStartupBacklogRecord(record)) {
      state.hasTouched = true;
    }
  };

  markRecord(startupBacklogByLocation.get(channelId) || null);

  const threads = threadMap?.get?.(channelId);
  if (!threads || typeof threads.keys !== 'function') {
    return state;
  }

  for (const threadId of threads.keys()) {
    markRecord(startupBacklogByLocation.get(String(threadId || '').trim()) || null);
  }

  return state;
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

  const messageCount =
    Number(thread?.messageCount ?? thread?.message_count ?? NaN);
  if (Number.isFinite(messageCount) && messageCount >= 0) {
    return messageCount;
  }

  return null;
}

function calculateThreadRoughEstimate(threadMap, store) {
  let estimatedTotal = 0;
  let estimatedRemaining = 0;
  let threadCountWithEstimate = 0;

  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      const expected = getThreadApiMessageCount(thread);
      if (!Number.isFinite(expected) || expected < 0) {
        continue;
      }
      const total = Math.max(0, Number(expected));
      estimatedTotal += total;
      threadCountWithEstimate += 1;

      const checkpoint = store.getCheckpoint(thread.id) || {};
      const scanned = Math.max(0, Number(checkpoint.messageCount || 0));
      estimatedRemaining += Math.max(0, total - scanned);
    }
  }

  return {
    estimatedTotal,
    estimatedRemaining,
    threadCountWithEstimate
  };
}

function seedThreadEstimateCheckpoints(threadMap, store) {
  let created = 0;
  for (const threads of threadMap.values()) {
    for (const thread of threads.values()) {
      const expected = getThreadApiMessageCount(thread);
      if (!Number.isFinite(expected) || expected < 0) {
        continue;
      }

      const existing = store.getCheckpoint(thread.id) || {};
      const hasExpected = Number.isFinite(Number(existing.expectedTotalMessages));
      const hasName = String(existing.name || '').trim().length > 0;
      const hasType = String(existing.type || '').trim().length > 0;
      const hasParent = existing.parentId != null;
      if (hasExpected && hasName && hasType && hasParent) {
        continue;
      }

      store.upsertCheckpoint(thread.id, {
        id: thread.id,
        type: 'thread',
        name: String(existing.name || thread.name || `thread-${thread.id}`),
        parentId: existing.parentId ?? thread.parentId ?? null,
        expectedTotalMessages: Number(expected)
      });
      created += 1;
    }
  }
  return created;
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

function collectChildThreadCheckpointState(channelId, threadMap, store, ignoredIds = new Set()) {
  const state = {
    hasAnyHistory: false,
    hasIncomplete: false,
    hasMessages: false,
    oldestResumeBeforeId: ''
  };
  const threads = threadMap?.get?.(channelId);
  if (!threads || typeof threads.values !== 'function') {
    return state;
  }

  for (const thread of threads.values()) {
    const threadId = String(thread?.id || '').trim();
    if (!threadId || ignoredIds.has(threadId) || ignoredIds.has(String(thread?.parentId || '').trim())) {
      continue;
    }

    const checkpoint = store.getCheckpoint(threadId) || {};
    const hasCheckpoint = Object.keys(checkpoint || {}).length > 0;
    if (!hasCheckpoint) {
      continue;
    }

    state.hasAnyHistory = true;
    if (Math.max(0, Number(checkpoint.messageCount || 0)) > 0) {
      state.hasMessages = true;
    }

    const resumeBeforeId = String(checkpoint.resumeBeforeId || '').trim();
    const hasResumeCursor = Boolean(resumeBeforeId);
    const hasBoundary = hasStoredBoundaryForCheckpoint(checkpoint);
    const hasMessages = Math.max(0, Number(checkpoint.messageCount || 0)) > 0;
    const headBoundaryStillMatches = currentHeadMatchesStoredBoundary(thread, checkpoint);
    const treatTrustedBoundaryAsComplete = Boolean(
      !Boolean(checkpoint.completed) &&
      !Boolean(checkpoint.needsRetry) &&
      !hasResumeCursor &&
      hasBoundary &&
      hasMessages &&
      headBoundaryStillMatches
    );

    if (resumeBeforeId) {
      if (!state.oldestResumeBeforeId) {
        state.oldestResumeBeforeId = resumeBeforeId;
      } else {
        try {
          if (BigInt(resumeBeforeId) < BigInt(state.oldestResumeBeforeId)) {
            state.oldestResumeBeforeId = resumeBeforeId;
          }
        } catch {
          if (resumeBeforeId < state.oldestResumeBeforeId) {
            state.oldestResumeBeforeId = resumeBeforeId;
          }
        }
      }
    }

    if (
      (!Boolean(checkpoint.completed) && !treatTrustedBoundaryAsComplete) ||
      Boolean(checkpoint.needsRetry) ||
      hasResumeCursor
    ) {
      state.hasIncomplete = true;
    }
  }

  return state;
}

function classifyHistoryBackfillChannel(channel, store, options = {}) {
  const channelId = String(channel?.id || '').trim();
  const ignoredIds = options.ignoredIds || new Set();
  const childThreadState = collectChildThreadCheckpointState(channelId, options.threadMap, store, ignoredIds);
  const liveUpdatedLocationIds = options.liveCaptureState?.updatedLocationIds;
  const startupBacklogState = collectStartupBacklogState(
    channelId,
    options.threadMap,
    options.startupBacklogByLocation
  );
  const checkpoint = store.getCheckpoint(channelId) || {};
  const hasCheckpoint = Object.keys(checkpoint || {}).length > 0;
  const isCompleted = Boolean(checkpoint.completed);
  const hasResumeCursor = Boolean(String(checkpoint.resumeBeforeId || '').trim());
  const hasBoundary = hasStoredBoundaryForCheckpoint(checkpoint);
  const hasMessages =
    Math.max(0, Number(checkpoint.messageCount || 0)) > 0 ||
    childThreadState.hasMessages;
  const hasAnyPersistedHistory = hasCheckpoint || childThreadState.hasAnyHistory;
  const isThreadOnlyParent = isThreadOnlyParentChannel(channel);
  const isNewLocation =
    !hasAnyPersistedHistory ||
    (!hasBoundary && !hasMessages && !hasResumeCursor && !isCompleted && !childThreadState.hasIncomplete);
  const backlogTouched = Boolean(
    startupBacklogState.hasTouched ||
    liveUpdatedLocationIds?.has?.(channelId) ||
    Array.from(options.threadMap?.get?.(channelId)?.keys?.() || []).some((threadId) => liveUpdatedLocationIds?.has?.(threadId))
  );
  const headBoundaryStillMatches = currentHeadMatchesStoredBoundary(channel, checkpoint);
  const treatThreadOnlyParentAsComplete = Boolean(
    isThreadOnlyParent &&
    !hasCheckpoint &&
    childThreadState.hasAnyHistory &&
    !childThreadState.hasIncomplete &&
    !backlogTouched
  );
  const treatTrustedBoundaryAsComplete = Boolean(
    !isCompleted &&
    !Boolean(checkpoint?.needsRetry) &&
    !hasResumeCursor &&
    hasBoundary &&
    hasMessages &&
    headBoundaryStillMatches &&
    !childThreadState.hasIncomplete &&
    !backlogTouched
  );
  const effectiveCompleted = isCompleted || treatThreadOnlyParentAsComplete || treatTrustedBoundaryAsComplete;
  const isIncomplete = !effectiveCompleted && (
    childThreadState.hasIncomplete ||
    hasCheckpoint ||
    (hasAnyPersistedHistory && !isThreadOnlyParent)
  );

  let priority = 99;
  if (isIncomplete) {
    priority = 0;
  } else if (isNewLocation) {
    priority = 1;
  }

  return {
    channel,
    priority,
    checkpoint,
    childThreadState,
    backlogTouched,
    headBoundaryStillMatches,
    treatThreadOnlyParentAsComplete,
    treatTrustedBoundaryAsComplete,
    isNewLocation,
    isIncomplete,
    effectiveCompleted
  };
}

function summarizeHistoryBackfillQueue(allChannels, store, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  const normalizedOnly = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const startupBacklogByLocation = normalizeStartupBacklogRecords(options.startupBacklogRecords);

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

    const classified = classifyHistoryBackfillChannel(channel, store, {
      ...options,
      startupBacklogByLocation
    });
    if (classified.priority >= 99) {
      completed += 1;
      continue;
    }

    total += 1;
    if (classified.isNewLocation) {
      full += 1;
    } else if (classified.isIncomplete) {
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

function buildHistoryBackfillQueue(allChannels, store, options = {}) {
  const ignoredIds = options.ignoredIds || new Set();
  const onlyChannelId = String(options.singleChannelModeChannelId || options.onlyChannelId || '').trim() || null;
  const startupBacklogByLocation = normalizeStartupBacklogRecords(options.startupBacklogRecords);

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

    const classified = classifyHistoryBackfillChannel(channel, store, {
      ...options,
      startupBacklogByLocation
    });
    if (classified.priority >= 99) {
      continue;
    }
    scoped.push(classified);
  }

  scoped.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }

    if (a.backlogTouched !== b.backlogTouched) {
      return a.backlogTouched ? -1 : 1;
    }

    const aResumeId = String(a.checkpoint?.resumeBeforeId || a.childThreadState?.oldestResumeBeforeId || '').trim();
    const bResumeId = String(b.checkpoint?.resumeBeforeId || b.childThreadState?.oldestResumeBeforeId || '').trim();
    const aResumeTs = aResumeId
      ? Helper.snowflakeToTimestampMs(aResumeId)
      : Number.MAX_SAFE_INTEGER;
    const bResumeTs = bResumeId
      ? Helper.snowflakeToTimestampMs(bResumeId)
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

module.exports = {
  collectRetryTargets,
  getThreadApiMessageCount,
  calculateThreadRoughEstimate,
  seedThreadEstimateCheckpoints,
  getRetryPendingCounts,
  summarizeHistoryBackfillQueue,
  classifyHistoryBackfillChannel,
  buildHistoryBackfillQueue
};
