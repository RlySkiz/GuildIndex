function createLiveEventHandlers(context = {}) {
  const {
    config,
    store,
    onlyChannelId,
    ignoredIds,
    deletedLocationIds,
    messageAccounting,
    threadMap,
    liveCaptureState,
    getCancellationRequested,
    getAllChannels,
    setAllChannels,
    getHistoryBackfillQueue,
    setHistoryBackfillQueue,
    getChannelsReport,
    setChannelsReport,
    getHistoryBackfillChannelsTotal,
    setHistoryBackfillChannelsTotal,
    enqueueLiveMessage,
    createMessageRecord,
    extractMessageReactions,
    pruneLiveCaptureByMessageId,
    pruneLiveCaptureByLocation,
    removeLocationStorage,
    isScannableParentChannel,
    decrementReportTargetFromRecord,
    removeArtifactAnalysisFromStats,
    updateTopLocationStats,
    updateTopReactedMessages,
    decrementCheckpointFromRecord,
    runningStats,
    scanCommandName,
    maxDynamicRps,
    enableInternalRateCommand,
    getRequestPacer,
    getPermissionsBitField
  } = context;

  const removeAccountedRecord = (entry) => {
    if (!entry?.record) {
      return;
    }

    const channelsReport = getChannelsReport();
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

  const onMessageCreate = (message) => {
    if (getCancellationRequested()) {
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
        Promise.resolve(config.onLiveRecordObserved(liveRecord)).catch(() => {});
      }
    }

    const persisted = createMessageRecord(message, {
      includeContent: config.includeContent,
      includeMessageText: config.includeMessageText,
      includeRawPayload: config.includeRawPayload,
      extractMessageReactions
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
    const parts = content.split(/\s+/g).filter(Boolean);
    const commandLower = scanCommandName.toLowerCase();

    if (parts[0]?.toLowerCase() !== commandLower || parts[1]?.toLowerCase() !== 'set' || parts[2]?.toLowerCase() !== 'rate') {
      return;
    }

    const PermissionsBitField = getPermissionsBitField();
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

    const requestPacer = getRequestPacer();
    const changed = requestPacer?.setRequestsPerSecond?.(requestedRps);
    if (!changed) {
      void message.reply('Failed to update scan speed.');
      return;
    }

    void message.reply(`Scan speed updated to ${requestPacer.getRequestsPerSecond().toFixed(2)} req/sec (max ${maxDynamicRps}).`);
  };

  const onMessageDelete = (message) => {
    if (getCancellationRequested()) {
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

  const onChannelCreate = (channel) => {
    if (!channel || channel.guildId !== config.guildId || channel.isThread?.()) {
      return;
    }
    if (!isScannableParentChannel(channel)) {
      return;
    }

    const allChannels = getAllChannels();
    if (allChannels.some((item) => item.id === channel.id)) {
      return;
    }

    const nextChannels = [...allChannels, channel];
    setAllChannels(nextChannels);

    const channelId = String(channel.id || '').trim();
    const parentId = String(channel.parentId || '').trim();
    const inScope = onlyChannelId
      ? (channelId === onlyChannelId || parentId === onlyChannelId)
      : (!ignoredIds.has(channelId) && !ignoredIds.has(parentId));
    if (inScope) {
      setHistoryBackfillChannelsTotal(Math.max(0, Number(getHistoryBackfillChannelsTotal() || 0) + 1));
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
      setHistoryBackfillChannelsTotal(Math.max(0, Number(getHistoryBackfillChannelsTotal() || 0) - 1));
    }

    setAllChannels(getAllChannels().filter((item) => item.id !== channelId));
    setHistoryBackfillQueue(getHistoryBackfillQueue().filter((item) => item.id !== channelId));
    threadMap.delete(channelId);
    setChannelsReport(
      getChannelsReport()
        .filter((item) => item.id !== channelId)
        .map((item) => ({
          ...item,
          threads: (item.threads || []).filter((thread) => thread.parentId !== channelId)
        }))
    );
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
    setHistoryBackfillQueue(getHistoryBackfillQueue().filter((item) => item.id !== threadId));
    liveCaptureState.updatedLocationIds.delete(threadId);

    if (thread.parentId && threadMap.has(thread.parentId)) {
      threadMap.get(thread.parentId).delete(threadId);
    }

    const nextChannelsReport = getChannelsReport().map((channel) => ({
      ...channel,
      threads: (channel.threads || []).filter((item) => item.id !== threadId)
    }));
    setChannelsReport(nextChannelsReport);
    store.removeCheckpoint(threadId);
    void removeLocationStorage(store.messagesRootPath, {
      channelId: threadId,
      parentId: thread.parentId || null
    }).catch(() => {});

    store.touchRunUpdatedAt();
    void store.saveStateQueued();
  };

  return {
    onMessageCreate,
    onMessageDelete,
    onChannelCreate,
    onChannelDelete,
    onThreadCreate,
    onThreadDelete
  };
}

module.exports = {
  createLiveEventHandlers
};
