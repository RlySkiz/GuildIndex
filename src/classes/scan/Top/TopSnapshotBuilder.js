function createTopSnapshotBuilder(deps = {}) {
  const {
    parseCustomEmojiToken,
    buildCustomEmojiTokenFromParts,
    getTopEmojis,
    getTopPostedLocations,
    getTopReactedMessages
  } = deps;

  function buildTopTempSnapshotPayload(runningStats, guildId, options = {}) {
    const toSnapshotEmojiRecord = (entry = {}) => {
      const sourceToken = String(entry?.emoji || '').trim();
      const parsedSource = parseCustomEmojiToken(sourceToken);
      const isCustom = Boolean(parsedSource);
      const originalName = isCustom
        ? String(parsedSource?.name || entry?.name || '').trim() || null
        : null;
      const originalId = isCustom
        ? String(parsedSource?.id || '').trim() || null
        : null;
      const isAnimated = isCustom ? Boolean(parsedSource?.animated) : false;
      const appName = String(entry?.applicationEmojiName || '').trim() || null;
      const appId = String(entry?.applicationEmojiId || '').trim() || null;
      const fromGuild = Boolean(
        isCustom &&
        String(entry?.status || '') === 'server-emoji-available'
      );

      let display = sourceToken;
      if (isCustom) {
        const hasAppMapping = Boolean(appId && appName);
        const preferGuildNative = Boolean(fromGuild && !hasAppMapping);
        const renderId = preferGuildNative ? originalId : (appId || originalId);
        const renderName = preferGuildNative ? originalName : (appName || originalName);
        display = buildCustomEmojiTokenFromParts({
          id: renderId,
          name: renderName,
          animated: Boolean(entry?.applicationEmojiAnimated ?? isAnimated),
          fallback: sourceToken
        }) || sourceToken;
      }

      return {
        emoji: sourceToken || display,
        display,
        count: Math.max(0, Number(entry?.count || 0)),
        isCustom,
        originalName,
        originalId,
        appName,
        appId,
        fromGuild
      };
    };

    const rawTopEmojis = getTopEmojis(runningStats, 100);
    const resolvedTopEmojis = Array.isArray(options.resolvedTopEmojis)
      ? options.resolvedTopEmojis
      : [];
    const unifiedByKey = new Map();
    for (const entry of rawTopEmojis) {
      const parsed = parseCustomEmojiToken(entry?.emoji);
      const key = parsed
        ? `custom:${String(parsed.id || '').trim()}`
        : `unicode:${String(entry?.emoji || '').trim()}`;
      unifiedByKey.set(key, toSnapshotEmojiRecord(entry));
    }
    for (const entry of resolvedTopEmojis) {
      const parsed = parseCustomEmojiToken(entry?.emoji);
      const key = parsed
        ? `custom:${String(parsed.id || '').trim()}`
        : `unicode:${String(entry?.emoji || '').trim()}`;
      const existing = unifiedByKey.get(key);
      const next = toSnapshotEmojiRecord(entry);
      if (!existing) {
        unifiedByKey.set(key, next);
        continue;
      }
      unifiedByKey.set(key, {
        ...existing,
        ...next,
        count: Math.max(Number(existing?.count || 0), Number(next?.count || 0)),
        fromGuild: Boolean(next?.fromGuild)
      });
    }
    const unifiedTopEmojis = [...unifiedByKey.values()]
      .sort((a, b) => Number(b?.count || 0) - Number(a?.count || 0))
      .slice(0, 100);

    return {
      updatedAt: new Date().toISOString(),
      guildId: String(guildId || '').trim() || null,
      emojis: unifiedTopEmojis,
      topEmojis: unifiedTopEmojis,
      topLocations: getTopPostedLocations(runningStats, 100),
      topReactedMessages: getTopReactedMessages(runningStats, 100)
    };
  }

  return {
    buildTopTempSnapshotPayload
  };
}

module.exports = {
  createTopSnapshotBuilder
};
