function getReactionToken(emoji) {
  const emojiId = emoji?.id || null;
  const emojiName = emoji?.name || null;
  if (emojiId) {
    const animated = Boolean(emoji?.animated);
    return animated
      ? `<a:${emojiName || 'emoji'}:${emojiId}>`
      : `<:${emojiName || 'emoji'}:${emojiId}>`;
  }
  return emojiName || 'unknown-emoji';
}

function buildReactionEmojiUrl(emoji, buildCustomEmojiUrl) {
  if (!emoji?.id) {
    return null;
  }
  return buildCustomEmojiUrl(emoji.id, Boolean(emoji?.animated));
}

function extractMessageReactions(message, deps = {}) {
  const buildCustomEmojiUrl = deps.buildCustomEmojiUrl;
  const reactions = [...(message.reactions?.cache?.values() || [])];
  const entries = reactions.map((reaction) => {
    const emoji = reaction.emoji || {};
    return {
      token: getReactionToken(emoji),
      id: emoji.id || null,
      name: emoji.name || null,
      animated: Boolean(emoji.animated),
      url: buildReactionEmojiUrl(emoji, buildCustomEmojiUrl),
      count: Number(reaction.count || 0)
    };
  });

  const totalReactions = entries.reduce((sum, entry) => sum + Number(entry.count || 0), 0);
  const uniqueReactionEmojiBytes = entries.reduce(
    (sum, entry) => sum + Buffer.byteLength(String(entry?.token || ''), 'utf8'),
    0
  );

  return {
    totalReactions,
    uniqueReactions: entries.length,
    uniqueReactionEmojiBytes,
    entries
  };
}

function extractUniqueCustomEmojiIds(analysis = {}, reactions = null) {
  const ids = new Set();
  for (const ref of (analysis?.emojiRefs || [])) {
    const id = String(ref?.id || '').trim();
    if (id) {
      ids.add(id);
    }
  }
  for (const entry of (reactions?.entries || [])) {
    const id = String(entry?.id || '').trim();
    if (id) {
      ids.add(id);
    }
  }
  return ids;
}

module.exports = {
  getReactionToken,
  buildReactionEmojiUrl,
  extractMessageReactions,
  extractUniqueCustomEmojiIds
};
