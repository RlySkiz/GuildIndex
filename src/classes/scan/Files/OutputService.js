function createOutputService(context = {}) {
  const {
    fs,
    path,
    PermissionsBitField,
    normalizeAttachmentTotals,
    getTopEmojis,
    getTopPostedLocations,
    getTopReactedMessages
  } = context;

  const buildPersistedSummary = (summary = {}, runningStats = {}) => {
    const normalizedTotals = normalizeAttachmentTotals(runningStats);
    const attachmentCount = Math.max(
      Number(summary?.attachmentCount || 0),
      Number(runningStats?.attachmentCount || 0),
      Number(normalizedTotals.attachmentCount || 0)
    );
    const attachmentBytes = Math.max(
      Number(summary?.attachmentBytes || 0),
      Number(runningStats?.attachmentBytes || 0),
      Number(normalizedTotals.attachmentBytes || 0)
    );
    const uniqueEmojiAssetBytes = Math.max(
      Number(summary?.uniqueEmojiAssetBytes || summary?.uniqueEmojiBytes || 0),
      Number(runningStats?.uniqueEmojiAssetBytes || 0)
    );
    const apiPayloadBytes = Math.max(
      Number(summary?.apiPayloadBytes || 0),
      Number(runningStats?.apiPayloadBytes || 0)
    );
    const referenceEstimatedBytes = apiPayloadBytes + attachmentBytes + uniqueEmojiAssetBytes;

    return {
      ...summary,
      totalMessages: Math.max(
        Number(summary?.totalMessages || 0),
        Number(runningStats?.historyMessagesScanned || 0) + Number(runningStats?.liveMessagesApplied || 0)
      ),
      totalEstimatedBytes: Math.max(
        Number(summary?.totalEstimatedBytes || 0),
        Number(runningStats?.totalEstimatedBytes || 0),
        referenceEstimatedBytes
      ),
      attachmentCount,
      attachmentBytes,
      attachmentImageCount: Math.max(Number(summary?.attachmentImageCount || 0), Number(runningStats?.attachmentImageCount || 0)),
      attachmentImageBytes: Math.max(Number(summary?.attachmentImageBytes || 0), Number(runningStats?.attachmentImageBytes || 0)),
      attachmentVideoCount: Math.max(Number(summary?.attachmentVideoCount || 0), Number(runningStats?.attachmentVideoCount || 0)),
      attachmentVideoBytes: Math.max(Number(summary?.attachmentVideoBytes || 0), Number(runningStats?.attachmentVideoBytes || 0)),
      attachmentOtherCount: Math.max(Number(summary?.attachmentOtherCount || 0), Number(runningStats?.attachmentOtherCount || 0)),
      attachmentOtherBytes: Math.max(Number(summary?.attachmentOtherBytes || 0), Number(runningStats?.attachmentOtherBytes || 0)),
      gifCount: Math.max(Number(summary?.gifCount || 0), Number(runningStats?.gifCount || 0)),
      gifBytes: Math.max(Number(summary?.gifBytes || 0), Number(runningStats?.gifBytes || 0)),
      stickerCount: Math.max(Number(summary?.stickerCount || 0), Number(runningStats?.stickerCount || 0)),
      stickerBytes: Math.max(Number(summary?.stickerBytes || 0), Number(runningStats?.stickerBytes || 0)),
      emojiCount: Math.max(Number(summary?.emojiCount || 0), Number(runningStats?.emojiCount || 0)),
      reactionEmojiCount: Math.max(Number(summary?.reactionEmojiCount || 0), Number(runningStats?.reactionEmojiCount || 0)),
      uniqueEmojiCount: Math.max(Number(summary?.uniqueEmojiCount || 0), Number(runningStats?.uniqueEmojiCount || 0)),
      uniqueEmojiAssetBytes,
      apiPayloadBytes
    };
  };

  const buildOutputArtifacts = (params = {}) => {
    const {
      config,
      store,
      client,
      guild,
      statusReporter,
      catchup,
      startupDelta,
      finalThreadEstimate,
      requestPacer,
      statusRequestPacer,
      rateLimitEvents,
      runningStats,
      persistedTopAmounts,
      finalTopEmojiEntries,
      summary,
      channelsReport,
      globalErrors,
      getCancelled,
      startedAt,
      liveCaptureState,
      liveReportProjectionService
    } = params;

    const normalizedAttachmentTotals = normalizeAttachmentTotals(runningStats);
    const persistedSummary = buildPersistedSummary(summary, runningStats);
    const output = {
      metadata: {
        scannedStartedAt: startedAt,
        scannedFinishedAt: new Date().toISOString(),
        cancelled: getCancelled(),
        botUserId: client.user?.id || null,
        botTag: client.user?.tag || null,
        requiredPermissions: new PermissionsBitField(PermissionsBitField.Flags.Administrator).bitfield.toString(),
        catchupMessagesAdded: catchup.catchupMessages,
        catchupEstimatedBytesAdded: catchup.catchupBytes,
        requestIntervalMs: requestPacer.minIntervalMs,
        retryBufferMs: requestPacer.retryBufferMs,
        maxRetriesPerRequest: Math.max(1, Number(config.maxRetriesPerRequest || 10)),
        catchupIdleMs: Math.max(200, Number(config.catchupIdleMs || 3000)),
        catchupPollMs: Math.max(100, Number(config.catchupPollMs || 500)),
        persistence: {
          statePath: config.statePath,
          checkpointsPath: config.checkpointsPath || null,
          messagesRootPath: config.messagesRootPath,
          totalStoredMessages: store.getTotalStoredMessages(),
          messagesFlushEvery: config.messagesFlushEvery,
          errorRetryRounds: Math.max(0, Number(config.errorRetryRounds || 0)),
          lastRunUpdatedAt: store.getState().lastRunUpdatedAt,
          interrupted: store.getState().interrupted,
          checkpointCount: store.getCheckpointCount()
        },
        startupDelta: {
          totalDeltaMessages: startupDelta.totalDeltaMessages,
          channelDeltaMessages: startupDelta.channelDeltaMessages,
          threadDeltaMessages: startupDelta.threadDeltaMessages
        },
        threadRoughEstimate: {
          estimatedTotalMessages: finalThreadEstimate.estimatedTotal,
          estimatedRemainingMessages: finalThreadEstimate.estimatedRemaining,
          threadCountWithEstimate: finalThreadEstimate.threadCountWithEstimate
        },
        rateLimitHandling: {
          explicit429Count: requestPacer.stats.explicit429Count,
          requestTimeoutCount: requestPacer.stats.requestTimeoutCount,
          retryCount: requestPacer.stats.totalRetries,
          waitMs: requestPacer.stats.totalWaitMs,
          throttleBackoffMs: requestPacer.stats.totalBackoffWaitMs,
          statusThrottleBackoffMs: statusRequestPacer.stats.totalBackoffWaitMs,
          combinedThrottleBackoffMs: Number(requestPacer.stats.totalBackoffWaitMs || 0) + Number(statusRequestPacer.stats.totalBackoffWaitMs || 0),
          eventCount: requestPacer.stats.eventCount,
          recentEvents: rateLimitEvents.slice(-100)
        },
        liveCapture: {
          channelsWithUpdatesCount: Array.isArray(catchup.channelsWithUpdates) ? catchup.channelsWithUpdates.length : 0,
          enqueuedMessages: catchup.enqueuedMessages,
          dedupedMessages: catchup.dedupedMessages,
          processedMessages: catchup.processedMessages,
          appliedMessages: catchup.appliedMessages,
          skippedAlreadyScanned: catchup.skippedAlreadyScanned,
          skippedIgnored: catchup.skippedIgnored,
          queueIterations: catchup.queueIterations,
          remainingQueue: catchup.remainingQueue
        },
        artifactStats: {
          historyMessagesScanned: runningStats.historyMessagesScanned,
          liveMessagesApplied: runningStats.liveMessagesApplied,
          apiPayloadBytes: runningStats.apiPayloadBytes,
          declaredMediaBytes: runningStats.declaredMediaBytes,
          dedupDeclaredMediaBytes: runningStats.dedupDeclaredMediaBytes,
          unknownMediaReferenceCount: runningStats.unknownMediaReferenceCount,
          dedupUnknownMediaReferenceCount: runningStats.dedupUnknownMediaReferenceCount,
          attachmentCount: Math.max(runningStats.attachmentCount, normalizedAttachmentTotals.attachmentCount),
          attachmentBytes: Math.max(runningStats.attachmentBytes, normalizedAttachmentTotals.attachmentBytes),
          attachmentImageCount: runningStats.attachmentImageCount,
          attachmentImageBytes: runningStats.attachmentImageBytes,
          attachmentVideoCount: runningStats.attachmentVideoCount,
          attachmentVideoBytes: runningStats.attachmentVideoBytes,
          attachmentOtherCount: runningStats.attachmentOtherCount,
          attachmentOtherBytes: runningStats.attachmentOtherBytes,
          gifCount: runningStats.gifCount,
          gifBytes: runningStats.gifBytes,
          emojiCount: runningStats.emojiCount,
          emojiBytes: runningStats.emojiBytes,
          reactionEmojiCount: runningStats.reactionEmojiCount,
          reactionEmojiBytes: runningStats.reactionEmojiBytes,
          uniqueEmojiCount: runningStats.uniqueEmojiCount,
          uniqueEmojiAssetBytes: runningStats.uniqueEmojiAssetBytes,
          uniqueEmojiAssetFallbackCount: runningStats.uniqueEmojiAssetFallbackCount,
          embedCount: runningStats.embedCount,
          embedBytes: runningStats.embedBytes,
          stickerCount: runningStats.stickerCount,
          stickerBytes: runningStats.stickerBytes,
          topEmojis: getTopEmojis(runningStats, Math.max(1, Number(persistedTopAmounts.emoji || 10))),
          topEmojisResolved: finalTopEmojiEntries.slice(0, Math.max(1, Number(persistedTopAmounts.emoji || 10))),
          topLocations: getTopPostedLocations(runningStats, Math.max(1, Number(persistedTopAmounts.channel || 5))),
          topReactedMessages: getTopReactedMessages(runningStats, Math.max(1, Number(persistedTopAmounts.reacts || 3)))
        },
        statusReporting: {
          channelId: statusReporter.channelId || null,
          messageId: statusReporter.messageId,
          messageUrl: statusReporter.messageUrl
        }
      },
      guild: {
        id: guild.id,
        name: guild.name,
        description: guild.description || null,
        memberCount: guild.memberCount || null,
        created: guild.createdAt ? guild.createdAt.toISOString() : null
      },
      summary: persistedSummary,
      channelsWithUpdates: Array.isArray(catchup.channelsWithUpdates)
        ? catchup.channelsWithUpdates
        : liveReportProjectionService.getSortedUpdatedLocationIds(liveCaptureState),
      channels: channelsReport,
      errors: globalErrors
    };

    const persistedState = { ...store.getState() };
    delete persistedState.checkpoints;
    delete persistedState.statusMessage;
    delete persistedState.emojiSync;

    const updaterOutput = {
      ...persistedState,
      guild: output.guild,
      summary: output.summary,
      metadata: {
        scannedStartedAt: output.metadata.scannedStartedAt,
        scannedFinishedAt: output.metadata.scannedFinishedAt,
        cancelled: output.metadata.cancelled,
        persistence: {
          ...output.metadata.persistence
        },
        threadRoughEstimate: {
          ...output.metadata.threadRoughEstimate
        },
        rateLimitHandling: {
          explicit429Count: output.metadata.rateLimitHandling.explicit429Count,
          requestTimeoutCount: output.metadata.rateLimitHandling.requestTimeoutCount,
          retryCount: output.metadata.rateLimitHandling.retryCount,
          waitMs: output.metadata.rateLimitHandling.waitMs,
          throttleBackoffMs: output.metadata.rateLimitHandling.throttleBackoffMs,
          statusThrottleBackoffMs: output.metadata.rateLimitHandling.statusThrottleBackoffMs,
          combinedThrottleBackoffMs: output.metadata.rateLimitHandling.combinedThrottleBackoffMs,
          eventCount: output.metadata.rateLimitHandling.eventCount
        },
        liveCapture: {
          ...output.metadata.liveCapture
        },
        artifactStats: {
          ...output.metadata.artifactStats
        }
      }
    };

    return {
      output,
      updaterOutput
    };
  };

  const writeUpdaterOutput = async (outputPath, updaterOutput) => {
    const outputDir = path.dirname(outputPath);
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(outputPath, JSON.stringify(updaterOutput, null, 2), 'utf8');
  };

  return {
    buildOutputArtifacts,
    writeUpdaterOutput
  };
}

module.exports = {
  createOutputService
};
