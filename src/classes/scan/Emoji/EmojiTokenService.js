const { Helper } = require('../../../util/Helper');

function normalizeEmojiTokenMarkup(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }

  return raw
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/^\\(?=<)/, '');
}

function parseCustomEmojiToken(token) {
  return Helper.parseCustomEmojiToken(normalizeEmojiTokenMarkup(token));
}

function normalizeEmojiLookupName(value) {
  return Helper.normalizeEmojiLookupName(value);
}

function normalizeApplicationEmojiName(sourceName) {
  const cleaned = String(sourceName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);

  if (!cleaned) {
    return 'emoji';
  }

  if (cleaned.length < 2) {
    return `${cleaned}_`;
  }

  return cleaned;
}

function buildCustomEmojiTokenFromParts(parts = {}) {
  const id = String(parts.id || '').trim();
  if (!id) {
    return String(parts.fallback || '').trim();
  }

  const normalizedName = normalizeApplicationEmojiName(parts.name || 'emoji');
  const animated = Boolean(parts.animated);
  return animated
    ? `<a:${normalizedName}:${id}>`
    : `<:${normalizedName}:${id}>`;
}

function makeApplicationEmojiName(parsedCustomEmoji) {
  const base = normalizeApplicationEmojiName(parsedCustomEmoji?.name || 'emoji');
  const sourceId = String(parsedCustomEmoji?.id || '').replace(/\D/g, '');
  if (!sourceId) {
    return base;
  }

  const suffix = sourceId.slice(-6);
  const maxBaseLength = Math.max(2, 32 - suffix.length - 1);
  const trimmedBase = (base.slice(0, maxBaseLength).replace(/_+$/g, '') || 'emoji').slice(0, maxBaseLength);
  return normalizeApplicationEmojiName(`${trimmedBase}_${suffix}`);
}

module.exports = {
  normalizeEmojiTokenMarkup,
  parseCustomEmojiToken,
  normalizeEmojiLookupName,
  normalizeApplicationEmojiName,
  buildCustomEmojiTokenFromParts,
  makeApplicationEmojiName
};
