function createRunningStatsFacadeService(context = {}) {
  const {
    createArtifactStatsRebuilder,
    createPersistedStatsHydrator,
    createTopSnapshotBuilder,
    listMessageShardFiles,
    CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
    parseCustomEmojiToken,
    buildCustomEmojiTokenFromParts,
    getTopEmojis,
    getTopPostedLocations,
    getTopReactedMessages
  } = context;

  let topSnapshotBuilderService = null;
  let artifactStatsRebuilderService = null;
  let persistedStatsHydratorService = null;

  const getServices = () => {
    if (!artifactStatsRebuilderService) {
      artifactStatsRebuilderService = createArtifactStatsRebuilder({
        listMessageShardFiles,
        CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
        parseCustomEmojiToken
      });
    }

    if (!persistedStatsHydratorService) {
      persistedStatsHydratorService = createPersistedStatsHydrator({
        artifactStatsRebuilder: artifactStatsRebuilderService
      });
    }

    if (!topSnapshotBuilderService) {
      topSnapshotBuilderService = createTopSnapshotBuilder({
        parseCustomEmojiToken,
        buildCustomEmojiTokenFromParts,
        getTopEmojis,
        getTopPostedLocations,
        getTopReactedMessages
      });
    }

    return {
      topSnapshotBuilderService,
      artifactStatsRebuilderService,
      persistedStatsHydratorService
    };
  };

  const buildTopTempSnapshotPayload = (runningStats, guildId, options = {}) =>
    getServices().topSnapshotBuilderService.buildTopTempSnapshotPayload(runningStats, guildId, options);

  const hydrateTopMapsFromArrays = (runningStats, topEmojis = [], topLocations = [], topReactedMessages = []) =>
    getServices().persistedStatsHydratorService.hydrateTopMapsFromArrays(runningStats, topEmojis, topLocations, topReactedMessages);

  const rebuildArtifactStatsFromStoredMessages = async (messagesRootPath, emojiAssetSizeById = new Map()) =>
    getServices().artifactStatsRebuilderService.rebuildArtifactStatsFromStoredMessages(messagesRootPath, emojiAssetSizeById);

  const hydrateRunningStatsFromPersistedData = async (runningStats, options = {}) =>
    getServices().persistedStatsHydratorService.hydrateRunningStatsFromPersistedData(runningStats, options);

  return {
    buildTopTempSnapshotPayload,
    hydrateTopMapsFromArrays,
    rebuildArtifactStatsFromStoredMessages,
    hydrateRunningStatsFromPersistedData
  };
}

module.exports = {
  createRunningStatsFacadeService
};
