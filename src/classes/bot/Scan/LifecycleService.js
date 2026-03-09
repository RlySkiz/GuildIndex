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
    recordObservedLiveRecord,
    getSlashCommandName,
    getActiveScanPromise,
    setActiveScanPromise,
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
      const oldContent = String(messageRef?.content || '').trim();
      if (!oldContent) {
        return;
      }

      const nextPhaseLine = `**Phase:** ${String(phaseText || '').trim() || 'Initializing'}`;
      let nextContent = oldContent;
      if (/\*\*Phase:\*\*.*$/m.test(nextContent)) {
        nextContent = nextContent.replace(/\*\*Phase:\*\*.*$/m, nextPhaseLine);
      } else {
        const lines = nextContent.split('\n');
        lines.splice(1, 0, nextPhaseLine);
        nextContent = lines.join('\n');
      }

      if (String(phaseText || '').trim() === 'Initializing - Resolving startup backlog') {
        const nextProgressLine = '**Progress:** Channels (0/?)';
        if (/\*\*Progress:\*\*.*$/m.test(nextContent)) {
          nextContent = nextContent.replace(/\*\*Progress:\*\*.*$/m, nextProgressLine);
        } else {
          nextContent = `${nextContent}\n${nextProgressLine}`;
        }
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
    const { startedByMention, stopMessageFor, logStopCompletion, sendFinalSummary: sendSummary } =
      createStopHelpers(message, effectiveStatusChannelId);

    const initialStartedReply = await message.reply(
      `Scan started. Preparing startup backlog. ` +
      `Updater channel: ${effectiveStatusChannelId}. ` +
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
        const startedReply = await message.reply(
          `Startup backlog resolved. Ignored channels loaded: ${mergedIgnored.length}. Live backlog loaded: ${initialLiveRecords.length}. ` +
          `(messages: ${initialLiveMessageCount}${initialLiveApproximate ? '+' : ''}). ` +
          `Updater channel: ${effectiveStatusChannelId}. ` +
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
          shouldCancel: () => getCancelRequested(),
          enableInternalRateCommand: false,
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
