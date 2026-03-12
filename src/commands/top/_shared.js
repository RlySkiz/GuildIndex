const path = require('path');
const { DISCORD_MESSAGE_MAX_CHARS } = require('../../config');
const { Helper } = require('../../util/Helper');

class TopHelper {
  static fitLinesToMessages(title, lines, maxChars = DISCORD_MESSAGE_MAX_CHARS) {
    const header = String(title || '').trim() || 'Top Results';
    const sourceLines = Array.isArray(lines) ? lines.map((line) => String(line || '')) : [];

    if (!sourceLines.length) {
      return [header.slice(0, maxChars)];
    }

    const chunks = [];
    let currentLines = [];

    const flush = () => {
      if (!currentLines.length) {
        return;
      }
      chunks.push([header, ...currentLines].join('\n'));
      currentLines = [];
    };

    for (let rawLine of sourceLines) {
      if (rawLine.length > maxChars - 2) {
        rawLine = `${rawLine.slice(0, Math.max(0, maxChars - 5))}...`;
      }

      const candidate = [header, ...currentLines, rawLine].join('\n');
      if (candidate.length <= maxChars) {
        currentLines.push(rawLine);
        continue;
      }

      flush();

      const nextCandidate = [header, rawLine].join('\n');
      if (nextCandidate.length <= maxChars) {
        currentLines.push(rawLine);
      } else {
        chunks.push(header.slice(0, maxChars));
      }
    }

    flush();

    if (!chunks.length) {
      return [header.slice(0, maxChars)];
    }

    if (chunks.length === 1) {
      return chunks;
    }

    return chunks.map((chunk, index) => {
      const marker = `\n(Part ${index + 1}/${chunks.length})`;
      if (chunk.length + marker.length <= maxChars) {
        return `${chunk}${marker}`;
      }
      return chunk;
    });
  }

  static async replyWithChunkedLines(message, title, lines, maxChars = DISCORD_MESSAGE_MAX_CHARS) {
    const messages = TopHelper.fitLinesToMessages(title, lines, maxChars);
    for (const body of messages) {
      await message.reply(body);
    }
  }

  static async readScanReport(outputPath) {
    return Helper.readJsonIfExists(outputPath);
  }

  static async readTopSnapshotReport(outputPath, mode, defaultGuildId = null) {
    const topDir = path.join(path.dirname(outputPath), 'top');
    const fileNameByMode = {
      emotes: 'emoji.json',
      channels: 'channel.json',
      reacted: 'react.json'
    };

    const fileName = fileNameByMode[mode];
    if (!fileName) {
      return null;
    }

    const filePath = path.join(topDir, fileName);
    try {
      const parsed = await Helper.readJsonIfExists(filePath);
      if (!parsed || typeof parsed !== 'object') {
        return null;
      }
      const artifactStats = {
        emojis: Array.isArray(parsed?.emojis) ? parsed.emojis : [],
        topEmojis: Array.isArray(parsed?.topEmojis) ? parsed.topEmojis : [],
        topEmojisResolved: Array.isArray(parsed?.topEmojisResolved) ? parsed.topEmojisResolved : [],
        topLocations: Array.isArray(parsed?.topLocations) ? parsed.topLocations : [],
        topReactedMessages: Array.isArray(parsed?.topReactedMessages) ? parsed.topReactedMessages : []
      };

      return {
        guild: {
          id: String(parsed?.guildId || defaultGuildId || '').trim() || null
        },
        metadata: {
          artifactStats
        }
      };
    } catch {
      return null;
    }
  }

  static normalizeCount(parts) {
    const requested = Number(parts[3]);
    if (!Number.isFinite(requested)) {
      return null;
    }
    const whole = Math.floor(requested);
    if (whole < 1) {
      return null;
    }
    return Math.min(100, whole);
  }

  static topSlashToParts(kind) {
    return (interaction) => {
      const count = interaction.options.getNumber('count', true);
      return ['scan', 'top', kind, String(count)];
    };
  }

  static normalizeTopAmountTarget(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (['emoji', 'emojis', 'emote', 'emotes'].includes(value)) return 'emoji';
    if (['channel', 'channels'].includes(value)) return 'channel';
    if (['react', 'reacts', 'reaction', 'reactions', 'reacted'].includes(value)) return 'reacts';
    if (['member', 'members', 'poster', 'posters'].includes(value)) return 'member';
    return null;
  }

  static readTopChannels(report) {
    const entries = report?.metadata?.artifactStats?.topLocations;
    if (!Array.isArray(entries)) {
      return [];
    }

    return entries.map((entry) => {
      const locationId = String(entry?.locationId || '').trim();
      const locationRef = locationId ? `<#${locationId}>` : String(entry?.name || 'unknown');
      return {
        label: locationRef,
        messageCount: Number(entry?.messageCount || 0),
        emojiCount: Number(entry?.emojiCount || 0)
      };
    });
  }

  static readTopReacted(report) {
    const entries = report?.metadata?.artifactStats?.topReactedMessages;
    if (!Array.isArray(entries)) {
      return [];
    }

    const guildId = String(report?.guild?.id || '').trim();

    return entries.map((entry) => {
      const messageId = String(entry?.messageId || '').trim();
      const channelId = String(entry?.channelId || '').trim();
      const fallbackUrl = guildId && messageId && channelId
        ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}`
        : null;
      const messageUrl = String(entry?.messageUrl || fallbackUrl || '').trim() || null;

      return {
        label: messageUrl ? `${messageUrl}` : (messageId || 'unknown-message'),
        messageId,
        channelId,
        parentId: String(entry?.parentId || '').trim() || null,
        reactionCount: Number(entry?.reactionCount || 0)
      };
    });
  }
}

module.exports = {
  TopHelper
};
