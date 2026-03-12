const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');
const {
  mergePersistedSummaryFields,
  repairPersistedUpdaterOutput
} = require('../../scan/Files/OutputService');

const logger = new DebugLogger({ scope: 'bot/idle' });

function createService(context = {}) {
  const {
    config,
    client,
    controlStore,
    buildStatusContent,
    mergeStatusDisplayStats,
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
  let idleStartupCatchupPromise = null;
  let idleEmojiSyncPromise = null;
  let idleStatusUpdatePromise = null;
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

      const parsed = await Helper.readJsonIfExists(config.outputPath);
      if (!parsed || typeof parsed !== 'object') {
        return idleStatusCache;
      }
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
      const scanFinishedAtMs = Date.parse(String(parsed?.metadata?.scannedFinishedAt || '')) || scanStartedAtMs || 0;
      const idleStartedAtMs = scanFinishedAtMs || scanStartedAtMs || 0;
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
              const repaired = repairPersistedUpdaterOutput(next, localStats, new Date().toISOString());
              await Helper.writeJsonAtomic(config.outputPath, repaired);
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

  const buildIdleStatusContent = async (options = {}) => {
    const idleBase = await readIdleStatusBase();
    const persistedBacklogMessages = Number(controlStore.getLiveBacklogMessageCount?.() || 0);
    const inMemoryBacklogMessages = Number(liveBuffer.length || 0);
    const backlog = Math.max(0, persistedBacklogMessages + inMemoryBacklogMessages);
    const topSnapshot = await readIdleTopSnapshot();
    let report = await Helper.readJsonIfExists(config.outputPath);
    let reportSummary = mergePersistedSummaryFields(
      report?.summary && typeof report.summary === 'object' ? report.summary : {},
      report?.runtime?.reportSummary && typeof report.runtime.reportSummary === 'object'
        ? report.runtime.reportSummary
        : {}
    );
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
      reportSummary = mergePersistedSummaryFields(
        report?.summary && typeof report.summary === 'object' ? report.summary : {},
        report?.runtime?.reportSummary && typeof report.runtime.reportSummary === 'object'
          ? report.runtime.reportSummary
          : {}
      );
    }

    const runtimeStats = report?.runtime?.stats || {};
    const displayStats = mergeStatusDisplayStats({
      stats: {
        totalMessages: idleBase.baseTotalMessages,
        historyMessagesScanned: Math.max(
          idleBase.baseTotalMessages,
          Number(runtimeStats?.historyMessagesScanned || 0)
        ),
        liveMessagesApplied: 0,
        totalEstimatedBytes: runtimeStats?.totalEstimatedBytes,
        attachmentCount: runtimeStats?.attachmentCount,
        attachmentBytes: runtimeStats?.attachmentBytes,
        attachmentImageCount: runtimeStats?.attachmentImageCount,
        attachmentImageBytes: runtimeStats?.attachmentImageBytes,
        attachmentVideoCount: runtimeStats?.attachmentVideoCount,
        attachmentVideoBytes: runtimeStats?.attachmentVideoBytes,
        attachmentOtherCount: runtimeStats?.attachmentOtherCount,
        attachmentOtherBytes: runtimeStats?.attachmentOtherBytes,
        gifCount: runtimeStats?.gifCount,
        gifBytes: runtimeStats?.gifBytes,
        stickerCount: runtimeStats?.stickerCount,
        stickerBytes: runtimeStats?.stickerBytes,
        emojiCount: runtimeStats?.emojiCount,
        reactionEmojiCount: runtimeStats?.reactionEmojiCount,
        uniqueEmojiCount: runtimeStats?.uniqueEmojiCount,
        uniqueEmojiAssetBytes: runtimeStats?.uniqueEmojiAssetBytes,
        apiPayloadBytes: runtimeStats?.apiPayloadBytes
      },
      reportSummary,
      artifactStats,
      totalMessagesOverride: Math.max(
        idleBase.baseTotalMessages,
        Number(reportSummary?.totalMessages || 0),
        Math.max(0, Number(runtimeStats?.historyMessagesScanned || 0)) +
          Math.max(0, Number(runtimeStats?.liveMessagesApplied || 0))
      )
    });

    const firstKnownScanStartMs = await readFirstKnownScanStartMs(
      config.statePath,
      config.messagesRootPath
    );
    const liveCountLabel = backlog > 0
      ? `${backlog}${getActiveScanPromise() ? '' : '+'}`
      : '0';

    const phaseOverride = String(options.phaseOverride || '').trim();
    const idleElapsedSeconds = Math.max(
      1,
      Math.floor((Math.max(Number(idleBase.scanFinishedAtMs || 0), Number(idleBase.scanStartedAtMs || 0)) - Number(idleBase.scanStartedAtMs || 0)) / 1000)
    );
    const idlePhaseLabel = `Idle - Reached after ${Helper.formatElapsedDuration(idleElapsedSeconds)}`;
    const phaseLabel = phaseOverride || idlePhaseLabel;
    const usesFrozenIdleElapsed = phaseLabel.toLowerCase().startsWith('idle -');

    return buildStatusContent({
      guildName: idleBase.guildName || report?.guild?.name || 'Unknown Guild',
      guildCreatedAtMs,
      phase: phaseLabel,
      startedAt: options.startedAtOverride || idleBase.scanStartedAtMs || firstKnownScanStartMs || Date.now(),
      phaseElapsedAtMs: options.phaseElapsedAtOverride !== undefined
        ? options.phaseElapsedAtOverride
        : (usesFrozenIdleElapsed ? idleBase.scanFinishedAtMs : undefined),
      suppressScanRate: options.suppressScanRateOverride !== undefined
        ? Boolean(options.suppressScanRateOverride)
        : false,
      stats: displayStats,
      channelsDone: options.channelsDoneOverride !== undefined
        ? options.channelsDoneOverride
        : Number(reportSummary?.channelCount || 0),
      channelsTotal: options.channelsTotalOverride !== undefined
        ? options.channelsTotalOverride
        : Number(reportSummary?.channelCount || 0),
      queueSize: 0,
      liveSentMessages: options.liveSentMessagesOverride !== undefined
        ? options.liveSentMessagesOverride
        : liveCountLabel,
      targetRps: options.targetRpsOverride !== undefined ? options.targetRpsOverride : null,
      rateLimitPressurePct: options.rateLimitPressurePctOverride !== undefined ? options.rateLimitPressurePctOverride : null,
      threadsDone: options.threadsDoneOverride !== undefined
        ? options.threadsDoneOverride
        : Number(reportSummary?.threadCount || 0),
      threadsTotal: options.threadsTotalOverride !== undefined
        ? options.threadsTotalOverride
        : Number(reportSummary?.threadCount || 0),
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
      topPosterEntries: [],
      reportSummary
    });
  };

  const updateIdleStatusMessage = async () => {
    if (idleStatusUpdateInFlight || getActiveScanPromise() || isShuttingDown()) {
      return;
    }

    idleStatusUpdatePromise = (async () => {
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

      const content = await buildIdleStatusContent();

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
    })();

    try {
      await idleStatusUpdatePromise;
    } finally {
      idleStatusUpdatePromise = null;
    }
  };

  const runIdleStartupCatchup = async () => {
    if (idleStartupCatchupPromise) {
      return idleStartupCatchupPromise;
    }

    idleStartupCatchupPromise = (async () => {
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
    })();

    try {
      return await idleStartupCatchupPromise;
    } finally {
      idleStartupCatchupPromise = null;
    }
  };

  const runIdleEmojiSyncMaintenanceTick = async (trigger = 'interval') => {
    if (idleEmojiSyncInFlight || isShuttingDown() || getActiveScanPromise()) {
      return;
    }

    idleEmojiSyncPromise = (async () => {
    idleEmojiSyncInFlight = true;
    try {
      const result = await runIdleEmojiSyncMaintenance({
        ...config,
        client,
        shouldCancel: () => isShuttingDown() || Boolean(getActiveScanPromise())
      });

      if (isShuttingDown()) {
        return;
      }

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
    })();

    try {
      await idleEmojiSyncPromise;
    } finally {
      idleEmojiSyncPromise = null;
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

  const awaitIdleWorkDrain = async (timeoutMs = 10_000) => {
    const pending = [
      idleStartupCatchupPromise,
      idleEmojiSyncPromise,
      idleStatusUpdatePromise,
      idleStatsRecheckPromise,
      flushPromise
    ].filter(Boolean);

    if (!pending.length) {
      return;
    }

    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => setTimeout(resolve, Math.max(250, Number(timeoutMs || 10_000))))
    ]);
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
    awaitIdleWorkDrain,
    buildIdleStatusContent,
    recordIdleMessage,
    recordObservedLiveRecord,
    handleIdleDeletion,
    clearBufferedLiveState
  };
}

module.exports = {
  createService
};
