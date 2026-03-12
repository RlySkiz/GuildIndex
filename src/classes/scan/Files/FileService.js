const path = require('path');
const { Helper } = require('../../../util/Helper');

async function readTopEmojiSeedFromOutput(outputPath, limit = 100) {
  if (!outputPath) {
    return [];
  }

  const topEmojiPath = path.join(path.dirname(String(outputPath || '')), 'top', 'emoji.json');
  const topParsed = await Helper.readJsonIfExists(topEmojiPath);
  const topEntries = Array.isArray(topParsed?.topEmojis)
    ? topParsed.topEmojis
    : [];
  const normalizedTopEntries = topEntries
    .map((entry) => ({
      emoji: String(entry?.emoji || '').trim(),
      count: Number(entry?.count || 0)
    }))
    .filter((entry) => entry.emoji && Number.isFinite(entry.count) && entry.count > 0)
    .slice(0, Math.max(1, Number(limit || 100)));
  if (normalizedTopEntries.length > 0) {
    return normalizedTopEntries;
  }

  const parsed = await Helper.readJsonIfExists(outputPath);
  const top = parsed?.metadata?.artifactStats?.topEmojis;
  if (!Array.isArray(top)) {
    return [];
  }

  return top
    .map((entry) => ({
      emoji: String(entry?.emoji || '').trim(),
      count: Number(entry?.count || 0)
    }))
    .filter((entry) => entry.emoji && Number.isFinite(entry.count) && entry.count > 0)
    .slice(0, Math.max(1, Number(limit || 100)));
}

module.exports = {
  getFileSize: Helper.getFileSize,
  calculateDirectorySizeBytes: Helper.getFileSize,
  writeJsonAtomic: Helper.writeJsonAtomic,
  getMissingScanPermissions: Helper.getMissingReadPermissions,
  readTopEmojiSeedFromOutput
};
