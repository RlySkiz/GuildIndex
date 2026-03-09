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

    const shouldSeedLocation = totalNewMessages > 0 || boundaryIds.length > 0;
    if (!shouldSeedLocation) {
      continue;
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

function ensureParentChannelForThread(record, channelsReport, reportIndex, options = {}) {
  const ChannelType = options.ChannelType;
  const parentId = record.parentId;
  if (!parentId) {
    const orphanId = `orphan-parent-${record.channelId}`;
    if (!reportIndex.channelById.has(orphanId)) {
      const orphan = createEmptyChannelReport({
        id: orphanId,
        name: 'orphan-thread-parent',
        type: ChannelType?.GuildText ?? null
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
      type: ChannelType?.GuildText ?? null
    });
    channelsReport.push(channel);
    reportIndex.channelById.set(channel.id, channel);
  }

  return reportIndex.channelById.get(parentId);
}

function ensureReportTarget(record, channelsReport, reportIndex, options = {}) {
  if (record.isThread) {
    if (!reportIndex.threadById.has(record.channelId)) {
      const parentChannel = ensureParentChannelForThread(record, channelsReport, reportIndex, options);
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
  onEmojiAssetRefs = null,
  options = {}
) {
  const snowflakeToBigInt = options.snowflakeToBigInt;
  const applyArtifactAnalysisToStats = options.applyArtifactAnalysisToStats;
  const updateTopLocationStats = options.updateTopLocationStats;
  const updateTopReactedMessages = options.updateTopReactedMessages;
  const ensureReportTargetFn = options.ensureReportTarget || ensureReportTarget;

  if (isRecordIgnored(record, ignoredIds, onlyChannelId)) {
    liveCaptureState.totalSkippedIgnored += 1;
    return false;
  }

  const target = ensureReportTargetFn(record, channelsReport, reportIndex, options);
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

function getSortedUpdatedLocationIds(liveCaptureState, sortSnowflakesAscendingFn) {
  const ids = [...(liveCaptureState?.updatedLocationIds || new Set())]
    .map((id) => String(id || '').trim())
    .filter(Boolean);

  return sortSnowflakesAscendingFn(ids.map((id) => ({ id }))).map((entry) => String(entry.id));
}

function hasNonSyntheticQueuedRecordsForLocation(liveCaptureState, locationId) {
  const normalized = String(locationId || '').trim();
  if (!normalized) {
    return false;
  }

  for (const record of liveCaptureState?.queue?.values?.() || []) {
    if (String(record?.channelId || '').trim() !== normalized) {
      continue;
    }
    const recordId = String(record?.id || '').trim();
    if (!recordId.startsWith(`idle-location:${normalized}`)) {
      return true;
    }
  }

  return false;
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
  const isMessageContainerChannel = options.isMessageContainerChannel;
  let added = 0;

  for (const channel of Array.isArray(allChannels) ? allChannels : []) {
    const channelId = String(channel?.id || '').trim();
    if (!channelId || typeof isMessageContainerChannel !== 'function' || !isMessageContainerChannel(channel)) {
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
  const isMessageContainerChannel = options.isMessageContainerChannel;
  const executeWithRateLimitRetry = options.executeWithRateLimitRetry;
  const locations = [];

  for (const channel of Array.isArray(allChannels) ? allChannels : []) {
    if (!channel?.id || typeof isMessageContainerChannel !== 'function' || !isMessageContainerChannel(channel)) {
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

async function drainLiveCaptureUntilSettled(channelsReport, liveCaptureState, runningStats, options = {}) {
  const buildReportIndex = options.buildReportIndex;
  const sortSnowflakesAscending = options.sortSnowflakesAscending;
  const applyLiveRecordToReport = options.applyLiveRecordToReport;
  const decreaseLivePendingMessages = options.decreaseLivePendingMessages;
  const sleep = options.sleep;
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
  const buildReportIndex = options.buildReportIndex;
  const getSortedUpdatedLocationIds = options.getSortedUpdatedLocationIds;
  const ensureReportTarget = options.ensureReportTarget;
  const snowflakeToBigInt = options.snowflakeToBigInt;
  const executeWithRateLimitRetry = options.executeWithRateLimitRetry;
  const sortSnowflakesAscending = options.sortSnowflakesAscending;
  const recordRunBoundaryNewestCandidate = options.recordRunBoundaryNewestCandidate;
  const decreaseLivePendingMessages = options.decreaseLivePendingMessages;
  const createMessageRecord = options.createMessageRecord;
  const extractMessageReactions = options.extractMessageReactions;
  const applyLiveRecordToReport = options.applyLiveRecordToReport;
  const persistFirstBoundaryTempForLocation = options.persistFirstBoundaryTempForLocation;
  const persistFirstBoundaryForLocation = options.persistFirstBoundaryForLocation;
  const loadFirstBoundaryForLocation = options.loadFirstBoundaryForLocation;
  const queueReadStateRecord = options.queueReadStateRecord;
  const resolveLocationUncertaintyBoundary = options.resolveLocationUncertaintyBoundary;
  const isMessageContainerChannel = options.isMessageContainerChannel;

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
  const includeContent = options.includeContent !== false;
  const includeMessageText = Boolean(options.includeMessageText);
  const includeRawPayload = Boolean(options.includeRawPayload);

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

    const hasReliableBaseline = Boolean(baselineNewestSeenBig) || firstBoundaryIds.size > 0;
    if (!hasReliableBaseline) {
      if (!hasNonSyntheticQueuedRecordsForLocation(liveCaptureState, locationId)) {
        liveCaptureState.updatedLocationIds.delete(locationId);
        resolveLocationUncertaintyBoundary(liveCaptureState, locationId);
      }
      continue;
    }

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

        const record = createMessageRecord(message, {
          includeContent,
          includeMessageText,
          includeRawPayload,
          extractMessageReactions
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

    if (
      !hasNonSyntheticQueuedRecordsForLocation(liveCaptureState, locationId) &&
      !liveCaptureState?.uncertaintyLocationIds?.has(locationId)
    ) {
      liveCaptureState.updatedLocationIds.delete(locationId);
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

module.exports = {
  createLiveCaptureState,
  createEmptyChannelReport,
  createEmptyThreadReport,
  buildReportIndex,
  ensureParentChannelForThread,
  ensureReportTarget,
  isRecordIgnored,
  applyLiveRecordToReport,
  getLivePendingMessageCount,
  decreaseLivePendingMessages,
  enqueueLiveMessage,
  pruneLiveCaptureByMessageId,
  pruneLiveCaptureByLocation,
  getSortedUpdatedLocationIds,
  resolveLocationUncertaintyBoundary,
  seedUpdatedLocationsForSafeguard,
  probeNewestMessagesAgainstCheckpointBoundaries,
  drainLiveCaptureUntilSettled,
  drainLiveChannelUpdates
};
