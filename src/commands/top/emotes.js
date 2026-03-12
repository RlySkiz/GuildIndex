const { Routes } = require('discord.js');
const { Helper } = require('../../util/Helper');
const { TopHelper } = require('./_shared');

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
  const parsedCustom = Helper.parseCustomEmojiToken(label);
  if (parsedCustom) {
    return {
      baseName: String(parsedCustom.name || '').trim(),
      sourceId: String(parsedCustom.id || '').trim() || null,
      animated: Boolean(parsedCustom.animated)
    };
  }

  const named = Helper.parseNamedEmojiDisplay(label);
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

  const normalizedBase = Helper.normalizeEmojiLookupName(lookup.baseName);
  if (!normalizedBase) {
    return null;
  }

  const candidates = catalog.items.filter((item) => {
    const storedBase = Helper.normalizeEmojiLookupName(item?.stored?.baseName);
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

      const token = Helper.buildCustomEmojiToken({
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
    const sourceParsed = Helper.parseCustomEmojiToken(item?.emoji) || Helper.parseCustomEmojiToken(item?.display);
    const appEmojiId = String(item?.applicationEmojiId || '').trim();
    const appEmojiName = String(item?.applicationEmojiName || item?.name || 'emoji').trim() || 'emoji';
    const appEmojiAnimated = sourceParsed
      ? Boolean(sourceParsed.animated)
      : String(item?.display || item?.emoji || '').startsWith('<a:');
    if (appEmojiId && appEmojiName) {
      const appToken = Helper.buildCustomEmojiToken({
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
    if (displayToken && Helper.parseCustomEmojiToken(displayToken)) {
      return {
        label: displayToken,
        count: Number(item?.count || 0),
        removedEmoji: false
      };
    }

    const parsed = Helper.parseCustomEmojiToken(item?.emoji);
    if (parsed) {
      return {
        label: Helper.buildCustomEmojiToken(parsed),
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
    const parsed = Helper.parseCustomEmojiToken(item?.emoji);
    const appEmojiId = String(item?.applicationEmojiId || '').trim();
    const appEmojiName = String(item?.applicationEmojiName || item?.name || '').trim();
    if (appEmojiId && appEmojiName) {
      const token = Helper.buildCustomEmojiToken({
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
      const sourceParsed = Helper.parseCustomEmojiToken(item?.emoji) || Helper.parseCustomEmojiToken(item?.display);
      const fromGuild = Boolean(item?.fromGuild);
      const hasAppMapping = Boolean(appId && appName);
      const preferGuildNative = Boolean(fromGuild && !hasAppMapping);
      const targetId = preferGuildNative ? (originalId || appId) : (appId || originalId);
      const targetName = preferGuildNative ? (originalName || appName) : (appName || originalName);
      const animated = sourceParsed
        ? Boolean(sourceParsed.animated)
        : String(item?.display || item?.emoji || '').startsWith('<a:');
      const token = Helper.buildCustomEmojiToken({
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
  return Boolean(Helper.parseCustomEmojiToken(value));
}

const slash = {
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
  toParts: TopHelper.topSlashToParts('emotes')
};

async function execute({ message, count, ctx, report, usingLiveSnapshot, discordMessageMaxChars }) {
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

      const named = Helper.parseNamedEmojiDisplay(entry.label);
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
    ctx.getActiveScanPromise?.() &&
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
      const refreshedReport = await TopHelper.readTopSnapshotReport(ctx.config.outputPath, 'emotes', ctx.config.guildId);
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

      const named = Helper.parseNamedEmojiDisplay(entry.label);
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
    `${index + 1}. ${entry.label} - ${Helper.formatGroupedNumber(entry.count)}${entry.removedEmoji ? ' (removed emoji)' : ''}`
  ));
  await TopHelper.replyWithChunkedLines(message, `Top emotes (requested: ${count}, available: ${refreshedEmotes.length})${liveSuffix}`, lines, discordMessageMaxChars);
}

async function preRefresh({ message, count, ctx }) {
  if (ctx.getActiveScanPromise?.() && typeof ctx.refreshActiveTopEmoji === 'function') {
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
}

module.exports = {
  action: 'emotes',
  aliases: ['emoji', 'emojis'],
  slash,
  preRefresh,
  execute
};
