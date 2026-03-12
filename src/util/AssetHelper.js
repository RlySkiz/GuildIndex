const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('./Helper');

class AssetHelper {
  static sanitizeFileSegment(value, fallback = 'asset') {
    const normalized = String(value || '')
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return normalized || String(fallback || 'asset');
  }

  static resolveDiscordEmojiAssetExtensions(emoji = {}) {
    return Boolean(emoji?.animated)
      ? ['gif', 'webp', 'png']
      : ['webp', 'png'];
  }

  static resolveDiscordEmojiAssetExtension(emoji = {}) {
    return AssetHelper.resolveDiscordEmojiAssetExtensions(emoji)[0] || 'webp';
  }

  static resolveDiscordEmojiAssetUrl(emoji = {}, extension = null) {
    const id = String(emoji?.id || '').trim();
    if (!id) {
      return null;
    }

    const resolvedExtension = String(extension || AssetHelper.resolveDiscordEmojiAssetExtension(emoji)).trim();
    return `https://cdn.discordapp.com/emojis/${id}.${resolvedExtension}?size=4096`;
  }

  static buildDiscordEmojiAssetFileName(emoji = {}, extension = null) {
    const id = String(emoji?.id || '').trim();
    if (!id) {
      return null;
    }

    const name = AssetHelper.sanitizeFileSegment(emoji?.name || 'emoji', 'emoji');
    const resolvedExtension = String(extension || AssetHelper.resolveDiscordEmojiAssetExtension(emoji)).trim();
    return `${name}_${id}.${resolvedExtension}`;
  }

  static async resolveExistingDiscordEmojiAssetFile(emoji = {}, outputDir) {
    const normalizedOutputDir = String(outputDir || '').trim();
    if (!normalizedOutputDir) {
      return null;
    }

    for (const extension of AssetHelper.resolveDiscordEmojiAssetExtensions(emoji)) {
      const fileName = AssetHelper.buildDiscordEmojiAssetFileName(emoji, extension);
      const filePath = path.join(normalizedOutputDir, fileName);
      try {
        await fs.access(filePath);
        return {
          extension,
          fileName,
          filePath,
          relativePath: path.join('emoji', fileName)
        };
      } catch {
      }
    }

    return null;
  }

  static resolvePreferredDiscordEmojiAssetFile(emoji = {}, outputDir) {
    const normalizedOutputDir = String(outputDir || '').trim();
    const extension = AssetHelper.resolveDiscordEmojiAssetExtension(emoji);
    const fileName = AssetHelper.buildDiscordEmojiAssetFileName(emoji, extension);
    return {
      extension,
      fileName,
      filePath: path.join(normalizedOutputDir, fileName),
      relativePath: path.join('emoji', fileName)
    };
  }

  static async downloadToFile(url, filePath, options = {}) {
    const normalizedUrl = String(url || '').trim();
    const normalizedFilePath = String(filePath || '').trim();
    if (!normalizedUrl || !normalizedFilePath) {
      return { filePath: normalizedFilePath || null, skipped: true };
    }

    const force = Boolean(options.force);
    const signal = options.signal || null;
    if (!force) {
      try {
        await fs.access(normalizedFilePath);
        return { filePath: normalizedFilePath, skipped: true };
      } catch {
      }
    }

    if (signal?.aborted) {
      throw new Error('__COMMAND_CANCELLED__');
    }

    await Helper.ensureParentDirectory(normalizedFilePath);
    const response = await fetch(normalizedUrl, signal ? { signal } : undefined);
    if (!response.ok) {
      throw new Error(`Asset download failed (${response.status} ${response.statusText})`);
    }

    if (signal?.aborted) {
      throw new Error('__COMMAND_CANCELLED__');
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.writeFile(normalizedFilePath, buffer);
    return { filePath: normalizedFilePath, skipped: false };
  }

  static async downloadDiscordEmojiAsset(emoji = {}, outputDir, options = {}) {
    const existing = await AssetHelper.resolveExistingDiscordEmojiAssetFile(emoji, outputDir);
    if (existing) {
      return {
        filePath: existing.filePath,
        skipped: true,
        url: AssetHelper.resolveDiscordEmojiAssetUrl(emoji, existing.extension),
        fileName: existing.fileName,
        relativePath: existing.relativePath
      };
    }

    const preferred = AssetHelper.resolvePreferredDiscordEmojiAssetFile(emoji, outputDir);
    if (!preferred.fileName) {
      return null;
    }

    let lastError = null;
    for (const extension of AssetHelper.resolveDiscordEmojiAssetExtensions(emoji)) {
      const fileName = AssetHelper.buildDiscordEmojiAssetFileName(emoji, extension);
      const filePath = path.join(String(outputDir || '').trim(), fileName);
      const url = AssetHelper.resolveDiscordEmojiAssetUrl(emoji, extension);
      try {
        const result = await AssetHelper.downloadToFile(url, filePath, options);
        return {
          ...result,
          url,
          fileName,
          relativePath: path.join('emoji', fileName)
        };
      } catch (error) {
        if (error?.message === '__COMMAND_CANCELLED__' || error?.name === 'AbortError') {
          throw error;
        }
        lastError = error;
      }
    }

    throw lastError || new Error(`Asset download failed for emoji ${String(emoji?.id || '').trim()}`);
  }
}

module.exports = {
  AssetHelper
};
