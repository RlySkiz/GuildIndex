const { Helper } = require('../../util/Helper');
const { TopHelper } = require('./_shared');
const { CommandHelper } = require('../_shared');

const topLogger = CommandHelper.scopedLogger('top');

const MAX_LEAST_USED_DAYS = 3650;
const DEFAULT_COUNT = 100;

function parseDaysArg(raw) {
  if (raw == null || raw === '') {
    return null;
  }

  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    return null;
  }

  return Math.min(MAX_LEAST_USED_DAYS, parsed);
}

function parseCountArg(raw) {
  if (raw == null || raw === '') {
    return DEFAULT_COUNT;
  }

  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed < 1) {
    return null;
  }

  return Math.min(100, parsed);
}

function parseLeastUsedEmojiArgs(parts = []) {
  let count = null;
  let days = null;
  let nextNumericTarget = 'count';

  for (const rawPart of parts.slice(3)) {
    const value = String(rawPart || '').trim();
    if (!value) {
      continue;
    }

    const lower = value.toLowerCase();
    if (lower.startsWith('count:')) {
      count = parseCountArg(value.slice(6));
      if (count == null) {
        return { count: null, days: null, error: 'Invalid count. Usage: `/scan top least_used_emoji count:<1-100> days:<1-3650>`' };
      }
      nextNumericTarget = 'days';
      continue;
    }

    if (lower.startsWith('days:')) {
      days = parseDaysArg(value.slice(5));
      if (days == null) {
        return { count: null, days: null, error: 'Invalid days. Usage: `/scan top least_used_emoji count:<1-100> days:<1-3650>`' };
      }
      continue;
    }

    if (/^\d+$/.test(value)) {
      if (nextNumericTarget === 'count' && count == null) {
        count = parseCountArg(value);
        if (count == null) {
          return { count: null, days: null, error: 'Invalid count. Usage: `/scan top least_used_emoji count:<1-100> days:<1-3650>`' };
        }
        nextNumericTarget = 'days';
        continue;
      }

      if (days == null) {
        days = parseDaysArg(value);
        if (days == null) {
          return { count: null, days: null, error: 'Invalid days. Usage: `/scan top least_used_emoji count:<1-100> days:<1-3650>`' };
        }
        continue;
      }
    }

    return { count: null, days: null, error: 'Usage: `/scan top least_used_emoji count:<1-100> days:<1-3650>`' };
  }

  return {
    count: count == null ? DEFAULT_COUNT : count,
    days,
    error: null
  };
}

async function computeLeastUsedGuildEmojis(messagesRootPath, guildEmojis, options = {}) {
  const result = await CommandHelper.scanGuildEmojiUsage(messagesRootPath, guildEmojis, options);
  return {
    ...result,
    entries: CommandHelper.sortUsageEntriesAscending(result.entries)
  };
}

function formatLeastUsedEmojiLine(entry, index) {
  const token = Helper.buildCustomEmojiToken({
    id: entry.id,
    name: entry.name,
    animated: Boolean(entry.animated)
  }) || `:${entry.name}:`;
  const usesLabel = Number(entry.count || 0) === 1 ? 'use' : 'uses';
  return `${index + 1}. ${token} - ${Helper.formatGroupedNumber(entry.count)} ${usesLabel}`;
}

const slash = {
  group: 'top',
  groupDescription: 'Show or manage top known scan stats',
  name: 'least_used_emoji',
  description: 'Show the least-used current guild emoji from stored scan data',
  options: [
    {
      type: 'number',
      name: 'count',
      description: 'How many emoji to show (default 100, max 100)',
      required: false
    },
    {
      type: 'number',
      name: 'days',
      description: 'Optional recent window in days',
      required: false
    }
  ],
  toParts: (interaction) => {
    const count = interaction.options.getNumber('count', false);
    const days = interaction.options.getNumber('days', false);
    const parts = ['scan', 'top', 'least_used_emoji'];
    if (count != null) {
      parts.push(`count:${String(count)}`);
    }
    if (days != null) {
      parts.push(`days:${String(days)}`);
    }
    return parts;
  }
};

async function execute({ message, parts, ctx, onlyChannelId, discordMessageMaxChars }) {
  if (onlyChannelId) {
    await message.reply('Least-used guild emoji are hidden while channel-only mode is active. Disable with `/scan set channel-only-clear`.');
    return;
  }

  const { count, days, error } = parseLeastUsedEmojiArgs(parts);
  if (error) {
    await message.reply(error);
    return;
  }

  const guildEmojis = await CommandHelper.fetchGuildEmojiRoster(message, ctx);
  if (!guildEmojis.length) {
    await message.reply('No current guild emoji are available to rank.');
    return;
  }

  let progressMessage = null;
  try {
    progressMessage = await message.reply('Computing least-used guild emoji from stored scan data...');
  } catch {
    progressMessage = null;
  }

  try {
    const result = await computeLeastUsedGuildEmojis(ctx.config.messagesRootPath, guildEmojis, {
      days,
      onProgress: async ({ processedFiles, totalFiles, scannedMessages, trackedEmojiCount }) => {
        if (!progressMessage || typeof progressMessage.edit !== 'function') {
          return;
        }

        try {
          await progressMessage.edit(
            `Computing least-used guild emoji... files ${Helper.formatGroupedNumber(processedFiles)}/${Helper.formatGroupedNumber(totalFiles)} ` +
            `| messages ${Helper.formatGroupedNumber(scannedMessages)} | guild emoji ${Helper.formatGroupedNumber(trackedEmojiCount)}`
          );
        } catch {
        }
      }
    });

    const leastUsed = result.entries.slice(0, count);
    if (!leastUsed.length) {
      await message.reply('No least-used guild emoji data is available yet.');
      return;
    }

    const lines = leastUsed.map(formatLeastUsedEmojiLine);
    const title = days != null
      ? `Least used guild emoji in last ${Helper.formatGroupedNumber(days)} day(s) (requested: ${count}, available: ${result.entries.length})`
      : `Least used guild emoji (requested: ${count}, available: ${result.entries.length})`;

    topLogger.info(
      `least-used-emoji computed by ${message.author?.id || 'unknown'} ` +
      `(guild=${ctx.config.guildId}, days=${days == null ? 'all' : days}, count=${count}, scannedMessages=${result.scannedMessages}, trackedEmojis=${result.entries.length})`
    );

    if (progressMessage?.deletable || typeof progressMessage?.delete === 'function') {
      try {
        await progressMessage.delete();
      } catch {
      }
    }

    await TopHelper.replyWithChunkedLines(message, title, lines, discordMessageMaxChars);
  } catch (error) {
    if (progressMessage && typeof progressMessage.edit === 'function') {
      try {
        await progressMessage.edit(`Least-used guild emoji computation failed: ${error.message}`);
        return;
      } catch {
      }
    }

    await message.reply(`Least-used guild emoji computation failed: ${error.message}`);
  }
}

module.exports = {
  action: 'least_used_emoji',
  aliases: ['least-used-emoji'],
  requiresReport: false,
  slash,
  execute
};
