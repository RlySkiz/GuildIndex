const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/scan-lifecycle' });

function createLifecycleService(context = {}) {
  const {
    client,
    config,
    controlStore,
    runGuildScan,
    flushLiveBuffer,
    resolveInitialBacklogApproximation,
    runDeletionSweep,
    runDeletionSweepAfterScanGap,
    scheduleMessageDeletion,
    markIdleStatusDirty,
    updateIdleStatusMessage,
    buildIdleStatusContent,
    recordObservedLiveRecord,
    getSlashCommandName,
    getActiveScanPromise,
    setActiveScanPromise,
    setActiveScanStore,
    getCancelRequested,
    setCancelRequested,
    getCancelRequestedByUserId,
    setCancelRequestedByUserId,
    setActiveRequestPacer,
    setActiveStatusReporter,
    setActiveTopEmojiRefresh,
    setActiveEmojiStorageReset,
    getRuntimeStatusUpdateIntervalMs,
    getActiveIgnoredIds,
    getActiveTopIgnoredIds,
    getActiveCompactMode,
    getActiveTopCustomEmojiOnly,
    getActiveTopAmounts,
    getActiveSingleChannelModeChannelId,
    formatElapsedDuration,
    formatDurationAllowZero
  } = context;

  const sendFinalSummary = async (message, effectiveStatusChannelId, content, options = {}) => {
    let targetChannel = null;
    try {
      targetChannel = await client.channels.fetch(effectiveStatusChannelId);
    } catch {
      targetChannel = null;
    }

    const autoDeleteMs = Number(options?.autoDeleteMs || 0);

    if (targetChannel?.isTextBased?.()) {
      const sent = await targetChannel.send(content);
      if (autoDeleteMs > 0) {
        scheduleMessageDeletion(sent, autoDeleteMs);
      }
      return;
    }

    const fallbackSent = await message.channel.send(`Update channel unavailable; posting summary here. ${content}`);
    if (autoDeleteMs > 0) {
      scheduleMessageDeletion(fallbackSent, autoDeleteMs);
    }
  };

  const buildDiscordMessageUrl = (channelId, messageId) => {
    const normalizedChannelId = String(channelId || '').trim();
    const normalizedMessageId = String(messageId || '').trim();
    if (!normalizedChannelId || !normalizedMessageId) {
      return null;
    }
    return `https://discord.com/channels/${config.guildId}/${normalizedChannelId}/${normalizedMessageId}`;
  };

  const formatUpdaterTargetText = (statusMessageRef, fallbackChannelId) => {
    const channelId = String(statusMessageRef?.channelId || fallbackChannelId || '').trim();
    const messageId = String(statusMessageRef?.messageId || '').trim();
    const messageUrl = String(
      statusMessageRef?.messageUrl ||
      buildDiscordMessageUrl(channelId, messageId) ||
      ''
    ).trim();
    if (messageUrl) {
      return messageUrl;
    }
    if (channelId) {
      return `<#${channelId}>`;
    }
    return 'updater unavailable';
  };

  const ensureUpdaterMessageNearBottom = async (effectiveStatusChannelId, activeSingleChannelMode) => {
    try {
      const scopedStatus = await controlStore.getScopedStatusMessage(Boolean(activeSingleChannelMode));
      const targetChannelId = String(scopedStatus?.channelId || effectiveStatusChannelId || '').trim();
      const targetMessageId = String(scopedStatus?.messageId || '').trim();
      if (!targetChannelId) {
        return null;
      }

      const channel = await client.channels.fetch(targetChannelId);
      if (!channel?.isTextBased?.()) {
        return null;
      }

      if (!targetMessageId) {
        return {
          channelId: targetChannelId,
          messageId: null,
          messageUrl: null
        };
      }

      const newestMessages = await channel.messages.fetch({ limit: 5 });
      if (newestMessages?.has?.(targetMessageId)) {
        return {
          channelId: targetChannelId,
          messageId: targetMessageId,
          messageUrl: buildDiscordMessageUrl(targetChannelId, targetMessageId)
        };
      }

      let existingMessage = null;
      try {
        existingMessage = await channel.messages.fetch(targetMessageId);
      } catch {
      }

      const replacementContent = String(existingMessage?.content || '').trim() || await buildIdleStatusContent();
      if (!String(replacementContent || '').trim()) {
        return {
          channelId: targetChannelId,
          messageId: targetMessageId,
          messageUrl: buildDiscordMessageUrl(targetChannelId, targetMessageId)
        };
      }

      const replacement = await channel.send({ content: replacementContent });
      try {
        if (existingMessage) {
          await existingMessage.delete();
        }
      } catch {
      }

      const replacementRef = {
        channelId: targetChannelId,
        messageId: replacement.id,
        messageUrl: replacement.url
      };
      await controlStore.setStatusMessage(replacementRef, {
        scope: activeSingleChannelMode ? 'single' : 'full'
      });
      return replacementRef;
    } catch {
      return null;
    }
  };

  const patchPreScanStatusPhase = async (effectiveStatusChannelId, activeSingleChannelMode, phaseText) => {
    try {
      const scopedStatus = await controlStore.getScopedStatusMessage(Boolean(activeSingleChannelMode));
      const targetChannelId = String(scopedStatus?.channelId || effectiveStatusChannelId || '').trim();
      const targetMessageId = String(scopedStatus?.messageId || '').trim();
      if (!targetChannelId || !targetMessageId) {
        return;
      }

      const channel = await client.channels.fetch(targetChannelId);
      if (!channel?.isTextBased?.()) {
        return;
      }

      const messageRef = await channel.messages.fetch(targetMessageId);
      const nextContent = await buildIdleStatusContent({
        phaseOverride: String(phaseText || '').trim() || 'Initializing',
        channelsDoneOverride: 0,
        channelsTotalOverride: null,
        threadsDoneOverride: 0,
        threadsTotalOverride: 0,
        suppressScanRateOverride: true,
        targetRpsOverride: null,
        rateLimitPressurePctOverride: null
      });
      if (!String(nextContent || '').trim()) {
        return;
      }

      await messageRef.edit({ content: nextContent });
    } catch {
    }
  };

  const createStopHelpers = (message, effectiveStatusChannelId) => {
    const startedByMention = `<@${message.author.id}>`;
    const stopMessageFor = (userId) => {
      const prefix = userId ? `<@${userId}> ` : '';
      return `${prefix}Scan stopped. You can rerun by resetting via /scan reset database or resume via /scan run`;
    };
    let stopCompletionLogged = false;

    const logStopCompletion = (userId, reason = 'cancelled') => {
      if (stopCompletionLogged) {
        return;
      }
      stopCompletionLogged = true;
      const requester = userId || 'unknown-user';
      logger.info(`[scan] Stop completed. Active scan halted (${reason}, requested by ${requester}, pid=${process.pid}).`);
      logger.info(`[scan] STOP CONFIRMED: scan worker is fully stopped for pid=${process.pid}; it is now safe to press Ctrl+C to exit this bot process.`);
    };

    return {
      startedByMention,
      stopMessageFor,
      logStopCompletion,
      sendFinalSummary: async (content, options = {}) => sendFinalSummary(message, effectiveStatusChannelId, content, options)
    };
  };

  const startScan = async (message) => {
    const scanCommandStartedAtMs = Date.now();
    if (getActiveScanPromise()) {
      if (getCancelRequested()) {
        await message.reply('A scan stop is already in progress. Please wait for the stop confirmation message.');
      } else {
        await message.reply(`A scan is already running. Use \`${getSlashCommandName()} stop\` to stop it first.`);
      }
      return;
    }

    setCancelRequested(false);
    setCancelRequestedByUserId(null);

    const configuredUpdateChannelId = controlStore.getStatusChannelId();
    const effectiveStatusChannelId = configuredUpdateChannelId || message.channelId;
    const activeSingleChannelMode = String(getActiveSingleChannelModeChannelId() || '').trim() || null;
    const updaterMessageRef = await ensureUpdaterMessageNearBottom(effectiveStatusChannelId, activeSingleChannelMode);
    const updaterTargetText = formatUpdaterTargetText(updaterMessageRef, effectiveStatusChannelId);
    const { startedByMention, stopMessageFor, logStopCompletion, sendFinalSummary: sendSummary } =
      createStopHelpers(message, effectiveStatusChannelId);

    const initialStartedReply = await message.reply(
      `Scan started. Preparing startup backlog. ` +
      `Updater: ${updaterTargetText}. ` +
      `${activeSingleChannelMode ? `Single-channel mode: ${activeSingleChannelMode}. ` : ''}` +
      `Use \`${getSlashCommandName()} stop\` to request stop.`
    );
    scheduleMessageDeletion(initialStartedReply, 10_000);

    markIdleStatusDirty();
    await updateIdleStatusMessage();

    const scanPromise = (async () => {
      let shouldClearLiveBacklogOnFinalize = false;
      try {
        await patchPreScanStatusPhase(effectiveStatusChannelId, activeSingleChannelMode, 'Initializing - Resolving startup backlog');

        await flushLiveBuffer();
        let initialLiveRecords = await controlStore.drainLiveBacklog();
        const guildForBacklogResolve = await client.guilds.fetch(config.guildId);
        const resolvedBacklog = await resolveInitialBacklogApproximation(guildForBacklogResolve, initialLiveRecords);
        initialLiveRecords = resolvedBacklog.records;
        const initialLiveMessageCount = Math.max(0, Number(resolvedBacklog.totalMessages || 0));
        const initialLiveApproximate = initialLiveMessageCount > 0 && Number(resolvedBacklog.unresolvedCount || 0) > 0;

        const mergedIgnored = [...getActiveIgnoredIds()];
        const resolvedUpdaterStatus =
          await controlStore.getScopedStatusMessage(Boolean(activeSingleChannelMode)) ||
          updaterMessageRef;
        const resolvedUpdaterTargetText = formatUpdaterTargetText(resolvedUpdaterStatus, effectiveStatusChannelId);
        const startedReply = await message.reply(
          `Startup backlog resolved. Ignored channels loaded: ${mergedIgnored.length}. Live backlog loaded: ${initialLiveRecords.length}. ` +
          `(messages: ${initialLiveMessageCount}${initialLiveApproximate ? '+' : ''}). ` +
          `Updater: ${resolvedUpdaterTargetText}. ` +
          `${activeSingleChannelMode ? `Single-channel mode: ${activeSingleChannelMode}. ` : ''}` +
          `Use \`${getSlashCommandName()} stop\` to request stop.`
        );
        scheduleMessageDeletion(startedReply, 5_000);
        logger.info(`[scan] Run started by ${message.author.id} (pid=${process.pid}).`);

        const output = await runGuildScan({
          ...config,
          statusUpdateIntervalMs: getRuntimeStatusUpdateIntervalMs(),
          statusChannelId: effectiveStatusChannelId,
          client,
          onScanStoreReady: (scanStore) => {
            if (typeof setActiveScanStore === 'function') {
              setActiveScanStore(scanStore || null);
            }
          },
          shouldCancel: () => getCancelRequested(),
          onRequestPacerReady: (pacer) => {
            setActiveRequestPacer(pacer);
          },
          onStatusReporterReady: (reporter) => {
            setActiveStatusReporter(reporter || null);
          },
          onStatusMessageRefChanged: async (statusMessage) => {
            await controlStore.setStatusMessage(statusMessage || null, {
              scope: activeSingleChannelMode ? 'single' : 'full'
            });
          },
          onTopEmojiRefreshReady: (refreshFn) => {
            setActiveTopEmojiRefresh(typeof refreshFn === 'function' ? refreshFn : null);
          },
          onEmojiStorageResetReady: (resetFn) => {
            setActiveEmojiStorageReset(typeof resetFn === 'function' ? resetFn : null);
          },
          onLiveRecordObserved: (record) => {
            void recordObservedLiveRecord(record);
          },
          onPostScanGapClosed: async (scanState) => {
            try {
              await runDeletionSweepAfterScanGap(scanState);
            } catch (err) {
              logger.warn(`post-gap-sweep failed: ${err?.message || err}`);
            }
          },
          getCompactMode: () => Boolean(getActiveCompactMode()),
          getTopCustomEmojiOnly: () => Boolean(getActiveTopCustomEmojiOnly()),
          getTopAmounts: () => ({ ...getActiveTopAmounts() }),
          dynamicIgnoredIds: getActiveIgnoredIds(),
          dynamicTopIgnoredIds: getActiveTopIgnoredIds(),
          onlyChannelId: activeSingleChannelMode,
          singleChannelModeChannelId: activeSingleChannelMode,
          getPersistedStatusMessage: async () => controlStore.getScopedStatusMessage(Boolean(activeSingleChannelMode)),
          initialLiveRecords,
          initialLiveMessagesApproximate: initialLiveApproximate,
          ignoredChannelIds: mergedIgnored
        });

        if (output?.metadata?.cancelled) {
          const stopMentionUserId = getCancelRequestedByUserId() || message.author.id;
          await sendSummary(stopMessageFor(stopMentionUserId), { autoDeleteMs: 5_000 });
          logStopCompletion(stopMentionUserId, 'metadata-cancelled');
          return;
        }

        shouldClearLiveBacklogOnFinalize = true;

        const wallClockElapsedSeconds = Math.max(1, Math.floor((Date.now() - scanCommandStartedAtMs) / 1000));
        const deletionSweep = await runDeletionSweep(output?.summary?.totalMessages, output?.channels);
        logger.info(
          `[scan][offline-delete-sweep] checked=${deletionSweep.checked}, deleted=${deletionSweep.deleted}, ` +
          `stoppedLocations=${deletionSweep.stoppedLocations || 0}`
        );
        const elapsedSeconds = Math.max(
          wallClockElapsedSeconds,
          Math.max(1, Math.floor((Date.now() - scanCommandStartedAtMs) / 1000))
        );
        const rawThrottleBackoffMs = Number(output?.metadata?.rateLimitHandling?.throttleBackoffMs || 0);
        const throttleBackoffMs = Math.max(0, Math.min(rawThrottleBackoffMs, elapsedSeconds * 1000));
        const throttleBackoffSeconds = Math.max(0, Math.floor(throttleBackoffMs / 1000));
        const statusUrl = output?.metadata?.statusReporting?.messageUrl || null;
        const linkText = statusUrl ? ` [View full results](${statusUrl})` : '';
        await sendSummary(
          `${startedByMention} Scan finished after ${formatElapsedDuration(elapsedSeconds)} ` +
          `(throttle delay: ${formatDurationAllowZero(throttleBackoffSeconds)}).${linkText}`
        );
      } catch (error) {
        if (error?.message === '__SCAN_CANCELLED__') {
          const stopMentionUserId = getCancelRequestedByUserId() || message.author.id;
          await sendSummary(stopMessageFor(stopMentionUserId), { autoDeleteMs: 5_000 });
          logStopCompletion(stopMentionUserId, 'cancel-signal');
          return;
        }

        await sendSummary(`${startedByMention} Scan failed: ${error.message}`);
      } finally {
        const stopRequestedBeforeReset = getCancelRequested() || Boolean(getCancelRequestedByUserId());
        const stopRequesterBeforeReset = getCancelRequestedByUserId() || message.author.id;
        if (stopRequestedBeforeReset) {
          logStopCompletion(stopRequesterBeforeReset, 'finalized');
        }
        setActiveScanPromise(null);
        if (typeof setActiveScanStore === 'function') {
          setActiveScanStore(null);
        }
        setCancelRequested(false);
        setCancelRequestedByUserId(null);
        setActiveRequestPacer(null);
        setActiveStatusReporter(null);
        setActiveTopEmojiRefresh(null);
        setActiveEmojiStorageReset(null);
        if (shouldClearLiveBacklogOnFinalize) {
          void controlStore.drainLiveBacklog().catch(() => {});
        }
        markIdleStatusDirty();
        void updateIdleStatusMessage();
      }
    })();

    setActiveScanPromise(scanPromise);
  };

  return {
    startScan
  };
}

module.exports = {
  createLifecycleService
};
