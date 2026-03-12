const { Helper } = require('../../../util/Helper');

function createArtifactStatsRebuilder(deps = {}) {
  const {
    listMessageShardFiles,
    CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
    parseCustomEmojiToken
  } = deps;

  async function rebuildArtifactStatsFromStoredMessages(messagesRootPath, emojiAssetSizeById = new Map()) {
    const files = await listMessageShardFiles(messagesRootPath);
    if (!Array.isArray(files) || files.length === 0) {
      return null;
    }

    const deletedIds = new Set();
    for (const filePath of files) {
      try {
        const lines = await Helper.readJsonLinesIfExists(filePath);
        for (const parsed of lines) {
          if (String(parsed?.recordType || '') === 'message-delete' && parsed?.id) {
            deletedIds.add(String(parsed.id));
          }
        }
      } catch {
      }
    }

    const seenIds = new Set();
    const uniqueEmojiRefs = new Set();
    const totals = {
      totalMessages: 0,
      apiPayloadBytes: 0,
      attachmentCount: 0,
      attachmentBytes: 0,
      attachmentImageCount: 0,
      attachmentImageBytes: 0,
      attachmentVideoCount: 0,
      attachmentVideoBytes: 0,
      attachmentOtherCount: 0,
      attachmentOtherBytes: 0,
      gifCount: 0,
      gifBytes: 0,
      stickerCount: 0,
      stickerBytes: 0,
      emojiCount: 0,
      reactionEmojiCount: 0,
      uniqueEmojiCount: 0,
      uniqueEmojiAssetBytes: 0
    };

    for (const filePath of files) {
      try {
        const lines = await Helper.readJsonLinesIfExists(filePath);
        for (const parsed of lines) {
          if (parsed?.recordType) {
            continue;
          }
          const messageId = String(parsed?.id || '').trim();
          if (!messageId || seenIds.has(messageId) || deletedIds.has(messageId)) {
            continue;
          }
          seenIds.add(messageId);
          totals.totalMessages += 1;

          const analysis = parsed?.artifactAnalysis || {};
          const reactions = parsed?.reactions || {};
          totals.apiPayloadBytes += Math.max(0, Number(analysis.apiPayloadBytes || 0));
          totals.attachmentCount += Math.max(0, Number(analysis.attachmentCount || 0));
          totals.attachmentBytes += Math.max(0, Number(analysis.attachmentBytes || 0));
          totals.attachmentImageCount += Math.max(0, Number(analysis?.attachmentTypeCounts?.images || 0));
          totals.attachmentImageBytes += Math.max(0, Number(analysis?.attachmentTypeBytes?.images || 0));
          totals.attachmentVideoCount += Math.max(0, Number(analysis?.attachmentTypeCounts?.videos || 0));
          totals.attachmentVideoBytes += Math.max(0, Number(analysis?.attachmentTypeBytes?.videos || 0));
          totals.attachmentOtherCount +=
            Math.max(0, Number(analysis?.attachmentTypeCounts?.other || 0)) +
            Math.max(0, Number(analysis?.attachmentTypeCounts?.audio || 0)) +
            Math.max(0, Number(analysis?.attachmentTypeCounts?.files || 0));
          totals.attachmentOtherBytes +=
            Math.max(0, Number(analysis?.attachmentTypeBytes?.other || 0)) +
            Math.max(0, Number(analysis?.attachmentTypeBytes?.audio || 0)) +
            Math.max(0, Number(analysis?.attachmentTypeBytes?.files || 0));
          totals.gifCount += Math.max(0, Number(analysis.gifCount || 0));
          totals.gifBytes += Math.max(0, Number(analysis.gifBytes || 0));
          totals.stickerCount += Math.max(0, Number(analysis.stickerCount || 0));
          totals.stickerBytes += Math.max(0, Number(analysis.stickerBytes || 0));
          totals.emojiCount += Math.max(0, Number(analysis.emojiCount || 0));
          totals.reactionEmojiCount += Math.max(0, Number(reactions?.uniqueReactions || 0));

          for (const ref of (analysis?.emojiRefs || [])) {
            const id = String(ref?.id || '').trim();
            if (id) {
              uniqueEmojiRefs.add(`custom:${id}`);
            } else {
              const token = String(ref?.token || '').trim();
              if (token) {
                const custom = typeof parseCustomEmojiToken === 'function'
                  ? parseCustomEmojiToken(token)
                  : null;
                if (custom?.id) {
                  uniqueEmojiRefs.add(`custom:${custom.id}`);
                } else {
                  uniqueEmojiRefs.add(`unicode:${token}`);
                }
              }
            }
          }
          for (const reaction of (reactions?.entries || [])) {
            const id = String(reaction?.id || '').trim();
            if (id) {
              uniqueEmojiRefs.add(`custom:${id}`);
            } else {
              const token = String(reaction?.emoji || '').trim();
              if (token) {
                const custom = typeof parseCustomEmojiToken === 'function'
                  ? parseCustomEmojiToken(token)
                  : null;
                if (custom?.id) {
                  uniqueEmojiRefs.add(`custom:${custom.id}`);
                } else {
                  uniqueEmojiRefs.add(`unicode:${token}`);
                }
              }
            }
          }
        }
      } catch {
      }
    }

    totals.uniqueEmojiCount = uniqueEmojiRefs.size;
    let uniqueEmojiAssetBytes = 0;
    for (const ref of uniqueEmojiRefs) {
      if (!String(ref).startsWith('custom:')) {
        continue;
      }
      const emojiId = String(ref).slice('custom:'.length);
      const known = Number(emojiAssetSizeById.get(emojiId));
      if (Number.isFinite(known) && known > 0) {
        uniqueEmojiAssetBytes += known;
      } else {
        uniqueEmojiAssetBytes += CUSTOM_EMOJI_SIZE_FALLBACK_BYTES;
      }
    }
    totals.uniqueEmojiAssetBytes = Math.max(0, Number(uniqueEmojiAssetBytes || 0));
    return totals;
  }

  return {
    rebuildArtifactStatsFromStoredMessages
  };
}

module.exports = {
  createArtifactStatsRebuilder
};
