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

function upsertThreadReport(channelsReport, parentChannel, threadReport, toChannelDescriptor) {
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

function getOrCreateThreadCollection(parentThreadMap, parentId) {
  if (!parentThreadMap.has(parentId)) {
    parentThreadMap.set(parentId, new Map());
  }
  return parentThreadMap.get(parentId);
}

module.exports = {
  queueReadStateRecord,
  upsertChannelReport,
  upsertThreadReport,
  getOrCreateThreadCollection
};
