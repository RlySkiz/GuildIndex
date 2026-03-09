function buildEmojiAssetCandidateUrls(emojiId, animatedHint = null) {
  const id = String(emojiId || '').trim();
  if (!id) {
    return [];
  }
  const base = `https://cdn.discordapp.com/emojis/${id}`;
  const urls = [];
  const push = (ext) => {
    const candidate = `${base}.${ext}`;
    if (!urls.includes(candidate)) {
      urls.push(candidate);
    }
  };

  if (animatedHint === true) {
    push('gif');
    push('png');
    push('webp');
  } else if (animatedHint === false) {
    push('png');
    push('webp');
    push('gif');
  } else {
    push('gif');
    push('png');
    push('webp');
  }

  return urls;
}

async function fetchContentLengthWithFallback(url, timeoutMs = 8_000) {
  const readContentLength = (response) => {
    const raw = response?.headers?.get?.('content-length');
    const parsed = Number(raw || 0);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };

  const headController = new AbortController();
  const headTimer = setTimeout(() => headController.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: headController.signal
    });
    if (!response.ok) {
      return null;
    }
    const contentLength = readContentLength(response);
    if (contentLength != null) {
      return contentLength;
    }
  } catch {
  } finally {
    clearTimeout(headTimer);
  }

  const getController = new AbortController();
  const getTimer = setTimeout(() => getController.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: getController.signal
    });
    if (!response.ok) {
      return null;
    }
    const contentLength = readContentLength(response);
    if (contentLength != null) {
      return contentLength;
    }
    const data = await response.arrayBuffer();
    return Math.max(0, Number(data?.byteLength || 0));
  } catch {
    return null;
  } finally {
    clearTimeout(getTimer);
  }
}

async function resolveEmojiAssetSizeBytes(emojiId, animatedHint = null, options = {}) {
  const fetchContentLengthWithFallbackFn = options.fetchContentLengthWithFallback || fetchContentLengthWithFallback;
  const urls = buildEmojiAssetCandidateUrls(emojiId, animatedHint);
  for (const url of urls) {
    const sizeBytes = await fetchContentLengthWithFallbackFn(url);
    if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
      return sizeBytes;
    }
  }
  return null;
}

module.exports = {
  buildEmojiAssetCandidateUrls,
  fetchContentLengthWithFallback,
  resolveEmojiAssetSizeBytes
};
