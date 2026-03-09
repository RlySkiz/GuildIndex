function byteLength(input) {
  return Buffer.byteLength(input || '', 'utf8');
}

function estimateApiPayloadBytes(message) {
  try {
    const payload = message?.toJSON ? message.toJSON() : message;
    return byteLength(JSON.stringify(payload || {}));
  } catch {
    return 0;
  }
}

function buildCustomEmojiUrl(id, animated = false) {
  if (!id) return null;
  const extension = animated ? 'gif' : 'png';
  return `https://cdn.discordapp.com/emojis/${id}.${extension}?size=128&quality=lossless`;
}

function parseCustomEmojiToken(token) {
  const match = /^<(a?):([^:>]+):(\d+)>$/.exec(String(token || '').trim());
  if (!match) {
    return null;
  }

  return {
    animated: match[1] === 'a',
    name: match[2],
    id: match[3]
  };
}

function extractEmojiTokens(content) {
  const text = content || '';
  const tokens = [];

  const customEmojiRegex = /<a?:[a-zA-Z0-9_]+:\d+>/g;
  const customMatches = text.match(customEmojiRegex) || [];
  tokens.push(...customMatches);

  const unicodeEmojiRegex = /\p{Extended_Pictographic}(?:\uFE0F)?/gu;
  const unicodeMatches = text.match(unicodeEmojiRegex) || [];
  tokens.push(...unicodeMatches);

  return tokens;
}

function extractEmojiRefs(content) {
  const tokens = extractEmojiTokens(content);
  return tokens.map((token) => {
    const parsed = parseCustomEmojiToken(token);
    if (!parsed) {
      return {
        token,
        type: 'unicode-or-unknown',
        id: null,
        name: null,
        url: null
      };
    }

    return {
      token,
      type: 'custom',
      id: parsed.id,
      name: parsed.name,
      url: buildCustomEmojiUrl(parsed.id, parsed.animated)
    };
  });
}

function isGifAttachment(attachment) {
  const name = (attachment?.name || '').toLowerCase();
  const url = (attachment?.url || '').toLowerCase();
  const contentType = (attachment?.contentType || '').toLowerCase();
  return contentType.includes('gif') || name.endsWith('.gif') || url.includes('.gif');
}

function classifyAttachmentType(attachment) {
  const contentType = String(attachment?.contentType || '').toLowerCase();
  const name = String(attachment?.name || '').toLowerCase();

  if (contentType.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg|heic|heif|avif)$/i.test(name)) {
    return 'images';
  }
  if (contentType.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|wmv|m4v)$/i.test(name)) {
    return 'videos';
  }
  if (contentType.startsWith('audio/') || /\.(mp3|wav|ogg|flac|m4a|aac)$/i.test(name)) {
    return 'other';
  }
  return 'other';
}

function analyzeMessageArtifacts(message) {
  const attachments = [...(message.attachments?.values() || [])];
  const embeds = [...(message.embeds || [])];
  const stickers = [...(message.stickers?.values() || [])];
  const emojiRefs = extractEmojiRefs(message.content || '');
  const emojiTokens = emojiRefs.map((item) => item.token);
  const mediaDeclaredRefs = [];
  const mediaUnknownRefs = [];

  let attachmentBytes = 0;
  let gifCount = 0;
  let gifBytes = 0;
  const attachmentTypeCounts = {
    images: 0,
    videos: 0,
    other: 0
  };
  const attachmentTypeBytes = {
    images: 0,
    videos: 0,
    other: 0
  };

  for (const attachment of attachments) {
    const size = Number(attachment.size || 0);
    attachmentBytes += size;
    if (isGifAttachment(attachment)) {
      gifCount += 1;
      gifBytes += size;
    } else {
      const attachmentType = classifyAttachmentType(attachment);
      attachmentTypeCounts[attachmentType] += 1;
      attachmentTypeBytes[attachmentType] += size;
    }

    const dedupKey = String(
      attachment.id ||
      attachment.url ||
      attachment.proxyURL ||
      `${attachment.name || 'attachment'}:${size}`
    ).trim();
    if (dedupKey) {
      mediaDeclaredRefs.push({
        key: `attachment:${dedupKey}`,
        bytes: Math.max(0, size),
        type: 'attachment'
      });
    }
  }

  const emojiBytes = emojiTokens.reduce((sum, token) => sum + byteLength(token), 0);
  const embedBytes = embeds.reduce((sum, embed) => sum + sizeOfEmbed(embed), 0);
  const stickerBytes = stickers.reduce((sum, sticker) => sum + sizeOfSticker(sticker), 0);
  for (const sticker of stickers) {
    const stickerKey = String(sticker.id || '').trim();
    if (stickerKey) {
      mediaUnknownRefs.push({
        key: `sticker:${stickerKey}`,
        type: 'sticker'
      });
    }
  }
  for (const emojiRef of emojiRefs) {
    if (!emojiRef?.id) {
      continue;
    }
    mediaUnknownRefs.push({
      key: `emoji:${emojiRef.id}`,
      type: 'emoji'
    });
  }
  for (const embed of embeds) {
    const data = embed.toJSON ? embed.toJSON() : embed;
    const candidates = [
      data?.url,
      data?.image?.url,
      data?.thumbnail?.url,
      data?.video?.url
    ].filter(Boolean);
    for (const candidate of candidates) {
      const key = String(candidate || '').trim();
      if (!key) {
        continue;
      }
      mediaUnknownRefs.push({
        key: `embed-url:${key}`,
        type: 'embed-media'
      });
    }
  }

  return {
    apiPayloadBytes: estimateApiPayloadBytes(message),
    attachmentCount: attachments.length,
    attachmentBytes,
    attachmentTypeCounts,
    attachmentTypeBytes,
    emojiCount: emojiTokens.length,
    emojiBytes,
    gifCount,
    gifBytes,
    embedCount: embeds.length,
    embedBytes,
    stickerCount: stickers.length,
    stickerBytes,
    mediaDeclaredRefs,
    mediaUnknownRefs,
    emojiTokens,
    emojiRefs
  };
}

function sizeOfEmbed(embed) {
  return byteLength(JSON.stringify(embed.toJSON ? embed.toJSON() : embed));
}

function sizeOfSticker(sticker) {
  const payload = {
    id: sticker.id,
    name: sticker.name,
    description: sticker.description,
    format: sticker.format,
    tags: sticker.tags
  };
  return byteLength(JSON.stringify(payload));
}

function estimateMessageSize(message, options = {}) {
  const includeContent = options.includeContent !== false;

  let bytes = 0;

  if (includeContent) {
    bytes += byteLength(message.content || '');
  }

  if (message.attachments?.size) {
    for (const attachment of message.attachments.values()) {
      bytes += Number(attachment.size || 0);
      bytes += byteLength(attachment.name || '');
      bytes += byteLength(attachment.contentType || '');
      bytes += byteLength(attachment.description || '');
      bytes += byteLength(attachment.url || '');
      bytes += byteLength(attachment.proxyURL || '');
    }
  }

  if (message.embeds?.length) {
    for (const embed of message.embeds) {
      bytes += sizeOfEmbed(embed);
    }
  }

  if (message.stickers?.size) {
    for (const sticker of message.stickers.values()) {
      bytes += sizeOfSticker(sticker);
    }
  }

  if (message.components?.length) {
    bytes += byteLength(JSON.stringify(message.components.map((component) => component.toJSON())));
  }

  if (message.poll) {
    bytes += byteLength(JSON.stringify(message.poll));
  }

  return bytes;
}

module.exports = {
  estimateMessageSize,
  estimateApiPayloadBytes,
  byteLength,
  analyzeMessageArtifacts,
  extractEmojiTokens,
  extractEmojiRefs,
  buildCustomEmojiUrl,
  parseCustomEmojiToken
};
