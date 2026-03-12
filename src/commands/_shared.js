const { DebugLogger } = require('../util/DebugLogger');
const { Helper } = require('../util/Helper');
const { listMessageShardFiles } = require('../classes/storage/Services/Message/ReadService');

class CommandHelper {
  static logger = new DebugLogger({ scope: 'bot/command' });

  static scopedLogger(scope) {
    return CommandHelper.logger.child(scope);
  }

  static scheduleDelete(messageRef, delayMs) {
    if (!messageRef || typeof messageRef.delete !== 'function') {
      return;
    }

    const waitMs = Math.max(250, Number(delayMs || 0));
    setTimeout(() => {
      void messageRef.delete().catch(() => {
      });
    }, waitMs);
  }

  static async replyTemporary(message, content, delayMs = 8_000) {
    const sent = await message.reply(content);
    CommandHelper.scheduleDelete(sent, delayMs);
    return sent;
  }

  static async replyAndDelete(message, content, delayMs = 8_000) {
    return CommandHelper.replyTemporary(message, content, delayMs);
  }

  static async confirmWithReactions(message, ctx, promptLines = [], options = {}) {
    const cancelMessage = String(options.cancelMessage || 'Action cancelled.').trim() || 'Action cancelled.';

    for (const line of promptLines) {
      const prompt = await message.reply(String(line || '').trim());
      CommandHelper.scheduleDelete(prompt, 10_000);
      await ctx.addResetReactions(prompt);
      const reaction = await ctx.waitForResetReaction(prompt, message.author.id);
      if (!reaction || reaction.emoji?.name === '❌') {
        await CommandHelper.replyTemporary(message, cancelMessage);
        return false;
      }
    }

    return true;
  }

  static parseBooleanToken(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (['true', 'on', '1', 'yes', 'enable', 'enabled'].includes(normalized)) {
      return true;
    }
    if (['false', 'off', '0', 'no', 'disable', 'disabled'].includes(normalized)) {
      return false;
    }
    return null;
  }

  static async fetchGuildEmojiRoster(message, ctx) {
    const directGuild = message?.guild;
    if (directGuild?.emojis?.fetch) {
      const collection = await directGuild.emojis.fetch();
      return [...collection.values()];
    }

    const guildId = String(ctx?.config?.guildId || '').trim();
    if (!guildId || !ctx?.client?.guilds?.fetch) {
      return [];
    }

    const guild = await ctx.client.guilds.fetch(guildId);
    const collection = await guild.emojis.fetch();
    return [...collection.values()];
  }

  static buildContentEmojiRefsFallback(content = '') {
    const refs = [];
    const matches = String(content || '').match(/<a?:[^:>]+:\d+>/g) || [];
    for (const token of matches) {
      const parsed = Helper.parseCustomEmojiToken(token);
      if (!parsed?.id) {
        continue;
      }
      refs.push({
        token,
        id: String(parsed.id),
        name: String(parsed.name || '').trim() || null,
        animated: Boolean(parsed.animated)
      });
    }
    return refs;
  }

  static extractStoredMessageTimestampMs(record = {}) {
    const createdTimestamp = Number(record?.createdTimestamp || 0);
    if (Number.isFinite(createdTimestamp) && createdTimestamp > 0) {
      return createdTimestamp;
    }

    const messageId = String(record?.id || '').trim();
    if (!messageId) {
      return 0;
    }

    return Math.max(0, Number(Helper.snowflakeToTimestampMs(messageId) || 0));
  }

  static buildGuildEmojiUsageMap(guildEmojis = []) {
    const usageById = new Map();
    for (const emoji of Array.isArray(guildEmojis) ? guildEmojis : []) {
      const id = String(emoji?.id || '').trim();
      const name = String(emoji?.name || '').trim();
      if (!id || !name) {
        continue;
      }

      usageById.set(id, {
        id,
        name,
        animated: Boolean(emoji?.animated),
        count: 0
      });
    }

    return usageById;
  }

  static incrementEmojiUsageFromRecord(record, usageById, options = {}) {
    if (!record || typeof record !== 'object' || record.recordType) {
      return false;
    }

    const messageId = String(record.id || '').trim();
    if (!messageId) {
      return false;
    }

    const cutoffMs = options.cutoffMs == null ? null : Number(options.cutoffMs);
    const timestampMs = Number(options.timestampMs || 0) > 0
      ? Number(options.timestampMs)
      : CommandHelper.extractStoredMessageTimestampMs(record);
    if (cutoffMs != null && timestampMs > 0 && timestampMs < cutoffMs) {
      return false;
    }

    const emojiRefs = Array.isArray(record?.artifactAnalysis?.emojiRefs)
      ? record.artifactAnalysis.emojiRefs
      : CommandHelper.buildContentEmojiRefsFallback(record?.content || '');

    let matched = false;
    for (const ref of emojiRefs) {
      const emojiId = String(ref?.id || '').trim();
      if (!emojiId || !usageById.has(emojiId)) {
        continue;
      }

      matched = true;
      const current = usageById.get(emojiId);
      current.count += 1;
      if (typeof options.onMatch === 'function') {
        options.onMatch({
          emojiId,
          timestampMs,
          record,
          emojiRef: ref,
          entry: current
        });
      }
    }

    return matched;
  }

  static incrementDailyEmojiUsage(dailyUsageByDate, emojiId, timestampMs) {
    if (!(dailyUsageByDate instanceof Map) || !emojiId || !(timestampMs > 0)) {
      return;
    }

    const dateKey = new Date(timestampMs).toISOString().slice(0, 10);
    const dayMap = dailyUsageByDate.get(dateKey) || new Map();
    dayMap.set(emojiId, Math.max(0, Number(dayMap.get(emojiId) || 0)) + 1);
    dailyUsageByDate.set(dateKey, dayMap);
  }

  static buildDailyUsageRows(dailyUsageByDate, usageById) {
    const rows = [];
    const sortedDates = [...dailyUsageByDate.keys()].sort();

    for (const dateKey of sortedDates) {
      const dayMap = dailyUsageByDate.get(dateKey);
      if (!(dayMap instanceof Map)) {
        continue;
      }

      const sortedEmojiIds = [...dayMap.keys()].sort((a, b) => {
        const aEntry = usageById.get(a);
        const bEntry = usageById.get(b);
        return String(aEntry?.name || a).localeCompare(String(bEntry?.name || b));
      });

      for (const emojiId of sortedEmojiIds) {
        const count = Math.max(0, Number(dayMap.get(emojiId) || 0));
        if (count <= 0) {
          continue;
        }

        const entry = usageById.get(emojiId);
        if (!entry) {
          continue;
        }

        rows.push({
          date: dateKey,
          emojiId,
          emojiName: entry.name,
          animated: Boolean(entry.animated),
          count
        });
      }
    }

    return rows;
  }

  static sortUsageEntriesAscending(entries = []) {
    return [...entries].sort((a, b) => {
      if (a.count !== b.count) {
        return a.count - b.count;
      }
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

  static sortUsageEntriesDescending(entries = []) {
    return [...entries].sort((a, b) => {
      if (a.count !== b.count) {
        return b.count - a.count;
      }
      return String(a.name || '').localeCompare(String(b.name || ''));
    });
  }

  static async scanGuildEmojiUsage(messagesRootPath, guildEmojis, options = {}) {
    const usageById = CommandHelper.buildGuildEmojiUsageMap(guildEmojis);
    const dailyUsageByDate = new Map();
    const cutoffMs = options.days
      ? Date.now() - (Math.max(1, Number(options.days)) * 24 * 60 * 60 * 1000)
      : null;
    const shouldCancel = typeof options.shouldCancel === 'function'
      ? options.shouldCancel
      : () => false;

    const shardFiles = await listMessageShardFiles(messagesRootPath);
    let processedFiles = 0;
    let scannedMessages = 0;
    let lastProgressAtMs = 0;

    for (const filePath of shardFiles) {
      if (shouldCancel()) {
        throw new Error('__COMMAND_CANCELLED__');
      }
      const lines = await Helper.readJsonLinesIfExists(filePath);
      const tombstonedIds = new Set();
      const seenMessageIds = new Set();

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (shouldCancel()) {
          throw new Error('__COMMAND_CANCELLED__');
        }
        const parsed = lines[index];
        const deletedId = String(parsed?.id || '').trim();
        if (parsed?.recordType === 'message-delete' && deletedId) {
          tombstonedIds.add(deletedId);
          continue;
        }

        if (parsed?.recordType) {
          continue;
        }

        const messageId = String(parsed?.id || '').trim();
        if (!messageId || tombstonedIds.has(messageId) || seenMessageIds.has(messageId)) {
          continue;
        }

        seenMessageIds.add(messageId);
        const timestampMs = CommandHelper.extractStoredMessageTimestampMs(parsed);
        if (cutoffMs != null && timestampMs > 0 && timestampMs < cutoffMs) {
          continue;
        }

        scannedMessages += 1;
        const matched = CommandHelper.incrementEmojiUsageFromRecord(parsed, usageById, {
          cutoffMs,
          timestampMs,
          onMatch: options.collectDaily
            ? ({ emojiId, timestampMs }) => {
                CommandHelper.incrementDailyEmojiUsage(dailyUsageByDate, emojiId, timestampMs);
              }
            : null
        });
      }

      processedFiles += 1;
      if (typeof options.onProgress === 'function') {
        const now = Date.now();
        if (processedFiles === shardFiles.length || now - lastProgressAtMs >= 1500) {
          lastProgressAtMs = now;
          await options.onProgress({
            processedFiles,
            totalFiles: shardFiles.length,
            scannedMessages,
            trackedEmojiCount: usageById.size
          });
        }
      }
    }

    return {
      entries: [...usageById.values()],
      dailyRows: CommandHelper.buildDailyUsageRows(dailyUsageByDate, usageById),
      scannedMessages,
      processedFiles,
      totalFiles: shardFiles.length
    };
  }
}

module.exports = {
  CommandHelper
};
