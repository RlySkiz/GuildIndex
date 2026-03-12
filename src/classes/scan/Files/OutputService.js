const { Helper } = require('../../../util/Helper');

const PERSISTED_SUMMARY_NUMERIC_FIELDS = [
  'totalMessages',
  'totalEstimatedBytes',
  'attachmentCount',
  'attachmentBytes',
  'attachmentImageCount',
  'attachmentImageBytes',
  'attachmentVideoCount',
  'attachmentVideoBytes',
  'attachmentOtherCount',
  'attachmentOtherBytes',
  'gifCount',
  'gifBytes',
  'stickerCount',
  'stickerBytes',
  'emojiCount',
  'reactionEmojiCount',
  'uniqueEmojiCount',
  'uniqueEmojiAssetBytes',
  'uniqueEmojiBytes',
  'apiPayloadBytes',
  'channelCount',
  'threadCount'
];

const ARTIFACT_STATS_NUMERIC_FIELDS = [
  'historyMessagesScanned',
  'liveMessagesApplied',
  'totalEstimatedBytes',
  'apiPayloadBytes',
  'attachmentCount',
  'attachmentBytes',
  'attachmentImageCount',
  'attachmentImageBytes',
  'attachmentVideoCount',
  'attachmentVideoBytes',
  'attachmentOtherCount',
  'attachmentOtherBytes',
  'gifCount',
  'gifBytes',
  'stickerCount',
  'stickerBytes',
  'emojiCount',
  'reactionEmojiCount',
  'uniqueEmojiCount',
  'uniqueEmojiAssetBytes',
  'uniqueEmojiBytes',
  'totalMessages'
];

function mergePersistedSummaryFields(...summaries) {
  const sources = summaries.filter((entry) => entry && typeof entry === 'object');
  const merged = {};

  for (const source of sources) {
    Object.assign(merged, source);
  }

  for (const key of PERSISTED_SUMMARY_NUMERIC_FIELDS) {
    merged[key] = sources.reduce((max, source) => {
      const numeric = Math.max(0, Number(source?.[key] || 0));
      return Math.max(max, Number.isFinite(numeric) ? numeric : 0);
    }, 0);
  }

  if (merged.uniqueEmojiAssetBytes <= 0 && merged.uniqueEmojiBytes > 0) {
    merged.uniqueEmojiAssetBytes = merged.uniqueEmojiBytes;
  }

  return merged;
}

function normalizeArtifactStats(stats = {}) {
  const source = stats && typeof stats === 'object' ? stats : {};
  const normalized = {
    ...source
  };

  for (const key of ARTIFACT_STATS_NUMERIC_FIELDS) {
    const numeric = Math.max(0, Number(source?.[key] || 0));
    normalized[key] = Number.isFinite(numeric) ? numeric : 0;
  }

  normalized.historyMessagesScanned = Math.max(
    normalized.historyMessagesScanned,
    normalized.totalMessages
  );

  if (normalized.uniqueEmojiAssetBytes <= 0 && normalized.uniqueEmojiBytes > 0) {
    normalized.uniqueEmojiAssetBytes = normalized.uniqueEmojiBytes;
  }

  const derivedEstimatedBytes =
    normalized.apiPayloadBytes +
    normalized.attachmentBytes +
    normalized.uniqueEmojiAssetBytes;
  normalized.totalEstimatedBytes = Math.max(normalized.totalEstimatedBytes, derivedEstimatedBytes);

  return normalized;
}

function buildPersistedRuntimeStats(baseStats = {}, persistedSummary = {}, artifactStats = {}) {
  const seededStats = baseStats && typeof baseStats === 'object' ? baseStats : {};
  const normalizedSummary = mergePersistedSummaryFields(persistedSummary);
  const normalizedArtifactStats = normalizeArtifactStats(artifactStats);

  return {
    ...seededStats,
    ...normalizedArtifactStats,
    historyMessagesScanned: Math.max(
      Number(seededStats?.historyMessagesScanned || 0),
      Number(normalizedArtifactStats.historyMessagesScanned || 0),
      Number(normalizedSummary.totalMessages || 0)
    ),
    liveMessagesApplied: Math.max(
      Number(seededStats?.liveMessagesApplied || 0),
      Number(normalizedArtifactStats.liveMessagesApplied || 0)
    ),
    totalEstimatedBytes: Math.max(
      Number(seededStats?.totalEstimatedBytes || 0),
      Number(normalizedSummary.totalEstimatedBytes || 0),
      Number(normalizedArtifactStats.totalEstimatedBytes || 0)
    ),
    apiPayloadBytes: Math.max(
      Number(seededStats?.apiPayloadBytes || 0),
      Number(normalizedSummary.apiPayloadBytes || 0),
      Number(normalizedArtifactStats.apiPayloadBytes || 0)
    ),
    attachmentCount: Math.max(Number(seededStats?.attachmentCount || 0), Number(normalizedSummary.attachmentCount || 0)),
    attachmentBytes: Math.max(Number(seededStats?.attachmentBytes || 0), Number(normalizedSummary.attachmentBytes || 0)),
    attachmentImageCount: Math.max(Number(seededStats?.attachmentImageCount || 0), Number(normalizedSummary.attachmentImageCount || 0)),
    attachmentImageBytes: Math.max(Number(seededStats?.attachmentImageBytes || 0), Number(normalizedSummary.attachmentImageBytes || 0)),
    attachmentVideoCount: Math.max(Number(seededStats?.attachmentVideoCount || 0), Number(normalizedSummary.attachmentVideoCount || 0)),
    attachmentVideoBytes: Math.max(Number(seededStats?.attachmentVideoBytes || 0), Number(normalizedSummary.attachmentVideoBytes || 0)),
    attachmentOtherCount: Math.max(Number(seededStats?.attachmentOtherCount || 0), Number(normalizedSummary.attachmentOtherCount || 0)),
    attachmentOtherBytes: Math.max(Number(seededStats?.attachmentOtherBytes || 0), Number(normalizedSummary.attachmentOtherBytes || 0)),
    gifCount: Math.max(Number(seededStats?.gifCount || 0), Number(normalizedSummary.gifCount || 0)),
    gifBytes: Math.max(Number(seededStats?.gifBytes || 0), Number(normalizedSummary.gifBytes || 0)),
    stickerCount: Math.max(Number(seededStats?.stickerCount || 0), Number(normalizedSummary.stickerCount || 0)),
    stickerBytes: Math.max(Number(seededStats?.stickerBytes || 0), Number(normalizedSummary.stickerBytes || 0)),
    emojiCount: Math.max(Number(seededStats?.emojiCount || 0), Number(normalizedSummary.emojiCount || 0)),
    reactionEmojiCount: Math.max(Number(seededStats?.reactionEmojiCount || 0), Number(normalizedSummary.reactionEmojiCount || 0)),
    uniqueEmojiCount: Math.max(Number(seededStats?.uniqueEmojiCount || 0), Number(normalizedSummary.uniqueEmojiCount || 0)),
    uniqueEmojiAssetBytes: Math.max(
      Number(seededStats?.uniqueEmojiAssetBytes || seededStats?.uniqueEmojiBytes || 0),
      Number(normalizedSummary.uniqueEmojiAssetBytes || normalizedSummary.uniqueEmojiBytes || 0)
    ),
    totalMessages: Number(normalizedSummary.totalMessages || 0)
  };
}

function buildPersistedRuntimeState(baseRuntime = {}, persistedSummary = {}, artifactStats = {}, updatedAt = null) {
  const runtime = baseRuntime && typeof baseRuntime === 'object' ? baseRuntime : {};
  const mergedSummary = mergePersistedSummaryFields(
    runtime.reportSummary && typeof runtime.reportSummary === 'object' ? runtime.reportSummary : {},
    persistedSummary
  );

  return {
    ...runtime,
    stats: buildPersistedRuntimeStats(runtime.stats, mergedSummary, artifactStats),
    reportSummary: mergedSummary,
    ...(updatedAt ? { updatedAt } : {})
  };
}

function repairPersistedUpdaterOutput(output = {}, artifactStats = {}, updatedAt = null) {
  const persistedOutput = output && typeof output === 'object' ? output : {};
  const mergedSummary = mergePersistedSummaryFields(
    persistedOutput.summary && typeof persistedOutput.summary === 'object' ? persistedOutput.summary : {},
    persistedOutput.runtime?.reportSummary && typeof persistedOutput.runtime.reportSummary === 'object'
      ? persistedOutput.runtime.reportSummary
      : {}
  );
  const repairedSummary = buildPersistedSummaryInternal(
    mergedSummary,
    artifactStats,
    normalizeAttachmentTotalsFromStats
  );

  return {
    ...persistedOutput,
    summary: repairedSummary,
    runtime: buildPersistedRuntimeState(persistedOutput.runtime, repairedSummary, artifactStats, updatedAt)
  };
}

function buildPersistedSummaryInternal(summary = {}, runningStats = {}, normalizeAttachmentTotals = normalizeAttachmentTotalsFromStats) {
  const seededSummary = mergePersistedSummaryFields(summary);
  const normalizedStats = normalizeArtifactStats(runningStats);
  const normalizedTotals = normalizeAttachmentTotals(normalizedStats);
  const attachmentCount = Math.max(
    Number(seededSummary?.attachmentCount || 0),
    Number(normalizedStats?.attachmentCount || 0),
    Number(normalizedTotals.attachmentCount || 0)
  );
  const attachmentBytes = Math.max(
    Number(seededSummary?.attachmentBytes || 0),
    Number(normalizedStats?.attachmentBytes || 0),
    Number(normalizedTotals.attachmentBytes || 0)
  );
  const uniqueEmojiAssetBytes = Math.max(
    Number(seededSummary?.uniqueEmojiAssetBytes || seededSummary?.uniqueEmojiBytes || 0),
    Number(normalizedStats?.uniqueEmojiAssetBytes || 0)
  );
  const apiPayloadBytes = Math.max(
    Number(seededSummary?.apiPayloadBytes || 0),
    Number(normalizedStats?.apiPayloadBytes || 0)
  );
  const referenceEstimatedBytes = apiPayloadBytes + attachmentBytes + uniqueEmojiAssetBytes;

  return {
    ...seededSummary,
    totalMessages: Math.max(
      Number(seededSummary?.totalMessages || 0),
      Number(normalizedStats?.historyMessagesScanned || 0) + Number(normalizedStats?.liveMessagesApplied || 0)
    ),
    totalEstimatedBytes: Math.max(
      Number(seededSummary?.totalEstimatedBytes || 0),
      Number(normalizedStats?.totalEstimatedBytes || 0),
      referenceEstimatedBytes
    ),
    attachmentCount,
    attachmentBytes,
    attachmentImageCount: Math.max(Number(seededSummary?.attachmentImageCount || 0), Number(normalizedStats?.attachmentImageCount || 0)),
    attachmentImageBytes: Math.max(Number(seededSummary?.attachmentImageBytes || 0), Number(normalizedStats?.attachmentImageBytes || 0)),
    attachmentVideoCount: Math.max(Number(seededSummary?.attachmentVideoCount || 0), Number(normalizedStats?.attachmentVideoCount || 0)),
    attachmentVideoBytes: Math.max(Number(seededSummary?.attachmentVideoBytes || 0), Number(normalizedStats?.attachmentVideoBytes || 0)),
    attachmentOtherCount: Math.max(Number(seededSummary?.attachmentOtherCount || 0), Number(normalizedStats?.attachmentOtherCount || 0)),
    attachmentOtherBytes: Math.max(Number(seededSummary?.attachmentOtherBytes || 0), Number(normalizedStats?.attachmentOtherBytes || 0)),
    gifCount: Math.max(Number(seededSummary?.gifCount || 0), Number(normalizedStats?.gifCount || 0)),
    gifBytes: Math.max(Number(seededSummary?.gifBytes || 0), Number(normalizedStats?.gifBytes || 0)),
    stickerCount: Math.max(Number(seededSummary?.stickerCount || 0), Number(normalizedStats?.stickerCount || 0)),
    stickerBytes: Math.max(Number(seededSummary?.stickerBytes || 0), Number(normalizedStats?.stickerBytes || 0)),
    emojiCount: Math.max(Number(seededSummary?.emojiCount || 0), Number(normalizedStats?.emojiCount || 0)),
    reactionEmojiCount: Math.max(Number(seededSummary?.reactionEmojiCount || 0), Number(normalizedStats?.reactionEmojiCount || 0)),
    uniqueEmojiCount: Math.max(Number(seededSummary?.uniqueEmojiCount || 0), Number(normalizedStats?.uniqueEmojiCount || 0)),
    uniqueEmojiAssetBytes,
    apiPayloadBytes
  };
}

function createOutputService(context = {}) {
  const {
    fs,
    path,
    PermissionsBitField,
    writeJsonAtomic,
    normalizeAttachmentTotals,
    getTopEmojis,
    getTopPostedLocations,
    getTopReactedMessages
  } = context;

  const buildPersistedSummary = (summary = {}, runningStats = {}) => {
    return buildPersistedSummaryInternal(summary, runningStats, normalizeAttachmentTotals);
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
      runtime: buildPersistedRuntimeState(
        persistedState.runtime,
        output.summary,
        output.metadata.artifactStats,
        output.metadata.scannedFinishedAt
      ),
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
    if (typeof writeJsonAtomic === 'function') {
      await writeJsonAtomic(outputPath, updaterOutput);
      return;
    }
    await Helper.writeJsonAtomic(outputPath, updaterOutput);
  };

  return {
    buildPersistedSummary,
    buildPersistedRuntimeState,
    buildOutputArtifacts,
    repairPersistedUpdaterOutput,
    writeUpdaterOutput
  };
}

module.exports = {
  createOutputService,
  buildPersistedRuntimeState,
  buildPersistedRuntimeStats,
  repairPersistedUpdaterOutput,
  mergePersistedSummaryFields
};
const { normalizeAttachmentTotals: normalizeAttachmentTotalsFromStats } = require('../Stats/StatsAggregationService');
