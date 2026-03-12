const path = require('path');
const { Helper } = require('../../../util/Helper');
const { mergePersistedSummaryFields } = require('../Files/OutputService');

function createPersistedStatsHydrator(deps = {}) {
  const {
    artifactStatsRebuilder
  } = deps;

  function hydrateTopMapsFromArrays(runningStats, topEmojis = [], topLocations = [], topReactedMessages = []) {
    if (Array.isArray(topEmojis)) {
      for (const entry of topEmojis) {
        const token = String(entry?.emoji || '').trim();
        const count = Math.max(0, Number(entry?.count || 0));
        if (!token || !Number.isFinite(count) || count <= 0) {
          continue;
        }
        runningStats.topEmojiCounts.set(token, count);
      }
    }

    if (Array.isArray(topLocations)) {
      for (const entry of topLocations) {
        const locationId = String(entry?.locationId || '').trim();
        if (!locationId) {
          continue;
        }
        runningStats.topLocationCounts.set(locationId, {
          locationId,
          name: String(entry?.name || `unknown-${locationId}`),
          parentId: String(entry?.parentId || '').trim() || null,
          parentName: String(entry?.parentName || '').trim() || null,
          isThread: Boolean(entry?.isThread),
          messageCount: Math.max(0, Number(entry?.messageCount || 0)),
          emojiCount: Math.max(0, Number(entry?.emojiCount || 0)),
          gifCount: Math.max(0, Number(entry?.gifCount || 0))
        });
      }
    }

    if (Array.isArray(topReactedMessages)) {
      for (const entry of topReactedMessages) {
        const messageId = String(entry?.messageId || '').trim();
        const reactionCount = Math.max(0, Number(entry?.reactionCount || 0));
        if (!messageId || !Number.isFinite(reactionCount) || reactionCount <= 0) {
          continue;
        }
        runningStats.topReactedMessages.set(messageId, {
          messageId,
          messageUrl: String(entry?.messageUrl || '').trim() || null,
          channelId: String(entry?.channelId || '').trim() || null,
          channelName: String(entry?.channelName || '').trim() || null,
          parentId: String(entry?.parentId || '').trim() || null,
          parentName: String(entry?.parentName || '').trim() || null,
          isThread: Boolean(entry?.isThread),
          reactionCount
        });
      }
    }
  }

  async function hydrateRunningStatsFromPersistedData(runningStats, options = {}) {
    const outputPath = String(options.outputPath || '').trim();
    const messagesRootPath = String(options.messagesRootPath || '').trim();
    if (!outputPath) {
      return false;
    }

    const output = await Helper.readJsonIfExists(outputPath);
    const artifactStats = (
      output?.metadata?.artifactStats && typeof output.metadata.artifactStats === 'object'
        ? output.metadata.artifactStats
        : (output?.runtime?.stats && typeof output.runtime.stats === 'object'
          ? output.runtime.stats
          : null)
    );
    const persistedReportSummary = mergePersistedSummaryFields(
      output?.summary && typeof output.summary === 'object' ? output.summary : {},
      output?.runtime?.reportSummary && typeof output.runtime.reportSummary === 'object'
        ? output.runtime.reportSummary
        : {}
    );

    if (artifactStats && typeof artifactStats === 'object') {
      runningStats.historyMessagesScanned = Helper.toNonNegativeNumber(artifactStats.historyMessagesScanned);
      runningStats.liveMessagesApplied = Helper.toNonNegativeNumber(artifactStats.liveMessagesApplied);
      runningStats.totalEstimatedBytes = Helper.toNonNegativeNumber(artifactStats.totalEstimatedBytes || persistedReportSummary?.totalEstimatedBytes || 0);
      runningStats.apiPayloadBytes = Helper.toNonNegativeNumber(artifactStats.apiPayloadBytes);
      runningStats.declaredMediaBytes = Helper.toNonNegativeNumber(artifactStats.declaredMediaBytes);
      runningStats.dedupDeclaredMediaBytes = Helper.toNonNegativeNumber(artifactStats.dedupDeclaredMediaBytes);
      runningStats.unknownMediaReferenceCount = Helper.toNonNegativeNumber(artifactStats.unknownMediaReferenceCount);
      runningStats.dedupUnknownMediaReferenceCount = Helper.toNonNegativeNumber(artifactStats.dedupUnknownMediaReferenceCount);
      runningStats.attachmentCount = Helper.toNonNegativeNumber(artifactStats.attachmentCount);
      runningStats.attachmentBytes = Helper.toNonNegativeNumber(artifactStats.attachmentBytes);
      runningStats.attachmentImageCount = Helper.toNonNegativeNumber(artifactStats.attachmentImageCount);
      runningStats.attachmentImageBytes = Helper.toNonNegativeNumber(artifactStats.attachmentImageBytes);
      runningStats.attachmentVideoCount = Helper.toNonNegativeNumber(artifactStats.attachmentVideoCount);
      runningStats.attachmentVideoBytes = Helper.toNonNegativeNumber(artifactStats.attachmentVideoBytes);
      runningStats.attachmentOtherCount = Helper.toNonNegativeNumber(artifactStats.attachmentOtherCount);
      runningStats.attachmentOtherBytes = Helper.toNonNegativeNumber(artifactStats.attachmentOtherBytes);
      runningStats.emojiCount = Helper.toNonNegativeNumber(artifactStats.emojiCount);
      runningStats.emojiBytes = Helper.toNonNegativeNumber(artifactStats.emojiBytes);
      runningStats.reactionEmojiCount = Helper.toNonNegativeNumber(artifactStats.reactionEmojiCount);
      runningStats.reactionEmojiBytes = Helper.toNonNegativeNumber(artifactStats.reactionEmojiBytes);
      runningStats.uniqueEmojiCount = Helper.toNonNegativeNumber(artifactStats.uniqueEmojiCount);
      runningStats.uniqueEmojiAssetBytes = Helper.toNonNegativeNumber(artifactStats.uniqueEmojiAssetBytes);
      runningStats.uniqueEmojiAssetFallbackCount = Helper.toNonNegativeNumber(artifactStats.uniqueEmojiAssetFallbackCount);
      runningStats.gifCount = Helper.toNonNegativeNumber(artifactStats.gifCount);
      runningStats.gifBytes = Helper.toNonNegativeNumber(artifactStats.gifBytes);
      runningStats.embedCount = Helper.toNonNegativeNumber(artifactStats.embedCount);
      runningStats.embedBytes = Helper.toNonNegativeNumber(artifactStats.embedBytes);
      runningStats.stickerCount = Helper.toNonNegativeNumber(artifactStats.stickerCount);
      runningStats.stickerBytes = Helper.toNonNegativeNumber(artifactStats.stickerBytes);
    }

    const summaryTotalMessages = Helper.toNonNegativeNumber(persistedReportSummary?.totalMessages || 0);
    if ((runningStats.historyMessagesScanned + runningStats.liveMessagesApplied) <= 0 && summaryTotalMessages > 0) {
      runningStats.historyMessagesScanned = summaryTotalMessages;
      runningStats.liveMessagesApplied = 0;
    }
    if (runningStats.uniqueEmojiCount <= 0) {
      runningStats.uniqueEmojiCount = Helper.toNonNegativeNumber(persistedReportSummary?.uniqueEmojiCount || 0);
    }
    if (runningStats.uniqueEmojiAssetBytes <= 0) {
      runningStats.uniqueEmojiAssetBytes = Helper.toNonNegativeNumber(
        persistedReportSummary?.uniqueEmojiAssetBytes ||
        persistedReportSummary?.uniqueEmojiBytes ||
        0
      );
    }

    const topRoot = path.join(path.dirname(outputPath), 'top');
    const [topEmoji, topChannel, topReact] = await Promise.all([
      Helper.readJsonIfExists(path.join(topRoot, 'emoji.json')),
      Helper.readJsonIfExists(path.join(topRoot, 'channel.json')),
      Helper.readJsonIfExists(path.join(topRoot, 'react.json'))
    ]);

    const topEmojis = Array.isArray(topEmoji?.topEmojis)
      ? topEmoji.topEmojis
      : (Array.isArray(artifactStats.topEmojis) ? artifactStats.topEmojis : []);
    const topLocations = Array.isArray(topChannel?.topLocations)
      ? topChannel.topLocations
      : (Array.isArray(artifactStats.topLocations) ? artifactStats.topLocations : []);
    const topReactedMessages = Array.isArray(topReact?.topReactedMessages)
      ? topReact.topReactedMessages
      : (Array.isArray(artifactStats.topReactedMessages) ? artifactStats.topReactedMessages : []);

    hydrateTopMapsFromArrays(runningStats, topEmojis, topLocations, topReactedMessages);

    const hasMissingAttachmentBreakdown =
      runningStats.attachmentCount > 0 &&
      runningStats.attachmentImageCount === 0 &&
      runningStats.attachmentVideoCount === 0 &&
      runningStats.attachmentOtherCount === 0;
    const hasMissingPayloadOrMessages =
      runningStats.apiPayloadBytes <= 0 ||
      (runningStats.historyMessagesScanned + runningStats.liveMessagesApplied) <= 0;
    const hasMissingEmojiAssetBytes =
      runningStats.uniqueEmojiCount > 0 &&
      runningStats.uniqueEmojiAssetBytes <= 0;
    if (messagesRootPath && (hasMissingAttachmentBreakdown || hasMissingPayloadOrMessages || hasMissingEmojiAssetBytes)) {
      const rebuilt = await artifactStatsRebuilder.rebuildArtifactStatsFromStoredMessages(messagesRootPath, runningStats.customEmojiAssetSizeById);
      if (rebuilt) {
        runningStats.historyMessagesScanned = Math.max(
          runningStats.historyMessagesScanned,
          Helper.toNonNegativeNumber(rebuilt.totalMessages)
        );
        runningStats.apiPayloadBytes = Math.max(runningStats.apiPayloadBytes, Helper.toNonNegativeNumber(rebuilt.apiPayloadBytes));
        runningStats.attachmentCount = Math.max(runningStats.attachmentCount, Helper.toNonNegativeNumber(rebuilt.attachmentCount));
        runningStats.attachmentBytes = Math.max(runningStats.attachmentBytes, Helper.toNonNegativeNumber(rebuilt.attachmentBytes));
        runningStats.attachmentImageCount = Math.max(runningStats.attachmentImageCount, Helper.toNonNegativeNumber(rebuilt.attachmentImageCount));
        runningStats.attachmentImageBytes = Math.max(runningStats.attachmentImageBytes, Helper.toNonNegativeNumber(rebuilt.attachmentImageBytes));
        runningStats.attachmentVideoCount = Math.max(runningStats.attachmentVideoCount, Helper.toNonNegativeNumber(rebuilt.attachmentVideoCount));
        runningStats.attachmentVideoBytes = Math.max(runningStats.attachmentVideoBytes, Helper.toNonNegativeNumber(rebuilt.attachmentVideoBytes));
        runningStats.attachmentOtherCount = Math.max(runningStats.attachmentOtherCount, Helper.toNonNegativeNumber(rebuilt.attachmentOtherCount));
        runningStats.attachmentOtherBytes = Math.max(runningStats.attachmentOtherBytes, Helper.toNonNegativeNumber(rebuilt.attachmentOtherBytes));
        runningStats.gifCount = Math.max(runningStats.gifCount, Helper.toNonNegativeNumber(rebuilt.gifCount));
        runningStats.gifBytes = Math.max(runningStats.gifBytes, Helper.toNonNegativeNumber(rebuilt.gifBytes));
        runningStats.stickerCount = Math.max(runningStats.stickerCount, Helper.toNonNegativeNumber(rebuilt.stickerCount));
        runningStats.stickerBytes = Math.max(runningStats.stickerBytes, Helper.toNonNegativeNumber(rebuilt.stickerBytes));
        runningStats.emojiCount = Math.max(runningStats.emojiCount, Helper.toNonNegativeNumber(rebuilt.emojiCount));
        runningStats.reactionEmojiCount = Math.max(runningStats.reactionEmojiCount, Helper.toNonNegativeNumber(rebuilt.reactionEmojiCount));
        runningStats.uniqueEmojiCount = Math.max(runningStats.uniqueEmojiCount, Helper.toNonNegativeNumber(rebuilt.uniqueEmojiCount));
        runningStats.uniqueEmojiAssetBytes = Math.max(runningStats.uniqueEmojiAssetBytes, Helper.toNonNegativeNumber(rebuilt.uniqueEmojiAssetBytes));
      }
    }
    return Boolean(artifactStats || topEmojis.length || topLocations.length || topReactedMessages.length);
  }

  return {
    hydrateTopMapsFromArrays,
    hydrateRunningStatsFromPersistedData
  };
}

module.exports = {
  createPersistedStatsHydrator
};
