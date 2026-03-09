function createTopSnapshotWriteService(context = {}) {
  const {
    fs,
    runningStats,
    topEmojiPath,
    topChannelsPath,
    topReactedPath,
    writeJsonAtomic,
    buildTopTempSnapshotPayload,
    getCachedResolvedTopEmojis
  } = context;

  let inFlight = false;
  let queued = false;
  let lastWriteAt = 0;

  const write = async (guildId, force = false, options = {}) => {
    const now = Date.now();
    if (!force && now - lastWriteAt < 1500) {
      queued = true;
      return;
    }

    if (inFlight) {
      queued = true;
      return;
    }

    inFlight = true;
    queued = false;
    try {
      let resolvedTopEmojis = [];
      const resolvedFromCache = Array.isArray(options.cachedResolvedTopEmojis)
        ? options.cachedResolvedTopEmojis
        : (Array.isArray(getCachedResolvedTopEmojis?.()) ? getCachedResolvedTopEmojis() : []);
      if (resolvedFromCache.length > 0) {
        resolvedTopEmojis = resolvedFromCache.slice(0, 100);
      } else {
        try {
          const existingRaw = await fs.readFile(topEmojiPath, 'utf8');
          const existingParsed = JSON.parse(existingRaw);
          if (Array.isArray(existingParsed?.emojis) && existingParsed.emojis.length) {
            resolvedTopEmojis = existingParsed.emojis.slice(0, 100);
          } else if (Array.isArray(existingParsed?.topEmojisResolved) && existingParsed.topEmojisResolved.length) {
            resolvedTopEmojis = existingParsed.topEmojisResolved.slice(0, 100);
          } else if (Array.isArray(existingParsed?.topEmojis) && existingParsed.topEmojis.length) {
            resolvedTopEmojis = existingParsed.topEmojis.slice(0, 100);
          }
        } catch {
        }
      }

      const payload = buildTopTempSnapshotPayload(runningStats, guildId, {
        resolvedTopEmojis
      });
      await Promise.all([
        writeJsonAtomic(topEmojiPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          emojis: payload.emojis,
          topEmojis: payload.topEmojis
        }),
        writeJsonAtomic(topChannelsPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          topLocations: payload.topLocations
        }),
        writeJsonAtomic(topReactedPath, {
          updatedAt: payload.updatedAt,
          guildId: payload.guildId,
          topReactedMessages: payload.topReactedMessages
        })
      ]);
      lastWriteAt = Date.now();
    } catch {
    } finally {
      inFlight = false;
      if (queued) {
        void write(guildId, false, options);
      }
    }
  };

  return {
    write
  };
}

module.exports = {
  createTopSnapshotWriteService
};
