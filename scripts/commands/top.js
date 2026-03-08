const fs = require('fs/promises');
const path = require('path');
const { Routes } = require('discord.js');
const { defineCommand } = require('./define-command');

const DISCORD_MESSAGE_MAX = 2000;

function formatNumber(value) {
  return new Intl.NumberFormat('en-US').format(Math.max(0, Number(value || 0)));
}

function fitLinesToMessages(title, lines, maxChars = DISCORD_MESSAGE_MAX) {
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

async function replyWithChunkedLines(message, title, lines) {
  const messages = fitLinesToMessages(title, lines, DISCORD_MESSAGE_MAX);
  for (const body of messages) {
    await message.reply(body);
  }
}

async function readScanReport(outputPath) {
  const raw = await fs.readFile(outputPath, 'utf8');
  return JSON.parse(raw);
}

async function readTopSnapshotReport(outputPath, mode, defaultGuildId = null) {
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
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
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

function normalizeCount(parts) {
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

function buildCustomEmojiToken(parts = {}) {
  const id = String(parts.id || '').trim();
  if (!id) {
    return null;
  }

  const name = String(parts.name || 'emoji').trim().replace(/[^a-zA-Z0-9_]/g, '') || 'emoji';
  return parts.animated
    ? `<a:${name}:${id}>`
    : `<:${name}:${id}>`;
}

function toNamedEmojiDisplay(name, fallback = 'emoji') {
  const cleaned = String(name || '').trim().replace(/^:+|:+$/g, '');
  return `:${cleaned || fallback}:`;
}

function parseNamedEmojiDisplay(value) {
  const match = /^:([^:\s]+):$/.exec(String(value || '').trim());
  if (!match) {
    return null;
  }

  return match[1];
}

function normalizeEmojiLookupName(value) {
  return String(value || '').trim().toLowerCase();
}

function parseStoredApplicationEmojiName(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return null;
  }

  const match = /^(.*)_([0-9]{6})$/.exec(raw);
  if (!match) {
    return {
      baseName: raw,
      suffix: null
    };
  }

  const baseName = String(match[1] || '').trim();
  return {
    baseName: baseName || raw,
    suffix: String(match[2] || '').trim() || null
  };
}

function getEmojiSourceIdSuffix(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) {
    return null;
  }
  return digits.slice(-6);
}

function choosePreferredApplicationEmoji(candidates = [], options = {}) {
  if (!Array.isArray(candidates) || !candidates.length) {
    return null;
  }

  let pool = candidates;
  const preferredSuffix = String(options.preferredSuffix || '').trim();
  if (preferredSuffix) {
    const suffixMatches = pool.filter((item) => String(item?.stored?.suffix || '') === preferredSuffix);
    if (suffixMatches.length) {
      pool = suffixMatches;
    }
  }

  if (options.preferAnimated != null) {
    const wantAnimated = Boolean(options.preferAnimated);
    const animationMatches = pool.filter((item) => Boolean(item?.animated) === wantAnimated);
    if (animationMatches.length) {
      pool = animationMatches;
    }
  }

  pool.sort((a, b) => {
    const aId = BigInt(String(a?.id || '0').replace(/\D/g, '') || '0');
    const bId = BigInt(String(b?.id || '0').replace(/\D/g, '') || '0');
    if (aId > bId) return -1;
    if (aId < bId) return 1;
    return String(a?.name || '').localeCompare(String(b?.name || ''));
  });

  return pool[0] || null;
}

function buildEmojiLookupReference(label) {
  const parsedCustom = parseCustomEmojiToken(label);
  if (parsedCustom) {
    return {
      baseName: String(parsedCustom.name || '').trim(),
      sourceId: String(parsedCustom.id || '').trim() || null,
      animated: Boolean(parsedCustom.animated)
    };
  }

  const named = parseNamedEmojiDisplay(label);
  if (!named) {
    return null;
  }

  return {
    baseName: String(named || '').trim(),
    sourceId: null,
    animated: null
  };
}

function resolveEntryToApplicationEmojiToken(catalog, entry) {
  if (!catalog || !Array.isArray(catalog.items) || !catalog.items.length) {
    return null;
  }

  const lookup = buildEmojiLookupReference(entry?.label);
  if (!lookup?.baseName) {
    return null;
  }

  const normalizedBase = normalizeEmojiLookupName(lookup.baseName);
  if (!normalizedBase) {
    return null;
  }

  const candidates = catalog.items.filter((item) => {
    const storedBase = normalizeEmojiLookupName(item?.stored?.baseName);
    return storedBase === normalizedBase;
  });

  if (!candidates.length) {
    return null;
  }

  const preferredSuffix = getEmojiSourceIdSuffix(lookup.sourceId);
  const preferred = choosePreferredApplicationEmoji(candidates, {
    preferredSuffix,
    preferAnimated: lookup.animated
  });

  return preferred?.token || null;
}

function aggregateTopEmoteEntries(entries = []) {
  const grouped = new Map();

  for (const entry of Array.isArray(entries) ? entries : []) {
    const label = String(entry?.label || '').trim();
    const count = Number(entry?.count || 0);
    if (!label || !Number.isFinite(count) || count <= 0) {
      continue;
    }

    const existing = grouped.get(label) || {
      label,
      count: 0,
      removedEmoji: false
    };

    existing.count += count;
    existing.removedEmoji = Boolean(existing.removedEmoji || entry?.removedEmoji);
    grouped.set(label, existing);
  }

  return [...grouped.values()];
}

function resolveNamedAppEmojiToken(appEmojiByName, named) {
  const baseName = String(named || '').trim();
  if (!baseName || !(appEmojiByName instanceof Map)) {
    return null;
  }

  const exact = appEmojiByName.get(baseName);
  if (exact) {
    return exact;
  }

  const candidates = [];
  for (const [storedName, token] of appEmojiByName.entries()) {
    if (!storedName || !token) {
      continue;
    }

    if (storedName === baseName || storedName.startsWith(`${baseName}_`)) {
      candidates.push({ storedName, token });
    }
  }

  if (!candidates.length) {
    return null;
  }

  candidates.sort((a, b) => {
    if (a.storedName.length !== b.storedName.length) {
      return a.storedName.length - b.storedName.length;
    }
    return a.storedName.localeCompare(b.storedName);
  });

  return candidates[0]?.token || null;
}

function parseApplicationEmojiItems(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload?.items)) {
    return payload.items;
  }
  if (Array.isArray(payload?.emojis)) {
    return payload.emojis;
  }
  if (Array.isArray(payload?.data)) {
    return payload.data;
  }
  return [];
}

async function buildApplicationEmojiNameMap(ctx) {
  const client = ctx?.client;
  if (!client?.rest) {
    return new Map();
  }

  let applicationId = String(client.application?.id || '').trim();
  if (!applicationId) {
    try {
      await client.application?.fetch?.();
      applicationId = String(client.application?.id || '').trim();
    } catch {
    }
  }

  if (!applicationId) {
    applicationId = String(client.user?.id || '').trim();
  }

  if (!applicationId) {
    return new Map();
  }

  try {
    const payload = await client.rest.get(Routes.applicationEmojis(applicationId));
    const items = parseApplicationEmojiItems(payload);
    const byName = new Map();
    const catalogItems = [];
    for (const emoji of items) {
      const id = String(emoji?.id || '').trim();
      const name = String(emoji?.name || '').trim();
      if (!id || !name) {
        continue;
      }

      const token = buildCustomEmojiToken({
        id,
        name,
        animated: Boolean(emoji?.animated)
      });
      if (token) {
        byName.set(name, token);
        catalogItems.push({
          id,
          name,
          animated: Boolean(emoji?.animated),
          token,
          stored: parseStoredApplicationEmojiName(name)
        });
      }
    }

    return {
      byName,
      items: catalogItems
    };
  } catch {
    return {
      byName: new Map(),
      items: []
    };
  }
}

function readTopEmotes(report) {
  const buildResolvedEntry = (item = {}) => {
    const sourceParsed = parseCustomEmojiToken(item?.emoji) || parseCustomEmojiToken(item?.display);
    const appEmojiId = String(item?.applicationEmojiId || '').trim();
    const appEmojiName = String(item?.applicationEmojiName || item?.name || 'emoji').trim() || 'emoji';
    const appEmojiAnimated = sourceParsed
      ? Boolean(sourceParsed.animated)
      : String(item?.display || item?.emoji || '').startsWith('<a:');
    if (appEmojiId && appEmojiName) {
      const appToken = buildCustomEmojiToken({
        id: appEmojiId,
        name: appEmojiName,
        animated: appEmojiAnimated
      });
      if (appToken) {
        return {
          label: appToken,
          count: Number(item?.count || 0),
          removedEmoji: false
        };
      }
    }

    const displayToken = String(item?.display || '').trim();
    if (displayToken && parseCustomEmojiToken(displayToken)) {
      return {
        label: displayToken,
        count: Number(item?.count || 0),
        removedEmoji: false
      };
    }

    const parsed = parseCustomEmojiToken(item?.emoji);
    if (parsed) {
      return {
        label: buildCustomEmojiToken(parsed),
        count: Number(item?.count || 0),
        removedEmoji: false
      };
    }
    const rawLabel = String(item?.emoji || item?.name || 'unknown').trim() || 'unknown';
    return {
      label: rawLabel,
      count: Number(item?.count || 0),
      removedEmoji: false
    };
  };

  const buildRawEntry = (item = {}) => {
    const parsed = parseCustomEmojiToken(item?.emoji);
    const appEmojiId = String(item?.applicationEmojiId || '').trim();
    const appEmojiName = String(item?.applicationEmojiName || item?.name || '').trim();
    if (appEmojiId && appEmojiName) {
      const token = buildCustomEmojiToken({
        id: appEmojiId,
        name: appEmojiName,
        animated: parsed ? Boolean(parsed.animated) : false
      });
      if (token) {
        return {
          label: token,
          count: Number(item?.count || 0),
          removedEmoji: false
        };
      }
    }

    return {
      label: String(item?.emoji || item?.name || 'unknown').trim() || 'unknown',
      count: Number(item?.count || 0),
      removedEmoji: false
    };
  };

  const resolved = report?.metadata?.artifactStats?.topEmojisResolved;
  const normalized = report?.metadata?.artifactStats?.emojis;
  const raw = report?.metadata?.artifactStats?.topEmojis;
  const merged = [];
  const seen = new Set();

  if (Array.isArray(normalized) && normalized.length) {
    for (const item of normalized) {
      const appId = String(item?.appId || item?.applicationEmojiId || '').trim();
      const appName = String(item?.appName || item?.applicationEmojiName || '').trim();
      const originalId = String(item?.originalId || '').trim();
      const originalName = String(item?.originalName || item?.name || '').trim();
      const sourceParsed = parseCustomEmojiToken(item?.emoji) || parseCustomEmojiToken(item?.display);
      const fromGuild = Boolean(item?.fromGuild);
      const hasAppMapping = Boolean(appId && appName);
      const preferGuildNative = Boolean(fromGuild && !hasAppMapping);
      const targetId = preferGuildNative ? (originalId || appId) : (appId || originalId);
      const targetName = preferGuildNative ? (originalName || appName) : (appName || originalName);
      const animated = sourceParsed
        ? Boolean(sourceParsed.animated)
        : String(item?.display || item?.emoji || '').startsWith('<a:');
      const token = buildCustomEmojiToken({
        id: targetId,
        name: targetName || 'emoji',
        animated
      });
      const label = token || String(item?.display || item?.emoji || item?.name || 'unknown').trim() || 'unknown';
      const key = `${String(item?.emoji || label).trim().toLowerCase()}:${Number(item?.count || 0)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push({
        label,
        count: Number(item?.count || 0),
        removedEmoji: false
      });
    }
  }

  if (Array.isArray(resolved) && resolved.length) {
    for (const item of resolved) {
      const entry = buildResolvedEntry(item);
      const key = `${String(item?.emoji || item?.name || entry.label || '').trim().toLowerCase()}:${Number(item?.count || 0)}`;
      if (!entry?.label || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(entry);
    }
  }

  if (Array.isArray(raw) && raw.length) {
    for (const item of raw) {
      const entry = buildRawEntry(item);
      const key = `${String(item?.emoji || item?.name || entry.label || '').trim().toLowerCase()}:${Number(item?.count || 0)}`;
      if (!entry?.label || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(entry);
    }
  }

  return merged;
}

function isCustomEmojiLabel(value) {
  return Boolean(parseCustomEmojiToken(value));
}

function readTopChannels(report) {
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

function readTopReacted(report) {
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

function topSlashToParts(kind) {
  return (interaction) => {
    const count = interaction.options.getNumber('count', true);
    return ['scan', 'top', kind, String(count)];
  };
}

module.exports = defineCommand({
  path: ['top'],
  slash: [
    {
      group: 'top',
      groupDescription: 'Show top known scan stats',
      name: 'emotes',
      description: 'Show top known emotes',
      options: [
        {
          type: 'number',
          name: 'count',
          description: 'How many emotes to show (1-100)',
          required: true
        }
      ],
      toParts: topSlashToParts('emotes')
    },
    {
      group: 'top',
      groupDescription: 'Show top known scan stats',
      name: 'channels',
      description: 'Show top known channels/threads by activity',
      options: [
        {
          type: 'number',
          name: 'count',
          description: 'How many channels to show (1-100)',
          required: true
        }
      ],
      toParts: topSlashToParts('channels')
    },
    {
      group: 'top',
      groupDescription: 'Show top known scan stats',
      name: 'reacted',
      description: 'Show top known reacted messages',
      options: [
        {
          type: 'number',
          name: 'count',
          description: 'How many reacted messages to show (1-100)',
          required: true
        }
      ],
      toParts: topSlashToParts('reacted')
    }
  ],
  execute: async ({ message, parts, ctx }) => {
    const requestedMode = String(parts[2] || '').trim().toLowerCase();
    const mode = requestedMode === 'emoji' || requestedMode === 'emojis' ? 'emotes' : requestedMode;
    const count = normalizeCount(parts);
    const onlyChannelId = String(
      ctx.getActiveSingleChannelModeChannelId?.() ||
      ctx.getActiveOnlyChannelId?.() ||
      ctx.controlStore?.getSingleChannelModeChannelId?.() ||
      ctx.controlStore?.getOnlyChannelId?.() ||
      ''
    ).trim() || null;

    if (!['emotes', 'channels', 'reacted'].includes(mode)) {
      await message.reply('Usage: `/scan top <emotes|channels|reacted> count:<1-100>`');
      return;
    }

    if (!count) {
      await message.reply('Invalid count. Usage: `/scan top <emotes|channels|reacted> count:<1-100>`');
      return;
    }

    let report;
    let usingLiveSnapshot = false;
    const isScanRunning = Boolean(ctx.getActiveScanPromise?.());

    if (mode === 'emotes' && isScanRunning && typeof ctx.refreshActiveTopEmoji === 'function') {
      const dynamicTopAmount = Number(ctx.getActiveTopAmounts?.()?.emoji || ctx.controlStore?.getTopAmounts?.()?.emoji || 10);
      const refreshLimit = Math.max(20, Math.min(100, Math.max(count, Math.floor(dynamicTopAmount))));
      await message.reply('Refreshing top emotes snapshot (this can take a few seconds)...');
      await ctx.refreshActiveTopEmoji({
        limit: refreshLimit,
        ensureTopCoverageCount: count,
        customOnly: true,
        forceReconcile: false
      });
    }

    try {
      report = await readTopSnapshotReport(ctx.config.outputPath, mode, ctx.config.guildId);
      usingLiveSnapshot = isScanRunning && Boolean(report);
      if (!report) {
        report = await readScanReport(ctx.config.outputPath);
        usingLiveSnapshot = false;
      }
    } catch (error) {
      await message.reply(`No scan report available yet at ${ctx.config.outputPath}. Run /scan run first. (${error.message})`);
      return;
    }

    if (mode === 'emotes') {
      const topCustomEmojiOnly = Boolean(ctx.controlStore?.getTopCustomEmojiOnly?.());
      const appEmojiCatalog = await buildApplicationEmojiNameMap(ctx);
      const appEmojiByName = appEmojiCatalog?.byName instanceof Map
        ? appEmojiCatalog.byName
        : new Map();
      const emotes = aggregateTopEmoteEntries(readTopEmotes(report)
        .map((entry) => {
          const resolvedFromCatalog = resolveEntryToApplicationEmojiToken(appEmojiCatalog, entry);
          if (resolvedFromCatalog) {
            return {
              ...entry,
              label: resolvedFromCatalog,
              removedEmoji: false
            };
          }

          const named = parseNamedEmojiDisplay(entry.label);
          if (!named) {
            return entry;
          }

          const resolved = resolveNamedAppEmojiToken(appEmojiByName, named);
          if (!resolved) {
            return entry;
          }

          return {
            ...entry,
            label: resolved,
            removedEmoji: false
          };
        })
        .filter((entry) => entry.label && Number.isFinite(entry.count) && entry.count > 0)
        .filter((entry) => (topCustomEmojiOnly ? isCustomEmojiLabel(entry.label) : true)))
        .sort((a, b) => b.count - a.count)
        .slice(0, count);

      if (
        isScanRunning &&
        usingLiveSnapshot &&
        emotes.length < count &&
        typeof ctx.refreshActiveTopEmoji === 'function'
      ) {
        await ctx.refreshActiveTopEmoji({
          limit: count,
          ensureTopCoverageCount: count,
          customOnly: true,
          forceReconcile: true
        });
        try {
          const refreshedReport = await readTopSnapshotReport(ctx.config.outputPath, mode, ctx.config.guildId);
          if (refreshedReport) {
            report = refreshedReport;
          }
        } catch {
        }
      }

      const refreshedEmotes = aggregateTopEmoteEntries(readTopEmotes(report)
        .map((entry) => {
          const resolvedFromCatalog = resolveEntryToApplicationEmojiToken(appEmojiCatalog, entry);
          if (resolvedFromCatalog) {
            return {
              ...entry,
              label: resolvedFromCatalog,
              removedEmoji: false
            };
          }

          const named = parseNamedEmojiDisplay(entry.label);
          if (!named) {
            return entry;
          }

          const resolved = resolveNamedAppEmojiToken(appEmojiByName, named);
          if (!resolved) {
            return entry;
          }

          return {
            ...entry,
            label: resolved,
            removedEmoji: false
          };
        })
        .filter((entry) => entry.label && Number.isFinite(entry.count) && entry.count > 0)
        .filter((entry) => (topCustomEmojiOnly ? isCustomEmojiLabel(entry.label) : true)))
        .sort((a, b) => b.count - a.count)
        .slice(0, count);

      if (!refreshedEmotes.length) {
        await message.reply(topCustomEmojiOnly
          ? 'No known custom emote stats are available in the current report yet.'
          : 'No known emote stats are available in the current report yet.');
        return;
      }

      const liveSuffix = usingLiveSnapshot ? ' [live snapshot]' : '';
      const lines = refreshedEmotes.map((entry, index) => (
        `${index + 1}. ${entry.label} — ${formatNumber(entry.count)}${entry.removedEmoji ? ' (removed emoji)' : ''}`
      ));
      await replyWithChunkedLines(message, `Top emotes (requested: ${count}, available: ${refreshedEmotes.length})${liveSuffix}`, lines);
      return;
    }

    if (mode === 'channels') {
      if (onlyChannelId) {
        await message.reply('Top channels are hidden while channel-only mode is active. Disable with `/scan set channel-only-clear`.');
        return;
      }

      const channels = readTopChannels(report)
        .filter((entry) => entry.label)
        .sort((a, b) => {
          if (b.messageCount !== a.messageCount) {
            return b.messageCount - a.messageCount;
          }
          return b.emojiCount - a.emojiCount;
        })
        .slice(0, count);

      if (!channels.length) {
        await message.reply('No known channel stats are available in the current report yet.');
        return;
      }

      const liveSuffix = usingLiveSnapshot ? ' [live snapshot]' : '';
      const lines = channels.map((entry, index) => (
        `${index + 1}. ${entry.label} — ${formatNumber(entry.messageCount)} msg — ${formatNumber(entry.emojiCount)} emoji`
      ));
      await replyWithChunkedLines(message, `Top channels (requested: ${count}, available: ${channels.length})${liveSuffix}`, lines);
      return;
    }

    const reacted = readTopReacted(report)
      .filter((entry) => {
        if (!entry.label || !Number.isFinite(entry.reactionCount) || entry.reactionCount <= 0) {
          return false;
        }
        if (!onlyChannelId) {
          return true;
        }
        return entry.channelId === onlyChannelId || entry.parentId === onlyChannelId;
      })
      .sort((a, b) => b.reactionCount - a.reactionCount)
      .slice(0, count);

    if (!reacted.length) {
      await message.reply('No known reacted-message stats are available in the current report yet.');
      return;
    }

    const liveSuffix = usingLiveSnapshot ? ' [live snapshot]' : '';
    const lines = reacted.map((entry, index) => `${index + 1}. ${entry.label} — ${formatNumber(entry.reactionCount)} reactions`);
    await replyWithChunkedLines(message, `Top reacted messages (requested: ${count}, available: ${reacted.length})${liveSuffix}`, lines);
  }
});
