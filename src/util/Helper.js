const fs = require('fs/promises');
const path = require('path');
const { ChannelType, PermissionsBitField } = require('discord.js');

const DISCORD_EPOCH_MS = 1420070400000n;

class Helper {
  static sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms || 0))));
  }

  static toNumber(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  static clampNumber(value, min, max, fallback = 0) {
    const parsed = Helper.toNumber(value, fallback);
    return Math.max(Number(min), Math.min(Number(max), parsed));
  }

  static toBoolean(value, fallback = false) {
    if (value == null || value === '') {
      return Boolean(fallback);
    }

    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on', 'enabled', 'enable'].includes(normalized)) {
      return true;
    }
    if (['0', 'false', 'no', 'off', 'disabled', 'disable'].includes(normalized)) {
      return false;
    }
    return Boolean(fallback);
  }

  static toNonNegativeNumber(value, fallback = 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return Math.max(0, Number(fallback || 0));
    }
    return Math.max(0, parsed);
  }

  static async readJsonIfExists(filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return Helper.parseJsonIfPossible(raw, null);
    } catch {
      return null;
    }
  }

  static async readFileIfExists(filePath, encoding = 'utf8') {
    try {
      return await fs.readFile(filePath, encoding);
    } catch {
      return null;
    }
  }

  static async readJsonLinesIfExists(filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => Helper.parseJsonIfPossible(line, null))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  static parseJsonIfPossible(raw, fallback = null) {
    try {
      return JSON.parse(String(raw || ''));
    } catch {
      return fallback;
    }
  }

  static async ensureDirectory(dirPath) {
    const normalized = String(dirPath || '').trim();
    if (!normalized) {
      return;
    }
    await fs.mkdir(normalized, { recursive: true });
  }

  static async ensureParentDirectory(filePath) {
    const normalized = String(filePath || '').trim();
    if (!normalized) {
      return;
    }
    await Helper.ensureDirectory(path.dirname(normalized));
  }

  static async writeJsonAtomic(filePath, payload) {
    const normalized = String(filePath || '').trim();
    if (!normalized) {
      return;
    }

    await Helper.ensureParentDirectory(normalized);
    const tempPath = `${normalized}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const body = typeof payload === 'string'
      ? payload
      : JSON.stringify(payload, null, 2);
    await fs.writeFile(tempPath, body, 'utf8');
    try {
      await fs.rename(tempPath, normalized);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw error;
      }
      await Helper.ensureParentDirectory(normalized);
      await fs.rename(tempPath, normalized);
    }
  }

  static async getFileSize(targetPath) {
    if (!targetPath) {
      return 0;
    }

    let stat;
    try {
      stat = await fs.stat(targetPath);
    } catch {
      return 0;
    }

    if (stat.isFile()) {
      return Math.max(0, Number(stat.size || 0));
    }

    if (!stat.isDirectory()) {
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
        total += await Helper.getFileSize(childPath);
      } catch {
      }
    }

    return total;
  }

  static async calculateDirectorySizeBytes(targetPath) {
    return Helper.getFileSize(targetPath);
  }

  static snowflakeToBigInt(value) {
    try {
      return BigInt(value);
    } catch {
      return 0n;
    }
  }

  static snowflakeToTimestampMs(value) {
    const id = Helper.snowflakeToBigInt(value);
    if (id <= 0n) return Number.MAX_SAFE_INTEGER;
    return Number((id >> 22n) + DISCORD_EPOCH_MS);
  }

  static sortSnowflakesAscending(ids = []) {
    return [...ids].sort((a, b) => {
      const aId = Helper.snowflakeToBigInt(a?.id || a);
      const bId = Helper.snowflakeToBigInt(b?.id || b);
      if (aId < bId) return -1;
      if (aId > bId) return 1;
      return 0;
    });
  }

  static formatGroupedNumber(value) {
    return new Intl.NumberFormat('de-DE').format(Math.max(0, Number(value || 0)));
  }

  static formatLocalizedDecimal(value, fractionDigits = 2) {
    const numeric = Number(value || 0);
    if (!Number.isFinite(numeric)) {
      return new Intl.NumberFormat('de-DE', {
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits
      }).format(0);
    }

    return new Intl.NumberFormat('de-DE', {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits
    }).format(numeric);
  }

  static formatBytes(bytes) {
    const value = Math.max(0, Number(bytes || 0));
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${Helper.formatLocalizedDecimal(value / 1024, 2)} KB`;
    if (value < 1024 * 1024 * 1024) return `${Helper.formatLocalizedDecimal(value / (1024 * 1024), 2)} MB`;
    if (value < 1024 * 1024 * 1024 * 1024) return `${Helper.formatLocalizedDecimal(value / (1024 * 1024 * 1024), 2)} GB`;
    return `${Helper.formatLocalizedDecimal(value / (1024 * 1024 * 1024 * 1024), 2)} TB`;
  }

  static parseRetryAfterMs(error) {
    const sec =
      error?.data?.retry_after ??
      error?.rawError?.retry_after ??
      error?.requestData?.json?.retry_after;

    if (typeof sec === 'number' && Number.isFinite(sec)) {
      return Math.max(0, sec * 1000);
    }

    const headerValue =
      error?.headers?.['retry-after'] ??
      error?.response?.headers?.['retry-after'] ??
      error?.response?.headers?.get?.('retry-after');

    const parsed = Number(headerValue);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed * 1000);
    }

    return null;
  }

  static parseIsoTimestampMs(value) {
    if (!value) {
      return null;
    }

    const ms = Date.parse(String(value));
    return Number.isFinite(ms) ? ms : null;
  }

  static getMissingReadPermissions(channel, botMember) {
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

  static isValidSnowflake(value) {
    return /^\d{15,25}$/.test(String(value || '').trim());
  }

  static parseCustomEmojiToken(token) {
    const match = /^<(a?):([^:>]+):(\d{15,25})>$/.exec(String(token || '').trim());
    if (!match) {
      return null;
    }

    return {
      animated: match[1] === 'a',
      name: match[2],
      id: match[3]
    };
  }

  static buildCustomEmojiToken(parts = {}) {
    const id = String(parts.id || '').trim();
    if (!id) {
      return String(parts.fallback || '').trim() || null;
    }

    const name = String(parts.name || 'emoji').trim().replace(/[^a-zA-Z0-9_]/g, '') || 'emoji';
    return parts.animated
      ? `<a:${name}:${id}>`
      : `<:${name}:${id}>`;
  }

  static parseNamedEmojiDisplay(value) {
    const match = /^:([^:\s]+):$/.exec(String(value || '').trim());
    if (!match) {
      return null;
    }

    return match[1];
  }

  static normalizeEmojiLookupName(value) {
    return String(value || '').trim().toLowerCase();
  }

  static formatElapsedDuration(totalSeconds) {
    const safeSeconds = Math.max(1, Math.floor(Number(totalSeconds || 0)));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const seconds = safeSeconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    }

    if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    }

    return `${seconds}s`;
  }

  static formatDurationAllowZero(totalSeconds) {
    const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds || 0)));
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const seconds = safeSeconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    }

    if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    }

    return `${seconds}s`;
  }

  static formatDiscordFullTime(ms) {
    if (ms == null || !Number.isFinite(ms)) {
      return 'an unknown time';
    }
    return `<t:${Math.floor(ms / 1000)}:F>`;
  }

  static sortMessagesDescBySnowflake(messages = []) {
    return [...messages].sort((a, b) => {
      const aId = Helper.snowflakeToBigInt(a?.id);
      const bId = Helper.snowflakeToBigInt(b?.id);
      if (aId > bId) return -1;
      if (aId < bId) return 1;
      return 0;
    });
  }

  static isMessageContainerChannel(channel) {
    if (!channel) return false;
    if (channel.isThread?.()) return true;
    return channel.isTextBased?.() &&
      channel.type !== ChannelType.GuildForum &&
      channel.type !== ChannelType.GuildMedia;
  }

  static shouldCheckDepth(depth) {
    if (depth < 3000) return true;
    if (depth < 7000) return depth % 2 === 0;
    if (depth < 15000) return depth % 4 === 0;
    if (depth < 30000) return depth % 8 === 0;
    return depth % 16 === 0;
  }
}

module.exports = {
  Helper
};
