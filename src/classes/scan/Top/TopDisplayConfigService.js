function createTopDisplayConfigService(context = {}) {
  const {
    config,
    runningStats,
    getTopPostedLocations,
    getTopReactedMessages
  } = context;

  const defaultTopAmounts = {
    emoji: 10,
    channel: 5,
    reacts: 3,
    member: 5
  };

  const normalizeTopAmountValue = (value, fallback) => {
    const parsed = Math.floor(Number(value));
    if (!Number.isFinite(parsed)) {
      return fallback;
    }
    return Math.max(1, Math.min(100, parsed));
  };

  const readTopAmounts = () => {
    const raw = typeof config.getTopAmounts === 'function'
      ? config.getTopAmounts()
      : config.topAmounts;
    return {
      emoji: normalizeTopAmountValue(raw?.emoji, defaultTopAmounts.emoji),
      channel: normalizeTopAmountValue(raw?.channel, defaultTopAmounts.channel),
      reacts: normalizeTopAmountValue(raw?.reacts, defaultTopAmounts.reacts),
      member: normalizeTopAmountValue(raw?.member, defaultTopAmounts.member)
    };
  };

  const readCompactMode = () => Boolean(
    typeof config.getCompactMode === 'function'
      ? config.getCompactMode()
      : config.compactMode
  );

  const readTopCustomEmojiOnly = () => Boolean(
    typeof config.getTopCustomEmojiOnly === 'function'
      ? config.getTopCustomEmojiOnly()
      : config.topCustomEmojiOnly
  );

  const getStatusTopEmojiLimit = (minimum = 20) => {
    const dynamic = Number(readTopAmounts().emoji || 0);
    return Math.max(minimum, dynamic);
  };

  const getStatusTopLocationEntries = () =>
    getTopPostedLocations(runningStats, Math.max(10, Number(readTopAmounts().channel || 0)));

  const getStatusTopReactedEntries = () =>
    getTopReactedMessages(runningStats, Math.max(10, Number(readTopAmounts().reacts || 0)));

  return {
    readTopAmounts,
    readCompactMode,
    readTopCustomEmojiOnly,
    getStatusTopEmojiLimit,
    getStatusTopLocationEntries,
    getStatusTopReactedEntries
  };
}

module.exports = {
  createTopDisplayConfigService
};
