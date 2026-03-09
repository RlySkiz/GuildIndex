const fs = require('fs/promises');
const path = require('path');
const { PermissionsBitField } = require('discord.js');
const { Helper } = require('../../../util/Helper');

async function calculateDirectorySizeBytes(targetPath) {
  if (!targetPath) {
    return 0;
  }

  let entries;
  try {
    entries = await fs.readdir(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of entries) {
    const childPath = path.join(targetPath, entry.name);
    try {
      if (entry.isDirectory()) {
        total += await calculateDirectorySizeBytes(childPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(childPath);
        total += Math.max(0, Number(stat.size || 0));
      }
    } catch {
    }
  }

  return total;
}

function getMissingScanPermissions(channel, botMember) {
  if (!channel || !botMember?.id || !channel.permissionsFor) {
    return ['unknown'];
  }

  const perms = channel.permissionsFor(botMember.id);
  if (!perms) {
    return ['unknown'];
  }

  const checks = [
    { name: 'ViewChannel', flag: PermissionsBitField.Flags.ViewChannel },
    { name: 'ReadMessageHistory', flag: PermissionsBitField.Flags.ReadMessageHistory }
  ];

  const missing = [];
  for (const check of checks) {
    if (!perms.has(check.flag)) {
      missing.push(check.name);
    }
  }

  return missing;
}

async function readTopEmojiSeedFromOutput(outputPath, limit = 100) {
  if (!outputPath) {
    return [];
  }

  const topEmojiPath = path.join(path.dirname(String(outputPath || '')), 'top', 'emoji.json');
  try {
    const topRaw = await fs.readFile(topEmojiPath, 'utf8');
    const topParsed = JSON.parse(topRaw);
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
  } catch {
  }

  try {
    const raw = await fs.readFile(outputPath, 'utf8');
    const parsed = JSON.parse(raw);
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
  } catch {
    return [];
  }
}

module.exports = {
  calculateDirectorySizeBytes,
  writeJsonAtomic: Helper.writeJsonAtomic,
  getMissingScanPermissions,
  readTopEmojiSeedFromOutput
};
