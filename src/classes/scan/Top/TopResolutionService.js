const { PermissionsBitField } = require('discord.js');
const StatsAggregationService = require('../Stats/StatsAggregationService');
const EmojiTokenService = require('../Emoji/EmojiTokenService');

const parseCustomEmojiToken = EmojiTokenService.parseCustomEmojiToken;
const normalizeEmojiTokenMarkup = EmojiTokenService.normalizeEmojiTokenMarkup;
const makeApplicationEmojiName = EmojiTokenService.makeApplicationEmojiName;
const buildCustomEmojiTokenFromParts = EmojiTokenService.buildCustomEmojiTokenFromParts;

function formatLocationDisplayName(location = {}) {
  const name = location.name || `unknown-${location.locationId}`;
  if (location.isThread) {
    const parent = location.parentName ? `#${location.parentName}/` : '';
    return `${parent}${name}`;
  }
  return `#${name}`;
}

function getTopEmojis(stats, limit = 20) {
  return StatsAggregationService.getTopEmojis(stats, limit, parseCustomEmojiToken);
}

function canUseExternalEmojisInChannel(channel, botUser) {
  if (!channel?.permissionsFor || !botUser?.id) {
    return false;
  }

  const perms = channel.permissionsFor(botUser.id);
  return Boolean(perms?.has(PermissionsBitField.Flags.UseExternalEmojis));
}

function resolveTopEmojiEntries(stats, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit || 20)));
  const top = getTopEmojis(stats, limit);
  const canUseExternalEmojis = Boolean(options.canUseExternalEmojis);

  return top.map((entry) => {
    const token = entry.emoji;
    const parsed = parseCustomEmojiToken(token);

    if (!parsed) {
      return {
        ...entry,
        display: token,
        status: 'unicode',
        postable: true
      };
    }

    const appId = String(entry?.applicationEmojiId || '').trim();
    const appName = String(entry?.applicationEmojiName || '').trim();
    if (appId && appName) {
      const renderedToken = parsed.animated
        ? `<a:${appName}:${appId}>`
        : `<:${appName}:${appId}>`;

      return {
        ...entry,
        display: renderedToken,
        status: 'application-synced-cached',
        postable: true
      };
    }

    return {
      ...entry,
      display: token,
      status: 'custom-unresolved',
      postable: Boolean(canUseExternalEmojis)
    };
  });
}

function resolvePreferredTopEmojiDisplay(entry = {}) {
  const displayToken = String(entry?.display || '').trim();
  const emojiToken = String(entry?.emoji || '').trim();
  const parsed = parseCustomEmojiToken(emojiToken) || parseCustomEmojiToken(displayToken);
  const applicationEmojiId = String(entry?.applicationEmojiId || '').trim();
  const explicitAnimatedFlag = entry?.applicationEmojiAnimated;

  if (applicationEmojiId) {
    const animated = typeof explicitAnimatedFlag === 'boolean'
      ? explicitAnimatedFlag
      : (parsed
        ? Boolean(parsed.animated)
        : displayToken.startsWith('<a:') || emojiToken.startsWith('<a:'));
    const applicationEmojiName = String(
      entry?.applicationEmojiName ||
      (parsed ? makeApplicationEmojiName(parsed) : entry?.name || 'emoji')
    ).trim();

    return buildCustomEmojiTokenFromParts({
      id: applicationEmojiId,
      name: applicationEmojiName,
      animated,
      fallback: displayToken || emojiToken
    });
  }

  if (parseCustomEmojiToken(displayToken)) {
    return normalizeEmojiTokenMarkup(displayToken) || displayToken;
  }

  if (parseCustomEmojiToken(emojiToken)) {
    return normalizeEmojiTokenMarkup(emojiToken) || emojiToken;
  }

  return normalizeEmojiTokenMarkup(displayToken || emojiToken || entry?.name || 'unknown') || 'unknown';
}

module.exports = {
  formatLocationDisplayName,
  getTopEmojis,
  canUseExternalEmojisInChannel,
  resolveTopEmojiEntries,
  resolvePreferredTopEmojiDisplay
};
