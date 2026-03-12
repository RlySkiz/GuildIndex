const { estimateMessageSize, analyzeMessageArtifacts, buildCustomEmojiUrl } = require('../Stats/ByteEstimator');
const { createMessageRecord } = require('../Flow/MessageRecordFactory');
const pacing = require('../Pacing');
const observer = require('../Observer');
const status = require('../Status');
const live = require('../Live');
const top = require('../Top');
const flow = require('../Flow');
const history = require('../History');
const emoji = require('../Emoji');
const stats = require('../Stats');
const files = require('../Files');
const storage = require('../../storage/Storage');
const { Helper } = require('../../../util/Helper');

function createServiceHub() {
  const { RequestPacer, executeWithRateLimitRetry, createRateControlService } = pacing;

  const flowRuntimeFacadeService = flow.createFlowRuntimeFacadeService({
    fetchAllMessagesService: flow.fetchAllMessages,
    fetchMessagesAfterService: flow.fetchMessagesAfter,
    fetchMessagesFromHeadUntilBoundaryService: flow.fetchMessagesFromHeadUntilBoundary,
    fetchMessageIfExistsService: flow.fetchMessageIfExists,
    upsertThreadReportService: flow.upsertThreadReport,
    collectThreadsByParentService: flow.collectThreadsByParent,
    requiresFullHistoryBackfillService: flow.requiresFullHistoryBackfill,
    scanThreadService: flow.scanThread,
    recordFirstBoundaryCandidateService: flow.recordFirstBoundaryCandidate,
    recordRunBoundaryNewestCandidateService: flow.recordRunBoundaryNewestCandidate,
    recordLastScannedCandidateService: flow.recordLastScannedCandidate,
    scanChannelService: flow.scanChannel,
    executeWithRateLimitRetry,
    estimateMessageSize,
    toChannelDescriptor: flow.toChannelDescriptor,
    isThreadCapableParent: flow.isThreadCapableParent,
    getOrCreateThreadCollection: flow.getOrCreateThreadCollection,
    resolveCheckpointNewestSeenId: flow.resolveCheckpointNewestSeenId,
    getThreadApiMessageCount: history.getThreadApiMessageCount,
    queueReadStateRecord: flow.queueReadStateRecord,
    snowflakeToBigInt: Helper.snowflakeToBigInt,
    snowflakeToTimestampMs: Helper.snowflakeToTimestampMs,
    sortSnowflakesAscending: Helper.sortSnowflakesAscending,
    sortLocationsByResumeOldestFirst: flow.sortLocationsByResumeOldestFirst,
    isMessageContainerChannel: flow.isMessageContainerChannel,
    readLocationSnapshot: storage.readLocationSnapshot,
    extractLatestCheckpointFromLocationSnapshot: storage.extractLatestCheckpointFromLocationSnapshot,
    mergeCheckpointWithSnapshotFallback: storage.mergeCheckpointWithSnapshotFallback
  });

  const runningStatsFacadeService = stats.createRunningStatsFacadeService({
    createArtifactStatsRebuilder: stats.createArtifactStatsRebuilder,
    createPersistedStatsHydrator: stats.createPersistedStatsHydrator,
    createTopSnapshotBuilder: top.createTopSnapshotBuilder,
    listMessageShardFiles: storage.listMessageShardFiles,
    CUSTOM_EMOJI_SIZE_FALLBACK_BYTES: stats.CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
    parseCustomEmojiToken: emoji.parseCustomEmojiToken,
    buildCustomEmojiTokenFromParts: emoji.buildCustomEmojiTokenFromParts,
    getTopEmojis: top.getTopEmojis,
    getTopPostedLocations: stats.getTopPostedLocations,
    getTopReactedMessages: stats.getTopReactedMessages
  });

  const runtimeBootstrapService = stats.createRuntimeBootstrapService({
    createRunningStats: stats.createRunningStats,
    createRuntimeSnapshotService: stats.createRuntimeSnapshotService,
    hydrateRunningStatsFromPersistedData: (...args) => runningStatsFacadeService.hydrateRunningStatsFromPersistedData(...args),
    createLiveCaptureState: live.createLiveCaptureState,
    createEmojiAssetSizeResolutionService: emoji.createEmojiAssetSizeResolutionService,
    recalculateUniqueEmojiAssetTotals: stats.recalculateUniqueEmojiAssetTotals,
    extractUniqueCustomEmojiIds: emoji.extractUniqueCustomEmojiIds,
    parseCustomEmojiToken: emoji.parseCustomEmojiToken,
    resolveEmojiAssetSizeBytes: async (emojiId, animatedHint = null) =>
      emoji.resolveEmojiAssetSizeBytes(emojiId, animatedHint, {
        fetchContentLengthWithFallback: emoji.fetchContentLengthWithFallback
      })
  });

  const liveReportProjectionService = live.createLiveReportProjectionService({
    LiveCaptureService: live,
    ChannelType: require('discord.js').ChannelType,
    sortSnowflakesAscending: Helper.sortSnowflakesAscending,
    isMessageContainerChannel: flow.isMessageContainerChannel,
    executeWithRateLimitRetry,
    queueReadStateRecord: flow.queueReadStateRecord,
    snowflakeToBigInt: Helper.snowflakeToBigInt,
    applyArtifactAnalysisToStats: stats.applyArtifactAnalysisToStats,
    updateTopLocationStats: stats.updateTopLocationStats,
    updateTopReactedMessages: stats.updateTopReactedMessages,
    buildReportIndex: live.buildReportIndex,
    decreaseLivePendingMessages: live.decreaseLivePendingMessages,
    sleep: Helper.sleep,
    recordRunBoundaryNewestCandidate: flowRuntimeFacadeService.recordRunBoundaryNewestCandidate,
    createMessageRecord,
    extractMessageReactions: (message) => emoji.extractMessageReactions(message, { buildCustomEmojiUrl }),
    persistFirstBoundaryTempForLocation: flowRuntimeFacadeService.persistFirstBoundaryTempForLocation,
    persistFirstBoundaryForLocation: flowRuntimeFacadeService.persistFirstBoundaryForLocation,
    loadFirstBoundaryForLocation: flowRuntimeFacadeService.loadFirstBoundaryForLocation,
    resolveLocationUncertaintyBoundary: live.resolveLocationUncertaintyBoundary
  });

  const sessionShared = {
    observer,
    status,
    live,
    top,
    flow,
    history,
    emoji,
    stats,
    files,
    RequestPacer,
    createRateControlService,
    executeWithRateLimitRetry,
    runningStatsFacadeService,
    liveReportProjectionService,
    analyzeMessageArtifacts,
    buildCustomEmojiUrl,
    createMessageRecord
  };

  const phaseShared = {
    storage,
    live,
    top,
    flow,
    history,
    stats,
    files,
    executeWithRateLimitRetry,
    flowRuntimeFacadeService,
    liveReportProjectionService
  };

  return {
    storage,
    pacing,
    observer,
    status,
    live,
    top,
    flow,
    history,
    emoji,
    stats,
    files,
    RequestPacer,
    executeWithRateLimitRetry,
    createRateControlService,
    flowRuntimeFacadeService,
    runningStatsFacadeService,
    runtimeBootstrapService,
    liveReportProjectionService,
    sessionShared,
    phaseShared,
    analyzeMessageArtifacts,
    createMessageRecord,
    buildCustomEmojiUrl
  };
}

module.exports = {
  createServiceHub
};
