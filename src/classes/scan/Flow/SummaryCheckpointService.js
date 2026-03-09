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

module.exports = {
  calculateSummary,
  persistReportTotalsToCheckpoints
};
