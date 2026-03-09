const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/idle' });

function createService(context = {}) {
  const {
    config,
    client,
    controlStore,
    buildStatusContent,
    runIdleEmojiSyncMaintenance,
    readScanState,
    readRecentStoredMessageRecords,
    readFirstKnownScanStartMs,
    resolveInitialBacklogApproximation,
    fetchCheckpointCatchupMessages,
    isMessageContainerChannel,
    formatDiscordFullTime,
    createIdleLiveRecord,
    isValidSnowflake,
    shouldCheckDepth,
    formatBytes,
    getActiveScanPromise,
    isShuttingDown,
    getSlashCommandName,
    getActiveIgnoredIds,
    getActiveSingleChannelModeChannelId,
    getActiveCompactMode,
    getActiveTopCustomEmojiOnly,
    getActiveTopAmounts,
    getRuntimeStatusUpdateIntervalMs
  } = context;

  let liveBuffer = [];
  let flushPromise = null;
  let liveBufferFlushTimer = null;
  let idleStatusUpdateInterval = null;
  let idleEmojiSyncInterval = null;
  let idleEmojiSyncInFlight = false;
  let idleStatusUpdateInFlight = false;
  let idleStatusDirty = true;
  let idleStatusLastUpdatedAt = 0;
  let idleStatsRecheckPromise = null;
  let idleStatsRecheckDone = false;
  const enableIdleStatusAutoUpdates = Boolean(config.idleStatusAutoUpdates);

  const idleStatusCache = {
    reportMtimeMs: 0,
    guildName: null,
    baseTotalMessages: 0,
    idleStartedAtMs: null,
    scanStartedAtMs: null,
    scanFinishedAtMs: null,
    guildCreatedAtMs: null
  };

  const markIdleStatusDirty = () => {
    idleStatusDirty = true;
  };

  const flushLiveBuffer = async () => {
    if (!liveBuffer.length) {
      return;
    }

    if (flushPromise) {
      await flushPromise;
    }

    const chunk = liveBuffer;
    liveBuffer = [];
    flushPromise = controlStore.appendLiveRecords(chunk).finally(() => {
      flushPromise = null;
    });
    await flushPromise;
  };

  const scheduleLiveBufferFlush = (delayMs = 5000) => {
    if (liveBufferFlushTimer || isShuttingDown()) {
      return;
    }
    const delay = Math.max(250, Number(delayMs || 5000));
    liveBufferFlushTimer = setTimeout(async () => {
      liveBufferFlushTimer = null;
      if (!liveBuffer.length) {
        return;
      }
      try {
        await flushLiveBuffer();
        markIdleStatusDirty();
        if (enableIdleStatusAutoUpdates && !getActiveScanPromise()) {
          void updateIdleStatusMessage();
        }
      } catch {
      }
    }, delay);
  };

  const readIdleStatusBase = async () => {
    try {
      const stat = await fs.stat(config.outputPath);
      const mtimeMs = Number(stat.mtimeMs || 0);
      if (mtimeMs > 0 && mtimeMs === idleStatusCache.reportMtimeMs) {
        return idleStatusCache;
      }

      const raw = await fs.readFile(config.outputPath, 'utf8');
      const parsed = JSON.parse(raw);
      const runtimeHistoryMessages = Math.max(
        0,
        Number(parsed?.runtime?.stats?.historyMessagesScanned || 0)
      );
      const runtimeLiveMessages = Math.max(
        0,
        Number(parsed?.runtime?.stats?.liveMessagesApplied || 0)
      );
      const baseTotalMessages = Math.max(
        Number(parsed?.summary?.totalMessages || 0),
        Number(parsed?.runtime?.reportSummary?.totalMessages || 0),
        runtimeHistoryMessages + runtimeLiveMessages
      );
      let guildName = String(parsed?.guild?.name || client.user?.username || 'Unknown Guild');
      const scanStartedAtMs = Date.parse(String(parsed?.metadata?.scannedStartedAt || '')) || 0;
      const scanFinishedAtMs = Date.parse(String(parsed?.metadata?.scannedFinishedAt || '')) || Date.now();
      const idleStartedAtMs = scanFinishedAtMs;
      let guildCreatedAtMs = Date.parse(String(parsed?.guild?.created || '')) || 0;

      if (guildCreatedAtMs <= 0 || !parsed?.guild?.name) {
        try {
          const guild = client.guilds.cache.get(config.guildId) || await client.guilds.fetch(config.guildId);
          if (guild) {
            guildName = String(guild.name || guildName);
            guildCreatedAtMs = Math.max(guildCreatedAtMs, Number(guild.createdTimestamp || 0));
          }
        } catch {
        }
      }

      idleStatusCache.reportMtimeMs = mtimeMs;
      idleStatusCache.baseTotalMessages = Math.max(0, baseTotalMessages);
      idleStatusCache.guildName = guildName;
      idleStatusCache.idleStartedAtMs = idleStartedAtMs;
      idleStatusCache.scanStartedAtMs = scanStartedAtMs;
      idleStatusCache.scanFinishedAtMs = scanFinishedAtMs;
      if (guildCreatedAtMs > 0) {
        idleStatusCache.guildCreatedAtMs = guildCreatedAtMs;
      }
      return idleStatusCache;
    } catch {
      return idleStatusCache;
    }
  };

  const readIdleTopSnapshot = async () => {
    const topRoot = path.join(path.dirname(config.outputPath), 'top');
    const [emoji, channel, react] = await Promise.all([
      Helper.readJsonIfExists(path.join(topRoot, 'emoji.json')),
      Helper.readJsonIfExists(path.join(topRoot, 'channel.json')),
      Helper.readJsonIfExists(path.join(topRoot, 'react.json'))
    ]);

    return {
      emojis: Array.isArray(emoji?.topEmojisResolved) && emoji.topEmojisResolved.length
        ? emoji.topEmojisResolved
        : (Array.isArray(emoji?.topEmojis) ? emoji.topEmojis : []),
      channels: Array.isArray(channel?.topLocations) ? channel.topLocations : [],
      reacted: Array.isArray(react?.topReactedMessages) ? react.topReactedMessages : []
    };
  };

  const shouldAwaitIdleStatsRepair = (reportSummary = {}, topSnapshot = {}) => {
    const totalMessages = Number(reportSummary?.totalMessages || 0);
    const apiPayloadBytes = Number(reportSummary?.apiPayloadBytes || 0);
    const attachmentCount = Number(reportSummary?.attachmentCount || 0);
    const uniqueEmojiCount = Number(reportSummary?.uniqueEmojiCount || 0);
    const uniqueEmojiAssetBytes = Number(reportSummary?.uniqueEmojiAssetBytes || reportSummary?.uniqueEmojiBytes || 0);
    const hasTopData =
      (Array.isArray(topSnapshot?.emojis) && topSnapshot.emojis.length > 0) ||
      (Array.isArray(topSnapshot?.channels) && topSnapshot.channels.length > 0) ||
      (Array.isArray(topSnapshot?.reacted) && topSnapshot.reacted.length > 0);

    return (
      !idleStatsRecheckDone &&
      (hasTopData || attachmentCount > 0 || uniqueEmojiCount > 0) &&
      (totalMessages <= 0 || apiPayloadBytes <= 0 || (uniqueEmojiCount > 0 && uniqueEmojiAssetBytes <= 0))
    );
  };

  const ensureIdleStatsRecheck = async () => {
    if (!idleStatsRecheckPromise) {
      idleStatsRecheckPromise = (async () => {
        try {
          const localStats = await context.rebuildArtifactStatsFromLocalMessages(config.messagesRootPath);
          if (localStats) {
            idleStatusCache.reportMtimeMs = 0;
            const next = await Helper.readJsonIfExists(config.outputPath);
            if (next && typeof next === 'object') {
              next.summary = next.summary || {};
              next.summary.totalMessages = Math.max(
                Number(next.summary.totalMessages || 0),
                Number(localStats.totalMessages || 0)
              );
              next.summary.attachmentCount = Number(localStats.attachmentCount || 0);
              next.summary.attachmentBytes = Number(localStats.attachmentBytes || 0);
              next.summary.attachmentImageCount = Number(localStats.attachmentImageCount || 0);
              next.summary.attachmentImageBytes = Number(localStats.attachmentImageBytes || 0);
              next.summary.attachmentVideoCount = Number(localStats.attachmentVideoCount || 0);
              next.summary.attachmentVideoBytes = Number(localStats.attachmentVideoBytes || 0);
              next.summary.attachmentOtherCount = Number(localStats.attachmentOtherCount || 0);
              next.summary.attachmentOtherBytes = Number(localStats.attachmentOtherBytes || 0);
              next.summary.gifCount = Number(localStats.gifCount || 0);
              next.summary.gifBytes = Number(localStats.gifBytes || 0);
              next.summary.stickerCount = Number(localStats.stickerCount || 0);
              next.summary.stickerBytes = Number(localStats.stickerBytes || 0);
              next.summary.emojiCount = Number(localStats.emojiCount || 0);
              next.summary.reactionEmojiCount = Number(localStats.reactionEmojiCount || 0);
              next.summary.apiPayloadBytes = Number(localStats.apiPayloadBytes || 0);
              next.summary.uniqueEmojiCount = Math.max(
                Number(next.summary.uniqueEmojiCount || 0),
                Number(localStats.uniqueEmojiCount || 0)
              );
              next.summary.uniqueEmojiAssetBytes = Math.max(
                Number(next.summary.uniqueEmojiAssetBytes || next.summary.uniqueEmojiBytes || 0),
                Number(localStats.uniqueEmojiAssetBytes || 0)
              );
              next.summary.totalEstimatedBytes = Math.max(
                Number(next.summary.totalEstimatedBytes || 0),
                Number(localStats.totalEstimatedBytes || 0),
                Number(localStats.apiPayloadBytes || 0) +
                  Number(localStats.attachmentBytes || 0) +
                  Number(localStats.uniqueEmojiAssetBytes || 0)
              );
              await Helper.writeJsonAtomic(config.outputPath, next);
            }
          }
        } catch {
        } finally {
          idleStatsRecheckDone = true;
          idleStatsRecheckPromise = null;
        }
      })();
    }

    await idleStatsRecheckPromise;
  };

  const updateIdleStatusMessage = async () => {
    if (idleStatusUpdateInFlight || getActiveScanPromise() || isShuttingDown()) {
      return;
    }

    const now = Date.now();
    const minIntervalMs = 60_000;
    if (!idleStatusDirty && (now - idleStatusLastUpdatedAt) < minIntervalMs) {
      return;
    }

    idleStatusUpdateInFlight = true;
    try {
      const statusTarget = controlStore.getStatusMessage();
      if (!statusTarget?.channelId || !statusTarget?.messageId) {
        return;
      }

      const idleBase = await readIdleStatusBase();
      const persistedBacklogMessages = Number(controlStore.getLiveBacklogMessageCount?.() || 0);
      const inMemoryBacklogMessages = Number(liveBuffer.length || 0);
      const backlog = Math.max(0, persistedBacklogMessages + inMemoryBacklogMessages);
      const topSnapshot = await readIdleTopSnapshot();
      let report = await Helper.readJsonIfExists(config.outputPath);
      let reportSummary = report?.summary || report?.runtime?.reportSummary || {};
      const reportMetadata = report?.metadata || {};
      const artifactStats = reportMetadata?.artifactStats || {};
      const guildCreatedAtMs = Number(idleBase.guildCreatedAtMs || 0) || null;
      const suppressTopChannels = Boolean(getActiveSingleChannelModeChannelId());
      const topIgnoredIds = getActiveIgnoredIds();
      const topAmounts = getActiveTopAmounts();
      const useCompactMode = Boolean(getActiveCompactMode());

      if (shouldAwaitIdleStatsRepair(reportSummary, topSnapshot)) {
        await ensureIdleStatsRecheck();
        report = await Helper.readJsonIfExists(config.outputPath);
        reportSummary = report?.summary || report?.runtime?.reportSummary || {};
      }

      const runtimeStats = report?.runtime?.stats || {};
      const currentTotalMessages = Math.max(
        idleBase.baseTotalMessages,
        Number(reportSummary?.totalMessages || 0),
        Math.max(0, Number(runtimeStats?.historyMessagesScanned || 0)) +
          Math.max(0, Number(runtimeStats?.liveMessagesApplied || 0))
      );

      const firstKnownScanStartMs = await readFirstKnownScanStartMs(config.statePath, config.snapshotPath);
      const liveCountLabel = backlog > 0
        ? `${backlog}${getActiveScanPromise() ? '' : '+'}`
        : '0';

      const content = buildStatusContent({
        guildName: idleBase.guildName || report?.guild?.name || 'Unknown Guild',
        guildCreatedAtMs,
        phase: `Idle - Reached after ${formatIdleReachedAfter(idleBase.scanStartedAtMs, idleBase.scanFinishedAtMs)}`,
        startedAt: idleBase.scanStartedAtMs || firstKnownScanStartMs || Date.now(),
        stats: {
          totalMessages: currentTotalMessages,
          historyMessagesScanned: currentTotalMessages,
          liveMessagesApplied: 0,
          totalEstimatedBytes: Number(reportSummary?.totalEstimatedBytes || runtimeStats?.totalEstimatedBytes || 0),
          attachmentCount: Number(reportSummary?.attachmentCount || runtimeStats?.attachmentCount || 0),
          attachmentBytes: Number(reportSummary?.attachmentBytes || runtimeStats?.attachmentBytes || 0),
          attachmentImageCount: Number(reportSummary?.attachmentImageCount || runtimeStats?.attachmentImageCount || 0),
          attachmentImageBytes: Number(reportSummary?.attachmentImageBytes || runtimeStats?.attachmentImageBytes || 0),
          attachmentVideoCount: Number(reportSummary?.attachmentVideoCount || runtimeStats?.attachmentVideoCount || 0),
          attachmentVideoBytes: Number(reportSummary?.attachmentVideoBytes || runtimeStats?.attachmentVideoBytes || 0),
          attachmentOtherCount: Number(reportSummary?.attachmentOtherCount || runtimeStats?.attachmentOtherCount || 0),
          attachmentOtherBytes: Number(reportSummary?.attachmentOtherBytes || runtimeStats?.attachmentOtherBytes || 0),
          gifCount: Number(reportSummary?.gifCount || runtimeStats?.gifCount || 0),
          gifBytes: Number(reportSummary?.gifBytes || runtimeStats?.gifBytes || 0),
          stickerCount: Number(reportSummary?.stickerCount || runtimeStats?.stickerCount || 0),
          stickerBytes: Number(reportSummary?.stickerBytes || runtimeStats?.stickerBytes || 0),
          emojiCount: Number(reportSummary?.emojiCount || runtimeStats?.emojiCount || 0),
          reactionEmojiCount: Number(reportSummary?.reactionEmojiCount || runtimeStats?.reactionEmojiCount || 0),
          uniqueEmojiCount: Number(reportSummary?.uniqueEmojiCount || runtimeStats?.uniqueEmojiCount || 0),
          uniqueEmojiAssetBytes: Number(
            reportSummary?.uniqueEmojiAssetBytes ||
            reportSummary?.uniqueEmojiBytes ||
            artifactStats?.uniqueEmojiAssetBytes ||
            runtimeStats?.uniqueEmojiAssetBytes ||
            0
          ),
          apiPayloadBytes: Number(reportSummary?.apiPayloadBytes || runtimeStats?.apiPayloadBytes || 0)
        },
        channelsDone: Number(reportSummary?.channelCount || 0),
        channelsTotal: Number(reportSummary?.channelCount || 0),
        queueSize: 0,
        liveSentMessages: liveCountLabel,
        targetRps: null,
        rateLimitPressurePct: null,
        threadsDone: Number(reportSummary?.threadCount || 0),
        threadsTotal: Number(reportSummary?.threadCount || 0),
        suppressTopChannels,
        scopeChannelId: getActiveSingleChannelModeChannelId(),
        scopeCreatedAtMs: null,
        topIgnoredIds,
        forceCompactMode: useCompactMode,
        topCustomEmojiOnly: Boolean(getActiveTopCustomEmojiOnly()),
        topAmounts,
        topEmojiEntries: Array.isArray(topSnapshot?.emojis) ? topSnapshot.emojis : [],
        topLocationEntries: Array.isArray(topSnapshot?.channels) ? topSnapshot.channels : [],
        topReactedMessageEntries: Array.isArray(topSnapshot?.reacted) ? topSnapshot.reacted : [],
        topPosterEntries: []
      });

      const channel = await client.channels.fetch(statusTarget.channelId);
      if (!channel?.isTextBased?.()) {
        return;
      }

      const statusMessage = await channel.messages.fetch(statusTarget.messageId);
      await statusMessage.edit({ content });
      idleStatusDirty = false;
      idleStatusLastUpdatedAt = Date.now();
    } catch {
    } finally {
      idleStatusUpdateInFlight = false;
    }
  };

  const runIdleStartupCatchup = async () => {
    const checkpoints = await readScanState(config.checkpointsPath);
    const checkpointEntries = Object.values(checkpoints).filter((cp) => cp?.id && cp?.newestSeenId);
    if (!checkpointEntries.length) {
      return;
    }

    let catchupCount = 0;
    const catchupRecords = [];

    const guild = await client.guilds.fetch(config.guildId);
    const singleChannelModeChannelId = String(getActiveSingleChannelModeChannelId() || '').trim() || null;

    for (const checkpoint of checkpointEntries) {
      if (
        singleChannelModeChannelId &&
        String(checkpoint.id || '') !== singleChannelModeChannelId &&
        String(checkpoint.parentId || '') !== singleChannelModeChannelId
      ) {
        continue;
      }

      if (getActiveIgnoredIds().has(checkpoint.id) || getActiveIgnoredIds().has(checkpoint.parentId)) {
        continue;
      }

      let channel;
      try {
        channel = await guild.channels.fetch(checkpoint.id);
      } catch {
        channel = null;
      }

      if (!channel || !isMessageContainerChannel(channel) || !channel.messages?.fetch) {
        continue;
      }

      try {
        const caughtMessages = await fetchCheckpointCatchupMessages(channel, checkpoint.newestSeenId);
        for (const message of caughtMessages) {
          catchupRecords.push(createIdleLiveRecord(message));
        }
        catchupCount += caughtMessages.length;
      } catch {
      }
    }

    if (catchupRecords.length) {
      await controlStore.appendLiveRecords(catchupRecords);
    }

    if (catchupCount > 0) {
      logger.info(`Idle startup catchup (startup-only) added ${catchupCount} message(s) to live backlog.`);
    }
  };

  const runIdleEmojiSyncMaintenanceTick = async (trigger = 'interval') => {
    if (idleEmojiSyncInFlight || isShuttingDown() || getActiveScanPromise()) {
      return;
    }

    idleEmojiSyncInFlight = true;
    try {
      const result = await runIdleEmojiSyncMaintenance({
        ...config,
        client,
        shouldCancel: () => isShuttingDown() || Boolean(getActiveScanPromise())
      });

      if (!result?.applied) {
        return;
      }

      const deleted = Number(result?.deleted || 0);
      const created = Number(result?.created || 0);
      const remainingDeletes = Number(result?.remainingQueuedDeletes || 0);
      const remainingCreates = Number(result?.remainingDeferredCreates || 0);
      const didWork = deleted > 0 || created > 0;
      if (didWork || trigger !== 'interval') {
        logger.info(
          `emoji-sync idle ${trigger}: created=${created}, deleted=${deleted}, ` +
          `remaining-deletes=${remainingDeletes}, remaining-creates=${remainingCreates}`
        );
      }

      if (Array.isArray(result?.errors) && result.errors.length > 0) {
        const lastError = String(result.errors[result.errors.length - 1] || '').trim();
        if (lastError) {
          logger.warn(`emoji-sync idle last warning: ${lastError}`);
        }
      }
    } catch (error) {
      if (error?.message === '__SCAN_CANCELLED__') {
        return;
      }
      logger.warn(`emoji-sync idle maintenance failed: ${error.message}`);
    } finally {
      idleEmojiSyncInFlight = false;
    }
  };

  const refreshIdleScopeFromCheckpoints = async (reason = 'channel-filter-change') => {
    if (getActiveScanPromise() || isShuttingDown()) {
      return { applied: false, reason: 'scan-active-or-shutdown', added: 0 };
    }

    await flushLiveBuffer();
    liveBuffer = [];
    await controlStore.drainLiveBacklog();

    const before = Number(controlStore.getLiveBacklog().length || 0);
    await runIdleStartupCatchup();
    const after = Number(controlStore.getLiveBacklog().length || 0);

    markIdleStatusDirty();
    await updateIdleStatusMessage();
    logger.info(`idle-refresh refreshed backlog for ${reason}. Added ${Math.max(0, after - before)} message(s).`);

    return {
      applied: true,
      reason,
      added: Math.max(0, after - before)
    };
  };

  const stopIntervals = () => {
    if (liveBufferFlushTimer) {
      clearTimeout(liveBufferFlushTimer);
      liveBufferFlushTimer = null;
    }
    if (idleEmojiSyncInterval) {
      clearInterval(idleEmojiSyncInterval);
      idleEmojiSyncInterval = null;
    }
    if (idleStatusUpdateInterval) {
      clearInterval(idleStatusUpdateInterval);
      idleStatusUpdateInterval = null;
    }
  };

  const startReadyIntervals = () => {
    void runIdleStartupCatchup();
    void runIdleEmojiSyncMaintenanceTick('startup');
    stopIntervals();
    idleEmojiSyncInterval = setInterval(() => {
      void runIdleEmojiSyncMaintenanceTick('interval');
    }, 15_000);
    if (enableIdleStatusAutoUpdates) {
      idleStatusUpdateInterval = setInterval(() => {
        void updateIdleStatusMessage();
      }, Math.max(2000, Math.min(5000, getRuntimeStatusUpdateIntervalMs())));
      markIdleStatusDirty();
      void updateIdleStatusMessage();
    }
  };

  const recordIdleMessage = async (message) => {
    liveBuffer.push(createIdleLiveRecord(message));
    markIdleStatusDirty();
    if (liveBuffer.length >= 20) {
      try {
        await flushLiveBuffer();
        markIdleStatusDirty();
        if (enableIdleStatusAutoUpdates) {
          void updateIdleStatusMessage();
        }
      } catch {
      }
    } else {
      scheduleLiveBufferFlush(2000);
    }
  };

  const recordObservedLiveRecord = async (record) => {
    if (!record || !record.channelId) {
      return;
    }

    liveBuffer.push(record);
    if (liveBuffer.length >= 20) {
      try {
        await flushLiveBuffer();
      } catch {
      }
    } else {
      scheduleLiveBufferFlush(2000);
    }
  };

  const handleIdleDeletion = async (message) => {
    try {
      await flushLiveBuffer();
      await controlStore.removeLiveRecordByMessageId(message.id);
      markIdleStatusDirty();
      if (enableIdleStatusAutoUpdates) {
        void updateIdleStatusMessage();
      }
    } catch {
    }
  };

  const clearBufferedLiveState = async () => {
    await flushLiveBuffer();
    liveBuffer = [];
    await controlStore.drainLiveBacklog();
  };

  return {
    flushLiveBuffer,
    scheduleLiveBufferFlush,
    updateIdleStatusMessage,
    markIdleStatusDirty,
    runIdleStartupCatchup,
    runIdleEmojiSyncMaintenanceTick,
    refreshIdleScopeFromCheckpoints,
    startReadyIntervals,
    stopIntervals,
    recordIdleMessage,
    recordObservedLiveRecord,
    handleIdleDeletion,
    clearBufferedLiveState
  };
}

function formatIdleReachedAfter(scanStartedAtMs, scanFinishedAtMs) {
  const started = Number(scanStartedAtMs || 0);
  const finished = Number(scanFinishedAtMs || 0);
  const elapsedSeconds = Math.max(1, Math.floor((Math.max(finished, started) - started) / 1000));
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

module.exports = {
  createService
};
