const { estimateMessageSize, analyzeMessageArtifacts } = require('../Stats/ByteEstimator');

function buildMessageUrl(guildId, channelId, messageId) {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

function captureAttachmentSummary(attachment) {
  return {
    id: attachment.id || null,
    name: attachment.name || null,
    size: Number(attachment.size || 0),
    contentType: attachment.contentType || null,
    url: attachment.url || null,
    proxyURL: attachment.proxyURL || null
  };
}

function captureEmbedSummary(embed) {
  const data = embed.toJSON ? embed.toJSON() : embed;
  return {
    title: data.title || null,
    type: data.type || null,
    url: data.url || null,
    lengthBytes: Buffer.byteLength(JSON.stringify(data || {}), 'utf8')
  };
}

function captureStickerSummary(sticker) {
  return {
    id: sticker.id || null,
    name: sticker.name || null,
    format: sticker.format ?? null,
    tags: sticker.tags || null
  };
}

function captureRawPayload(message) {
  try {
    return message?.toJSON ? message.toJSON() : null;
  } catch {
    return null;
  }
}

function createMessageRecord(message, options = {}) {
  const includeContent = options.includeContent !== false;
  const includeMessageText = Boolean(options.includeMessageText);
  const includeRawPayload = Boolean(options.includeRawPayload);

  const attachments = [...(message.attachments?.values() || [])].map(captureAttachmentSummary);
  const embeds = [...(message.embeds || [])].map(captureEmbedSummary);
  const stickers = [...(message.stickers?.values() || [])].map(captureStickerSummary);
  const artifactAnalysis = analyzeMessageArtifacts(message);
  const reactions = typeof options.extractMessageReactions === 'function'
    ? options.extractMessageReactions(message)
    : {
      totalReactions: 0,
      uniqueReactions: 0,
      uniqueReactionEmojiBytes: 0,
      entries: []
    };

  const channel = message.channel;
  const isThread = Boolean(channel?.isThread?.());
  const record = {
    id: message.id,
    channelId: message.channelId,
    channelName: channel?.name || null,
    channelType: channel?.type ?? null,
    isThread,
    parentId: channel?.parentId || null,
    parentName: channel?.parent?.name || null,
    createdTimestamp: Number(message.createdTimestamp || Date.now()),
    authorId: message.author?.id || null,
    authorTag: message.author?.tag || null,
    messageUrl: buildMessageUrl(message.guildId, message.channelId, message.id),
    attachmentCount: attachments.length,
    embedCount: embeds.length,
    stickerCount: stickers.length,
    attachments,
    embeds,
    stickers,
    estimatedBytes: estimateMessageSize(message, { includeContent }),
    artifactAnalysis,
    reactions,
    reactionCount: reactions.totalReactions
  };

  if (includeMessageText) {
    record.content = String(message.content || '');
  }

  if (includeRawPayload) {
    const rawPayload = captureRawPayload(message);
    if (rawPayload) {
      record.rawPayload = rawPayload;
    }
  }

  return record;
}

module.exports = {
  createMessageRecord
};
