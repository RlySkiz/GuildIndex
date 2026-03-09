const { estimateMessageSize, analyzeMessageArtifacts, buildCustomEmojiUrl } = require('../Stats/ByteEstimator');
const { createMessageRecord } = require('../Flow/MessageRecordFactory');
const { Pacing } = require('../Pacing');
const { Observer } = require('../Observer');
const { Status } = require('../Status');
const { Live } = require('../Live');
const { Top } = require('../Top');
const { Flow } = require('../Flow');
const { History } = require('../History');
const { Emoji } = require('../Emoji');
const { Stats } = require('../Stats');
const { Files } = require('../Files');
const { Storage } = require('../../storage/Storage');
const { Helper } = require('../../../util/Helper');

function createServiceHub() {
  const storage = new Storage();
  const pacing = new Pacing();
  const observer = new Observer();
  const status = new Status();
  const live = new Live();
  const top = new Top();
  const flow = new Flow();
  const history = new History();
  const emoji = new Emoji();
  const stats = new Stats();
  const files = new Files();

  const { RequestPacer, executeWithRateLimitRetry, createRateControlService } = pacing;

  const flowRuntimeFacadeService = flow.createFlowRuntimeFacadeService({
    fetchAllMessagesService: flow.fetchAllMessages,
    fetchMessagesAfterService: flow.fetchMessagesAfter,
    upsertThreadReportService: flow.upsertThreadReport,
    collectThreadsByParentService: flow.collectThreadsByParent,
    requiresFullHistoryBackfillService: flow.requiresFullHistoryBackfill,
    scanThreadService: flow.scanThread,
    recordFirstBoundaryCandidateService: flow.recordFirstBoundaryCandidate,
    recordRunBoundaryNewestCandidateService: flow.recordRunBoundaryNewestCandidate,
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
    isMessageContainerChannel: flow.isMessageContainerChannel
  });

  const runningStatsFacadeService = stats.createRunningStatsFacadeService({
    createArtifactStatsRebuilder: stats.createArtifactStatsRebuilder,
    createPersistedStatsHydrator: stats.createPersistedStatsHydrator,
    createTopSnapshotBuilder: top.createTopSnapshotBuilder,
    listMessageShardFiles: storage.listMessageShardFiles,
    CUSTOM_EMOJI_SIZE_FALLBACK_BYTES: stats.StatsAggregationService.CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
    parseCustomEmojiToken: emoji.parseCustomEmojiToken,
    buildCustomEmojiTokenFromParts: emoji.buildCustomEmojiTokenFromParts,
    getTopEmojis: top.getTopEmojis,
    getTopPostedLocations: stats.StatsAggregationService.getTopPostedLocations,
    getTopReactedMessages: stats.StatsAggregationService.getTopReactedMessages
  });

  const runtimeBootstrapService = stats.createRuntimeBootstrapService({
    createRunningStats: stats.StatsAggregationService.createRunningStats,
    createRuntimeSnapshotService: stats.createRuntimeSnapshotService,
    hydrateRunningStatsFromPersistedData: (...args) => runningStatsFacadeService.hydrateRunningStatsFromPersistedData(...args),
    createLiveCaptureState: live.LiveCaptureService.createLiveCaptureState,
    createEmojiAssetSizeResolutionService: emoji.createEmojiAssetSizeResolutionService,
    recalculateUniqueEmojiAssetTotals: stats.StatsAggregationService.recalculateUniqueEmojiAssetTotals,
    extractUniqueCustomEmojiIds: emoji.extractUniqueCustomEmojiIds,
    parseCustomEmojiToken: emoji.parseCustomEmojiToken,
    resolveEmojiAssetSizeBytes: async (emojiId, animatedHint = null) =>
      emoji.resolveEmojiAssetSizeBytes(emojiId, animatedHint, {
        fetchContentLengthWithFallback: emoji.fetchContentLengthWithFallback
      })
  });

  const liveReportProjectionService = live.createLiveReportProjectionService({
    LiveCaptureService: live.LiveCaptureService,
    ChannelType: require('discord.js').ChannelType,
    sortSnowflakesAscending: Helper.sortSnowflakesAscending,
    isMessageContainerChannel: flow.isMessageContainerChannel,
    executeWithRateLimitRetry,
    queueReadStateRecord: flow.queueReadStateRecord,
    snowflakeToBigInt: Helper.snowflakeToBigInt,
    applyArtifactAnalysisToStats: stats.StatsAggregationService.applyArtifactAnalysisToStats,
    updateTopLocationStats: stats.StatsAggregationService.updateTopLocationStats,
    updateTopReactedMessages: stats.StatsAggregationService.updateTopReactedMessages,
    buildReportIndex: live.LiveCaptureService.buildReportIndex,
    decreaseLivePendingMessages: live.LiveCaptureService.decreaseLivePendingMessages,
    sleep: Helper.sleep,
    recordRunBoundaryNewestCandidate: flowRuntimeFacadeService.recordRunBoundaryNewestCandidate,
    createMessageRecord,
    extractMessageReactions: (message) => emoji.extractMessageReactions(message, { buildCustomEmojiUrl }),
    persistFirstBoundaryTempForLocation: flowRuntimeFacadeService.persistFirstBoundaryTempForLocation,
    persistFirstBoundaryForLocation: flowRuntimeFacadeService.persistFirstBoundaryForLocation,
    loadFirstBoundaryForLocation: flowRuntimeFacadeService.loadFirstBoundaryForLocation,
    resolveLocationUncertaintyBoundary: live.LiveCaptureService.resolveLocationUncertaintyBoundary
  });

  return {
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
    analyzeMessageArtifacts,
    createMessageRecord,
    buildCustomEmojiUrl
  };
}

module.exports = {
  createServiceHub
};
