const CUSTOM_EMOJI_SIZE_FALLBACK_BYTES = 256 * 1024;

function createRunningStats() {
  return {
    historyMessagesScanned: 0,
    liveMessagesApplied: 0,
    totalEstimatedBytes: 0,
    apiPayloadBytes: 0,
    declaredMediaBytes: 0,
    dedupDeclaredMediaBytes: 0,
    unknownMediaReferenceCount: 0,
    dedupUnknownMediaReferenceCount: 0,
    dedupDeclaredMediaRefs: new Map(),
    dedupUnknownMediaRefs: new Map(),
    attachmentCount: 0,
    attachmentBytes: 0,
    attachmentImageCount: 0,
    attachmentImageBytes: 0,
    attachmentVideoCount: 0,
    attachmentVideoBytes: 0,
    attachmentOtherCount: 0,
    attachmentOtherBytes: 0,
    emojiCount: 0,
    emojiBytes: 0,
    reactionEmojiCount: 0,
    reactionEmojiBytes: 0,
    uniqueEmojiRefCounts: new Map(),
    uniqueEmojiCount: 0,
    customEmojiAssetSizeById: new Map(),
    uniqueEmojiAssetBytes: 0,
    uniqueEmojiAssetFallbackCount: 0,
    gifCount: 0,
    gifBytes: 0,
    embedCount: 0,
    embedBytes: 0,
    stickerCount: 0,
    stickerBytes: 0,
    topEmojiCounts: new Map(),
    topLocationCounts: new Map(),
    topReactedMessages: new Map()
  };
}

function recalculateUniqueEmojiAssetTotals(stats) {
  let totalBytes = 0;
  let fallbackCount = 0;
  for (const [key] of stats.uniqueEmojiRefCounts.entries()) {
    const match = /^custom:(\d+)$/.exec(String(key || ''));
    if (!match) {
      continue;
    }
    const emojiId = String(match[1] || '').trim();
    if (!emojiId) {
      continue;
    }
    const resolvedSize = Number(stats.customEmojiAssetSizeById.get(emojiId));
    if (Number.isFinite(resolvedSize) && resolvedSize >= 0) {
      totalBytes += resolvedSize;
    } else {
      totalBytes += CUSTOM_EMOJI_SIZE_FALLBACK_BYTES;
      fallbackCount += 1;
    }
  }
  stats.uniqueEmojiAssetBytes = Math.max(0, Number(totalBytes || 0));
  stats.uniqueEmojiAssetFallbackCount = Math.max(0, Number(fallbackCount || 0));
}

function normalizeAttachmentTotals(stats = {}) {
  const imagesCount = Math.max(0, Number(stats.attachmentImageCount || 0));
  const videosCount = Math.max(0, Number(stats.attachmentVideoCount || 0));
  const gifsCount = Math.max(0, Number(stats.gifCount || 0));
  const otherCount = Math.max(0, Number(stats.attachmentOtherCount || 0));
  const imagesBytes = Math.max(0, Number(stats.attachmentImageBytes || 0));
  const videosBytes = Math.max(0, Number(stats.attachmentVideoBytes || 0));
  const gifsBytes = Math.max(0, Number(stats.gifBytes || 0));
  const otherBytes = Math.max(0, Number(stats.attachmentOtherBytes || 0));
  return {
    attachmentCount: imagesCount + videosCount + gifsCount + otherCount,
    attachmentBytes: imagesBytes + videosBytes + gifsBytes + otherBytes
  };
}

function applyUniqueEmojiRefs(stats, analysis = {}, reactions = null, direction = 1) {
  const delta = Number(direction || 0);
  if (!delta) {
    return;
  }

  const keys = new Set();
  for (const ref of (analysis?.emojiRefs || [])) {
    const id = String(ref?.id || '').trim();
    if (id) {
      keys.add(`custom:${id}`);
      continue;
    }
    const token = String(ref?.token || '').trim();
    if (token) {
      keys.add(`unicode:${token}`);
    }
  }
  for (const entry of (reactions?.entries || [])) {
    const id = String(entry?.id || '').trim();
    if (id) {
      keys.add(`custom:${id}`);
      continue;
    }
    const token = String(entry?.token || entry?.emoji || '').trim();
    if (token) {
      keys.add(`unicode:${token}`);
    }
  }

  for (const key of keys) {
    const current = Number(stats.uniqueEmojiRefCounts.get(key) || 0);
    const next = current + delta;
    if (next > 0) {
      stats.uniqueEmojiRefCounts.set(key, next);
    } else {
      stats.uniqueEmojiRefCounts.delete(key);
    }
  }

  stats.uniqueEmojiCount = stats.uniqueEmojiRefCounts.size;
  recalculateUniqueEmojiAssetTotals(stats);
}

function recalculateDedupMediaTotals(stats) {
  stats.dedupDeclaredMediaBytes = [...stats.dedupDeclaredMediaRefs.values()]
    .reduce((sum, entry) => sum + Math.max(0, Number(entry?.bytes || 0)), 0);
  stats.dedupUnknownMediaReferenceCount = [...stats.dedupUnknownMediaRefs.values()]
    .filter((entry) => Math.max(0, Number(entry?.refCount || 0)) > 0)
    .length;
}

function applyMediaRefsToDedup(stats, analysis = {}, direction = 1) {
  const delta = Number(direction || 0);
  if (!delta) {
    return;
  }

  for (const ref of (analysis?.mediaDeclaredRefs || [])) {
    const key = String(ref?.key || '').trim();
    if (!key) {
      continue;
    }

    const bytes = Math.max(0, Number(ref?.bytes || 0));
    const current = stats.dedupDeclaredMediaRefs.get(key) || { bytes, refCount: 0 };
    const nextRefCount = Number(current.refCount || 0) + delta;
    if (nextRefCount <= 0) {
      stats.dedupDeclaredMediaRefs.delete(key);
    } else {
      stats.dedupDeclaredMediaRefs.set(key, {
        bytes: Math.max(0, Number(current.bytes || bytes)),
        refCount: nextRefCount
      });
    }
  }

  for (const ref of (analysis?.mediaUnknownRefs || [])) {
    const key = String(ref?.key || '').trim();
    if (!key) {
      continue;
    }

    const current = stats.dedupUnknownMediaRefs.get(key) || { refCount: 0 };
    const nextRefCount = Number(current.refCount || 0) + delta;
    if (nextRefCount <= 0) {
      stats.dedupUnknownMediaRefs.delete(key);
    } else {
      stats.dedupUnknownMediaRefs.set(key, {
        refCount: nextRefCount
      });
    }
  }

  recalculateDedupMediaTotals(stats);
}

function updateTopReactedMessages(stats, payload = {}) {
  const messageId = String(payload.messageId || '').trim();
  if (!messageId) {
    return;
  }

  const reactionCount = Math.max(0, Number(payload.reactionCount || 0));
  if (reactionCount <= 0) {
    stats.topReactedMessages.delete(messageId);
    return;
  }

  const existing = stats.topReactedMessages.get(messageId) || {
    messageId,
    messageUrl: payload.messageUrl || null,
    channelId: payload.channelId || null,
    channelName: payload.channelName || null,
    parentId: payload.parentId || null,
    parentName: payload.parentName || null,
    isThread: Boolean(payload.isThread),
    reactionCount: 0
  };

  stats.topReactedMessages.set(messageId, {
    ...existing,
    messageUrl: payload.messageUrl || existing.messageUrl,
    channelId: payload.channelId || existing.channelId,
    channelName: payload.channelName || existing.channelName,
    parentId: payload.parentId != null ? payload.parentId : existing.parentId,
    parentName: payload.parentName != null ? payload.parentName : existing.parentName,
    isThread: payload.isThread != null ? Boolean(payload.isThread) : existing.isThread,
    reactionCount
  });
}

function getTopReactedMessages(stats, limit = 10) {
  return [...stats.topReactedMessages.values()]
    .sort((a, b) => {
      if (b.reactionCount !== a.reactionCount) {
        return b.reactionCount - a.reactionCount;
      }
      return String(a.messageId).localeCompare(String(b.messageId));
    })
    .slice(0, limit);
}

function updateTopLocationStats(stats, payload = {}) {
  const locationId = String(payload.locationId || '').trim();
  if (!locationId) {
    return;
  }

  const existing = stats.topLocationCounts.get(locationId) || {
    locationId,
    name: payload.name || `unknown-${locationId}`,
    parentId: payload.parentId || null,
    parentName: payload.parentName || null,
    isThread: Boolean(payload.isThread),
    messageCount: 0,
    emojiCount: 0,
    gifCount: 0
  };

  const nextMessageCount = Math.max(0, Number(existing.messageCount || 0) + Number(payload.messageDelta || 0));
  const nextEmojiCount = Math.max(0, Number(existing.emojiCount || 0) + Number(payload.emojiDelta || 0));
  const nextGifCount = Math.max(0, Number(existing.gifCount || 0) + Number(payload.gifDelta || 0));

  if (nextMessageCount <= 0 && nextEmojiCount <= 0 && nextGifCount <= 0) {
    stats.topLocationCounts.delete(locationId);
    return;
  }

  stats.topLocationCounts.set(locationId, {
    ...existing,
    name: payload.name || existing.name,
    parentId: payload.parentId != null ? payload.parentId : existing.parentId,
    parentName: payload.parentName != null ? payload.parentName : existing.parentName,
    isThread: payload.isThread != null ? Boolean(payload.isThread) : existing.isThread,
    messageCount: nextMessageCount,
    emojiCount: nextEmojiCount,
    gifCount: nextGifCount
  });
}

function getTopPostedLocations(stats, limit = 10) {
  return [...stats.topLocationCounts.values()]
    .sort((a, b) => {
      if (b.messageCount !== a.messageCount) {
        return b.messageCount - a.messageCount;
      }
      if (b.emojiCount !== a.emojiCount) {
        return b.emojiCount - a.emojiCount;
      }
      return (a.name || '').localeCompare(b.name || '');
    })
    .slice(0, limit);
}

function applyArtifactAnalysisToStats(stats, analysis, source = 'history', reactions = null) {
  if (source === 'live') {
    stats.liveMessagesApplied += 1;
  } else {
    stats.historyMessagesScanned += 1;
  }

  stats.attachmentCount += Number(analysis.attachmentCount || 0);
  stats.apiPayloadBytes += Number(analysis.apiPayloadBytes || 0);
  stats.declaredMediaBytes += Number(analysis.attachmentBytes || 0);
  stats.unknownMediaReferenceCount += Number((analysis.mediaUnknownRefs || []).length || 0);
  stats.attachmentBytes += Number(analysis.attachmentBytes || 0);
  stats.attachmentImageCount += Number(analysis.attachmentTypeCounts?.images || 0);
  stats.attachmentImageBytes += Number(analysis.attachmentTypeBytes?.images || 0);
  stats.attachmentVideoCount += Number(analysis.attachmentTypeCounts?.videos || 0);
  stats.attachmentVideoBytes += Number(analysis.attachmentTypeBytes?.videos || 0);
  stats.attachmentOtherCount +=
    Number(analysis.attachmentTypeCounts?.other || 0) +
    Number(analysis.attachmentTypeCounts?.audio || 0) +
    Number(analysis.attachmentTypeCounts?.files || 0);
  stats.attachmentOtherBytes +=
    Number(analysis.attachmentTypeBytes?.other || 0) +
    Number(analysis.attachmentTypeBytes?.audio || 0) +
    Number(analysis.attachmentTypeBytes?.files || 0);
  stats.emojiCount += Number(analysis.emojiCount || 0);
  stats.emojiBytes += Number(analysis.emojiBytes || 0);
  stats.reactionEmojiCount += Math.max(0, Number(reactions?.uniqueReactions || 0));
  stats.reactionEmojiBytes += Math.max(0, Number(reactions?.uniqueReactionEmojiBytes || 0));
  stats.gifCount += Number(analysis.gifCount || 0);
  stats.gifBytes += Number(analysis.gifBytes || 0);
  stats.embedCount += Number(analysis.embedCount || 0);
  stats.embedBytes += Number(analysis.embedBytes || 0);
  stats.stickerCount += Number(analysis.stickerCount || 0);
  stats.stickerBytes += Number(analysis.stickerBytes || 0);
  applyMediaRefsToDedup(stats, analysis, 1);

  for (const token of analysis.emojiTokens || []) {
    const current = stats.topEmojiCounts.get(token) || 0;
    stats.topEmojiCounts.set(token, current + 1);
  }
  applyUniqueEmojiRefs(stats, analysis, reactions, 1);
}

function removeArtifactAnalysisFromStats(stats, analysis, source = 'history', reactions = null) {
  if (source === 'live') {
    stats.liveMessagesApplied = Math.max(0, Number(stats.liveMessagesApplied || 0) - 1);
  } else {
    stats.historyMessagesScanned = Math.max(0, Number(stats.historyMessagesScanned || 0) - 1);
  }

  stats.attachmentCount = Math.max(0, Number(stats.attachmentCount || 0) - Number(analysis.attachmentCount || 0));
  stats.apiPayloadBytes = Math.max(0, Number(stats.apiPayloadBytes || 0) - Number(analysis.apiPayloadBytes || 0));
  stats.declaredMediaBytes = Math.max(0, Number(stats.declaredMediaBytes || 0) - Number(analysis.attachmentBytes || 0));
  stats.unknownMediaReferenceCount = Math.max(
    0,
    Number(stats.unknownMediaReferenceCount || 0) - Number((analysis.mediaUnknownRefs || []).length || 0)
  );
  stats.attachmentBytes = Math.max(0, Number(stats.attachmentBytes || 0) - Number(analysis.attachmentBytes || 0));
  stats.attachmentImageCount = Math.max(0, Number(stats.attachmentImageCount || 0) - Number(analysis.attachmentTypeCounts?.images || 0));
  stats.attachmentImageBytes = Math.max(0, Number(stats.attachmentImageBytes || 0) - Number(analysis.attachmentTypeBytes?.images || 0));
  stats.attachmentVideoCount = Math.max(0, Number(stats.attachmentVideoCount || 0) - Number(analysis.attachmentTypeCounts?.videos || 0));
  stats.attachmentVideoBytes = Math.max(0, Number(stats.attachmentVideoBytes || 0) - Number(analysis.attachmentTypeBytes?.videos || 0));
  stats.attachmentOtherCount = Math.max(
    0,
    Number(stats.attachmentOtherCount || 0) -
      Number(analysis.attachmentTypeCounts?.other || 0) -
      Number(analysis.attachmentTypeCounts?.audio || 0) -
      Number(analysis.attachmentTypeCounts?.files || 0)
  );
  stats.attachmentOtherBytes = Math.max(
    0,
    Number(stats.attachmentOtherBytes || 0) -
      Number(analysis.attachmentTypeBytes?.other || 0) -
      Number(analysis.attachmentTypeBytes?.audio || 0) -
      Number(analysis.attachmentTypeBytes?.files || 0)
  );
  stats.emojiCount = Math.max(0, Number(stats.emojiCount || 0) - Number(analysis.emojiCount || 0));
  stats.emojiBytes = Math.max(0, Number(stats.emojiBytes || 0) - Number(analysis.emojiBytes || 0));
  stats.reactionEmojiCount = Math.max(0, Number(stats.reactionEmojiCount || 0) - Math.max(0, Number(reactions?.uniqueReactions || 0)));
  stats.reactionEmojiBytes = Math.max(0, Number(stats.reactionEmojiBytes || 0) - Math.max(0, Number(reactions?.uniqueReactionEmojiBytes || 0)));
  stats.gifCount = Math.max(0, Number(stats.gifCount || 0) - Number(analysis.gifCount || 0));
  stats.gifBytes = Math.max(0, Number(stats.gifBytes || 0) - Number(analysis.gifBytes || 0));
  stats.embedCount = Math.max(0, Number(stats.embedCount || 0) - Number(analysis.embedCount || 0));
  stats.embedBytes = Math.max(0, Number(stats.embedBytes || 0) - Number(analysis.embedBytes || 0));
  stats.stickerCount = Math.max(0, Number(stats.stickerCount || 0) - Number(analysis.stickerCount || 0));
  stats.stickerBytes = Math.max(0, Number(stats.stickerBytes || 0) - Number(analysis.stickerBytes || 0));
  applyMediaRefsToDedup(stats, analysis, -1);

  for (const token of analysis.emojiTokens || []) {
    const current = Number(stats.topEmojiCounts.get(token) || 0);
    if (current <= 1) {
      stats.topEmojiCounts.delete(token);
    } else {
      stats.topEmojiCounts.set(token, current - 1);
    }
  }
  applyUniqueEmojiRefs(stats, analysis, reactions, -1);
}

function getTopEmojis(stats, limit = 20, parseCustomEmojiToken) {
  const grouped = new Map();

  for (const [token, rawCount] of stats.topEmojiCounts.entries()) {
    const count = Number(rawCount || 0);
    if (!count) {
      continue;
    }

    const parsed = typeof parseCustomEmojiToken === 'function' ? parseCustomEmojiToken(token) : null;
    if (parsed) {
      const sourceId = String(parsed.id || '').trim();
      const key = sourceId ? `custom-id:${sourceId}` : `custom:${String(parsed.name || '').trim().toLowerCase()}`;
      const existing = grouped.get(key) || {
        key,
        emoji: token,
        name: parsed.name,
        isCustom: true,
        count: 0,
        representativeCount: 0
      };

      existing.count += count;
      if (count > existing.representativeCount) {
        existing.emoji = token;
        existing.representativeCount = count;
      }

      grouped.set(key, existing);
      continue;
    }

    const unicodeKey = `unicode:${String(token)}`;
    const existingUnicode = grouped.get(unicodeKey) || {
      key: unicodeKey,
      emoji: token,
      name: String(token),
      isCustom: false,
      count: 0,
      representativeCount: 0
    };
    existingUnicode.count += count;
    grouped.set(unicodeKey, existingUnicode);
  }

  return [...grouped.values()]
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return String(a.name || '').localeCompare(String(b.name || ''));
    })
    .slice(0, limit)
    .map((entry) => ({
      emoji: entry.emoji,
      count: entry.count,
      name: entry.name,
      isCustom: entry.isCustom
    }));
}

module.exports = {
  CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
  createRunningStats,
  recalculateUniqueEmojiAssetTotals,
  normalizeAttachmentTotals,
  applyUniqueEmojiRefs,
  recalculateDedupMediaTotals,
  applyMediaRefsToDedup,
  updateTopReactedMessages,
  getTopReactedMessages,
  updateTopLocationStats,
  getTopPostedLocations,
  applyArtifactAnalysisToStats,
  removeArtifactAnalysisFromStats,
  getTopEmojis
};
