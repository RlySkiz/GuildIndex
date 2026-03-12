const { Routes } = require('discord.js');
const { executeWithRateLimitRetry, parseRetryAfterMs } = require('../Pacing/ApiBucketRouter');
const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');
const EmojiTokenService = require('./EmojiTokenService');

const sleep = Helper.sleep;
const snowflakeToBigInt = Helper.snowflakeToBigInt;
const parseCustomEmojiToken = EmojiTokenService.parseCustomEmojiToken;
const logger = new DebugLogger({ scope: 'scan/emoji-sync' });

function buildTopEmojiSignature(entries = []) {
  return entries.map((entry) => `${entry.emoji}:${entry.count}`).join('|');
}

async function fetchImageAsDataUri(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch emoji source image (${response.status})`);
  }

  const contentType = response.headers.get('content-type') || 'image/png';
  const arrayBuffer = await response.arrayBuffer();
  const maxBytes = 256 * 1024;
  if (arrayBuffer.byteLength > maxBytes) {
    throw new Error(`Emoji source image exceeds 256 KiB (${arrayBuffer.byteLength} bytes)`);
  }
  const base64 = Buffer.from(arrayBuffer).toString('base64');
  return `data:${contentType};base64,${base64}`;
}

function createApplicationEmojiSyncer(context = {}) {
  const {
    client,
    requestPacer,
    scanOptions,
    globalErrors,
    enabled,
    maxManagedEmojis: configuredMaxManagedEmojis,
    token,
    guildId,
    loadPersistedState,
    persistState
  } = context;

  if (!enabled) {
    return {
      async resolve(entries = []) {
        return entries;
      }
    };
  }

  const maxManagedEmojis = Math.min(100, Math.max(1, Number(configuredMaxManagedEmojis || 100)));
  const maxManagedEmojiBuffer = 25;
  const maxManagedEmojisWithBuffer = maxManagedEmojis + maxManagedEmojiBuffer;
  let initialized = false;
  let failedInit = false;
  let applicationId = null;
  let appEmojiByName = new Map();
  let appEmojiById = new Map();
  let sourceToAppEmojiId = new Map();
  let lastSignature = null;
  let lastResolved = [];
  const directApiBase = 'https://discord.com/api/v10';
  const botToken = String(token || client?.token || '').trim();
  const emojiSyncRequestTimeoutMs = Math.max(45_000, Number(scanOptions?.requestOperationTimeoutMs || 20_000));
  const emojiSyncScanOptions = {
    ...(scanOptions || {}),
    requestOperationTimeoutMs: emojiSyncRequestTimeoutMs
  };
  const emojiDeleteTimeoutMs = emojiSyncRequestTimeoutMs;
  const isCancellationRequested = () => {
    try {
      return Boolean(scanOptions?.shouldCancel?.());
    } catch {
      return false;
    }
  };
  const shouldAbortSync = () => isCancellationRequested();
  const queuedDeleteIntervalMs = 43_000;
  const queuedDeleteIds = new Set();
  let queuedDeleteOrder = [];
  let nextQueuedDeleteAtMs = 0;
  const maxQueuedDeleteBacklog = 200;
  let queuedDeletePressureEvents = 0;
  const deferredCreatesBySource = new Map();
  const serverAvailableEmojiIds = new Set();
  const serverAvailableEmojiNames = new Map();
  let lastServerEmojiRefreshAtMs = 0;
  let serverEmojiRefreshErrorLoggedAtMs = 0;
  const serverEmojiRefreshIntervalMs = 60_000;
  let persistedStateHydrated = false;
  let persistStateInFlight = false;
  let persistStateQueued = false;
  const deferredCreateLogIntervalMs = 20_000;
  const deferredCreateCapacityLogState = {
    startedAtMs: 0,
    totalEvents: 0,
    bySource: new Map(),
    lastReason: '',
    lastFlushedAtMs: 0
  };

  const makeCapacityPendingError = (message) => {
    const error = new Error(message);
    error.code = 'APP_EMOJI_CAPACITY_PENDING';
    return error;
  };

  const parseApplicationEmojiItems = (payload) => {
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
  };

  const parseStoredApplicationEmojiName = (name) => {
    const raw = String(name || '').trim();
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

    return {
      baseName: String(match[1] || '').trim() || raw,
      suffix: String(match[2] || '').trim() || null
    };
  };

  const getPersistableState = () => ({
    queuedDeleteOrder: queuedDeleteOrder.slice(),
    deferredCreates: [...deferredCreatesBySource.values()].map((item) => ({
      sourceId: String(item?.sourceId || '').trim(),
      sourceName: String(item?.sourceName || '').trim(),
      desiredName: String(item?.desiredName || '').trim(),
      animated: Boolean(item?.animated),
      count: Number(item?.count || 0),
      token: String(item?.token || '').trim() || null
    })).filter((item) => item.sourceId && item.desiredName),
    sourceToAppEmojiPairs: [...sourceToAppEmojiId.entries()].map(([sourceId, emojiId]) => [String(sourceId), String(emojiId)])
  });

  const persistSyncStateNow = async () => {
    if (typeof persistState !== 'function') {
      return;
    }

    await persistState(getPersistableState());
  };

  const schedulePersistSyncState = () => {
    if (typeof persistState !== 'function') {
      return;
    }

    if (persistStateInFlight) {
      persistStateQueued = true;
      return;
    }

    persistStateInFlight = true;
    void (async () => {
      try {
        await persistSyncStateNow();
      } catch (error) {
        globalErrors.push(`Application emoji sync state persistence failed: ${error.message}`);
      } finally {
        persistStateInFlight = false;
        if (persistStateQueued) {
          persistStateQueued = false;
          schedulePersistSyncState();
        }
      }
    })();
  };

  const getSourceIdSuffix = (sourceId) => {
    const digits = String(sourceId || '').replace(/\D/g, '');
    if (!digits) {
      return null;
    }
    return digits.slice(-6);
  };

  const buildTokenFromAppEmoji = (emoji) => {
    if (!emoji?.id) {
      return null;
    }
    return emoji.animated
      ? `<a:${emoji.name}:${emoji.id}>`
      : `<:${emoji.name}:${emoji.id}>`;
  };

  const getServerAvailableEmojiDisplay = (sourceId, fallbackName, animated = false) => {
    const normalizedId = String(sourceId || '').trim();
    if (!normalizedId || !serverAvailableEmojiIds.has(normalizedId)) {
      return null;
    }

    const knownName = String(serverAvailableEmojiNames.get(normalizedId) || '').trim();
    const finalName = normalizeEmojiLookupName(knownName || fallbackName || 'emoji') || 'emoji';
    return animated
      ? `<a:${finalName}:${normalizedId}>`
      : `<:${finalName}:${normalizedId}>`;
  };

  const isServerEmojiAvailable = (sourceId) => {
    const normalizedId = String(sourceId || '').trim();
    if (!normalizedId) {
      return false;
    }

    return serverAvailableEmojiIds.has(normalizedId);
  };

  const refreshServerEmojiIndex = async ({ force = false } = {}) => {
    if (shouldAbortSync()) {
      return;
    }
    const normalizedGuildId = String(guildId || '').trim();
    if (!normalizedGuildId) {
      serverAvailableEmojiIds.clear();
      serverAvailableEmojiNames.clear();
      return;
    }

    const now = Date.now();
    if (!force && lastServerEmojiRefreshAtMs > 0 && (now - lastServerEmojiRefreshAtMs) < serverEmojiRefreshIntervalMs) {
      return;
    }

    try {
      const guild = client.guilds?.cache?.get(normalizedGuildId) || await client.guilds.fetch(normalizedGuildId);
      const emojiCollection = await guild.emojis.fetch();
      serverAvailableEmojiIds.clear();
      serverAvailableEmojiNames.clear();

      for (const emoji of emojiCollection.values()) {
        const emojiId = String(emoji?.id || '').trim();
        if (!emojiId) {
          continue;
        }

        if (emoji?.available === false) {
          continue;
        }

        serverAvailableEmojiIds.add(emojiId);
        serverAvailableEmojiNames.set(emojiId, String(emoji?.name || '').trim());
      }

      lastServerEmojiRefreshAtMs = now;
    } catch (error) {
      if ((now - serverEmojiRefreshErrorLoggedAtMs) >= 60_000) {
        globalErrors.push(`Server emoji index refresh failed: ${error.message}`);
        serverEmojiRefreshErrorLoggedAtMs = now;
      }
    }
  };

  const findExistingAppEmojiBySourceSuffix = (sourceId, animatedPreference = null) => {
    const suffix = getSourceIdSuffix(sourceId);
    if (!suffix) {
      return null;
    }

    const suffixMatches = [];
    for (const emoji of appEmojiById.values()) {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      if (!parsed?.suffix || parsed.suffix !== suffix) {
        continue;
      }
      suffixMatches.push(emoji);
    }

    if (!suffixMatches.length) {
      return null;
    }

    let candidates = suffixMatches;
    if (animatedPreference != null) {
      const filtered = candidates.filter((emoji) => Boolean(emoji?.animated) === Boolean(animatedPreference));
      if (filtered.length) {
        candidates = filtered;
      }
    }

    candidates.sort((a, b) => {
      const aId = snowflakeToBigInt(a?.id);
      const bId = snowflakeToBigInt(b?.id);
      if (aId > bId) return -1;
      if (aId < bId) return 1;
      return String(a?.name || '').localeCompare(String(b?.name || ''));
    });

    return candidates[0] || null;
  };

  const buildAppEmojiSuffixIndex = () => {
    const suffixIndex = new Map();
    for (const emoji of appEmojiById.values()) {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      const suffix = String(parsed?.suffix || '').trim();
      if (!suffix) {
        continue;
      }

      const existing = suffixIndex.get(suffix);
      if (existing) {
        existing.push(emoji);
      } else {
        suffixIndex.set(suffix, [emoji]);
      }
    }

    for (const list of suffixIndex.values()) {
      list.sort((a, b) => {
        const aId = snowflakeToBigInt(a?.id);
        const bId = snowflakeToBigInt(b?.id);
        if (aId > bId) return -1;
        if (aId < bId) return 1;
        return String(a?.name || '').localeCompare(String(b?.name || ''));
      });
    }

    return suffixIndex;
  };

  const findRecoveryCandidateFromHints = (hint = {}, suffixIndex = new Map()) => {
    const sourceId = String(hint?.sourceId || '').trim();
    const desiredName = String(hint?.desiredName || '').trim();
    const sourceName = String(hint?.sourceName || '').trim();
    const wantsAnimated = hint?.animated == null ? null : Boolean(hint.animated);

    if (desiredName && appEmojiByName.has(desiredName)) {
      return appEmojiByName.get(desiredName) || null;
    }

    const suffix = getSourceIdSuffix(sourceId);
    if (!suffix) {
      return null;
    }

    const candidates = Array.isArray(suffixIndex.get(suffix))
      ? suffixIndex.get(suffix).slice()
      : [];
    if (!candidates.length) {
      return null;
    }

    const desiredParsed = parseStoredApplicationEmojiName(desiredName);
    const sourceBase = EmojiTokenService.normalizeApplicationEmojiName(sourceName || 'emoji');
    const desiredBase = EmojiTokenService.normalizeApplicationEmojiName(String(desiredParsed?.baseName || sourceBase || 'emoji'));

    let pool = candidates;
    const exactName = pool.find((emoji) => String(emoji?.name || '') === desiredName);
    if (exactName) {
      return exactName;
    }

    const baseMatches = pool.filter((emoji) => {
      const parsed = parseStoredApplicationEmojiName(emoji?.name);
      const base = EmojiTokenService.normalizeApplicationEmojiName(String(parsed?.baseName || emoji?.name || 'emoji'));
      return base === desiredBase || base.startsWith(desiredBase) || desiredBase.startsWith(base);
    });
    if (baseMatches.length) {
      pool = baseMatches;
    }

    if (wantsAnimated != null) {
      const animationMatches = pool.filter((emoji) => Boolean(emoji?.animated) === wantsAnimated);
      if (animationMatches.length) {
        pool = animationMatches;
      }
    }

    return pool[0] || null;
  };

  const recoverMappingsFromPersistedHints = (persisted = {}) => {
    const suffixIndex = buildAppEmojiSuffixIndex();
    if (!suffixIndex.size) {
      return 0;
    }

    let recovered = 0;
    const hints = [];
    const persistedMappings = Array.isArray(persisted?.sourceToAppEmojiPairs)
      ? persisted.sourceToAppEmojiPairs
      : [];
    for (const pair of persistedMappings) {
      if (!Array.isArray(pair) || pair.length < 2) {
        continue;
      }
      hints.push({
        sourceId: String(pair[0] || '').trim(),
        hintedAppEmojiId: String(pair[1] || '').trim()
      });
    }

    const deferredHints = Array.isArray(persisted?.deferredCreates)
      ? persisted.deferredCreates
      : [];
    for (const item of deferredHints) {
      hints.push({
        sourceId: String(item?.sourceId || '').trim(),
        sourceName: String(item?.sourceName || '').trim(),
        desiredName: String(item?.desiredName || '').trim(),
        animated: Boolean(item?.animated)
      });
    }

    for (const hint of hints) {
      const sourceId = String(hint?.sourceId || '').trim();
      if (!sourceId) {
        continue;
      }

      const existingMapping = String(sourceToAppEmojiId.get(sourceId) || '').trim();
      if (existingMapping && appEmojiById.has(existingMapping)) {
        continue;
      }

      const hintedId = String(hint?.hintedAppEmojiId || '').trim();
      if (hintedId && appEmojiById.has(hintedId)) {
        sourceToAppEmojiId.set(sourceId, hintedId);
        recovered += 1;
        continue;
      }

      const candidate = findRecoveryCandidateFromHints(hint, suffixIndex);
      if (!candidate?.id) {
        continue;
      }

      sourceToAppEmojiId.set(sourceId, String(candidate.id));
      recovered += 1;
    }

    return recovered;
  };

  const indexApplicationEmojis = (items = []) => {
    appEmojiByName = new Map();
    appEmojiById = new Map();
    for (const emoji of items) {
      if (!emoji?.id) {
        continue;
      }
      appEmojiById.set(String(emoji.id), emoji);
      appEmojiByName.set(String(emoji.name || ''), emoji);
    }
  };

  const refreshApplicationEmojiIndex = async () => {
    if (shouldAbortSync()) {
      return [];
    }
    const payload = await executeWithRateLimitRetry(
      () => client.rest.get(Routes.applicationEmojis(applicationId)),
      requestPacer,
      emojiSyncScanOptions
    );

    const items = parseApplicationEmojiItems(payload);
    indexApplicationEmojis(items);

    const refreshedSourceMappings = new Map();
    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      if (appEmojiById.has(String(emojiId))) {
        refreshedSourceMappings.set(String(sourceId), String(emojiId));
      }
    }

    for (const emoji of items) {
      const name = String(emoji?.name || '');
      const legacyMatch = /^top20_(\d+)$/.exec(name);
      if (!legacyMatch) {
        continue;
      }

      const sourceId = String(legacyMatch[1]);
      if (!refreshedSourceMappings.has(sourceId)) {
        refreshedSourceMappings.set(sourceId, String(emoji.id));
      }
    }

    sourceToAppEmojiId = refreshedSourceMappings;
    return items;
  };

  const init = async () => {
    if (initialized || failedInit) {
      return;
    }
    if (shouldAbortSync()) {
      return;
    }

    try {
      const app = client.application || await client.application?.fetch();
      applicationId = app?.id || null;
      if (!applicationId) {
        throw new Error('Application ID not available for emoji sync.');
      }

      await refreshApplicationEmojiIndex();
      await refreshServerEmojiIndex({ force: true });
      if (!persistedStateHydrated) {
        try {
          const persisted = typeof loadPersistedState === 'function'
            ? (loadPersistedState() || {})
            : {};

          const persistedQueuedDeletes = Array.isArray(persisted?.queuedDeleteOrder)
            ? persisted.queuedDeleteOrder
            : [];
          queuedDeleteIds.clear();
          queuedDeleteOrder = [];
          for (const emojiId of persistedQueuedDeletes) {
            const normalizedId = String(emojiId || '').trim();
            if (!normalizedId || !appEmojiById.has(normalizedId) || queuedDeleteIds.has(normalizedId)) {
              continue;
            }
            queuedDeleteIds.add(normalizedId);
            queuedDeleteOrder.push(normalizedId);
          }

          deferredCreatesBySource.clear();
          const persistedDeferredCreates = Array.isArray(persisted?.deferredCreates)
            ? persisted.deferredCreates
            : [];
          for (const item of persistedDeferredCreates) {
            const sourceId = String(item?.sourceId || '').trim();
            const desiredName = String(item?.desiredName || '').trim();
            if (!sourceId || !desiredName) {
              continue;
            }

            deferredCreatesBySource.set(sourceId, {
              sourceId,
              sourceName: String(item?.sourceName || '').trim() || 'emoji',
              desiredName,
              animated: Boolean(item?.animated),
              count: Number(item?.count || 0),
              token: String(item?.token || '').trim() || null
            });
          }

          const persistedMappings = Array.isArray(persisted?.sourceToAppEmojiPairs)
            ? persisted.sourceToAppEmojiPairs
            : [];
          for (const pair of persistedMappings) {
            if (!Array.isArray(pair) || pair.length < 2) {
              continue;
            }
            const sourceId = String(pair[0] || '').trim();
            const emojiId = String(pair[1] || '').trim();
            if (!sourceId || !emojiId || !appEmojiById.has(emojiId)) {
              continue;
            }
            sourceToAppEmojiId.set(sourceId, emojiId);
          }

          const recoveredMappings = recoverMappingsFromPersistedHints(persisted);
          if (recoveredMappings > 0) {
            logger.info(`recovered ${recoveredMappings} source/app mappings from stored app emoji names.`);
          }
        } catch (error) {
          globalErrors.push(`Application emoji sync state restore failed: ${error.message}`);
        }

        persistedStateHydrated = true;
        schedulePersistSyncState();
      }
      initialized = true;
    } catch (error) {
      failedInit = true;
      globalErrors.push(`Application emoji init failed: ${error.message}`);
    }
  };

  const deleteApplicationEmoji = async (emojiId) => {
    const normalizedId = String(emojiId || '').trim();
    if (!normalizedId || !appEmojiById.has(normalizedId)) {
      return;
    }
    if (shouldAbortSync()) {
      return;
    }

    if (botToken) {
      const route = Routes.applicationEmoji(applicationId, normalizedId);

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        if (shouldAbortSync()) {
          return;
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), emojiDeleteTimeoutMs);
        try {
          const response = await fetch(`${directApiBase}${route}`, {
            method: 'DELETE',
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json'
            },
            signal: controller.signal
          });

          if (response.status === 204 || response.status === 404) {
            break;
          }

          let payload = null;
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }

          if (response.status === 429 && attempt < 4) {
            if (typeof requestPacer?.markRateLimit === 'function') {
              requestPacer.markRateLimit();
            }
            const retryAfterMs = Helper.parseRetryAfterMs({
              data: payload,
              headers: {
                'retry-after': response.headers.get('retry-after')
              }
            }) ?? 1500;
            await sleep(retryAfterMs);
            continue;
          }

          throw new Error(`Application emoji delete failed with HTTP ${response.status}`);
        } catch (error) {
          if (error?.name === 'AbortError' && attempt < 4) {
            await sleep(1000 * attempt);
            continue;
          }

          if (attempt >= 4) {
            throw error;
          }
        } finally {
          clearTimeout(timeout);
        }
      }
    } else {
      await executeWithRateLimitRetry(
        () => client.rest.delete(Routes.applicationEmoji(applicationId, normalizedId)),
        requestPacer,
        emojiSyncScanOptions
      );
    }

    const existing = appEmojiById.get(normalizedId);
    appEmojiById.delete(normalizedId);
    if (existing?.name) {
      appEmojiByName.delete(existing.name);
    }

    for (const [sourceId, mappedEmojiId] of sourceToAppEmojiId.entries()) {
      if (String(mappedEmojiId) === normalizedId) {
        sourceToAppEmojiId.delete(sourceId);
      }
    }

    schedulePersistSyncState();
  };

  const renameApplicationEmoji = async (emoji, desiredName) => {
    if (!emoji?.id || !desiredName || emoji.name === desiredName) {
      return emoji;
    }
    if (shouldAbortSync()) {
      return emoji;
    }

    const updated = await executeWithRateLimitRetry(
      () => client.rest.patch(Routes.applicationEmoji(applicationId, emoji.id), {
        body: {
          name: desiredName
        }
      }),
      requestPacer,
      emojiSyncScanOptions
    );

    const normalizedId = String(updated.id || emoji.id);
    if (emoji?.name) {
      appEmojiByName.delete(emoji.name);
    }
    appEmojiById.set(normalizedId, updated);
    appEmojiByName.set(String(updated.name || ''), updated);
    schedulePersistSyncState();
    return updated;
  };

  const ensureApplicationEmojiForSource = async (desired) => {
    if (shouldAbortSync()) {
      throw makeCapacityPendingError('Application emoji sync cancelled.');
    }
    const sourceId = String(desired.sourceId || '').trim();
    const desiredName = String(desired.desiredName || '').trim();
    if (!sourceId || !desiredName) {
      throw new Error('Invalid emoji source descriptor.');
    }

    const mappedId = sourceToAppEmojiId.get(sourceId);
    if (mappedId && appEmojiById.has(String(mappedId))) {
      const mapped = appEmojiById.get(String(mappedId));
      const existingByName = appEmojiByName.get(desiredName);
      if (existingByName && String(existingByName.id) !== String(mapped.id)) {
        await deleteApplicationEmoji(mapped.id);
        sourceToAppEmojiId.set(sourceId, String(existingByName.id));
        schedulePersistSyncState();
        return existingByName;
      }

      const renamed = await renameApplicationEmoji(mapped, desiredName);
      sourceToAppEmojiId.set(sourceId, String(renamed.id));
      return renamed;
    }

    const existingByName = appEmojiByName.get(desiredName);
    if (existingByName) {
      sourceToAppEmojiId.set(sourceId, String(existingByName.id));
      schedulePersistSyncState();
      return existingByName;
    }

    const preferredOrder = desired.animated
      ? ['gif', 'webp', 'png']
      : ['webp', 'png', 'gif'];

    let imageData = null;
    let lastImageError = null;
    for (const extension of preferredOrder) {
      if (shouldAbortSync()) {
        throw makeCapacityPendingError('Application emoji sync cancelled.');
      }
      const sourceUrl = `https://cdn.discordapp.com/emojis/${sourceId}.${extension}?size=128&quality=lossless`;
      try {
        imageData = await fetchImageAsDataUri(sourceUrl);
        break;
      } catch (error) {
        lastImageError = error;
      }
    }

    if (!imageData) {
      throw new Error(`Failed to fetch source image for emoji ${sourceId}: ${lastImageError?.message || 'unknown error'}`);
    }

    await enforceLiveCapacityForCreate(desired);

    const created = await executeWithRateLimitRetry(
      () => client.rest.post(Routes.applicationEmojis(applicationId), {
        body: {
          name: desiredName,
          image: imageData
        }
      }),
      requestPacer,
      emojiSyncScanOptions
    );

    appEmojiById.set(String(created.id), created);
    appEmojiByName.set(String(created.name || ''), created);
    sourceToAppEmojiId.set(sourceId, String(created.id));
    schedulePersistSyncState();
    return created;
  };

  const chooseEvictionCandidate = (desiredBySource = new Map()) => {
    const candidates = [];

    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      if (desiredBySource.has(sourceId)) {
        continue;
      }

      if (queuedDeleteIds.has(String(emojiId))) {
        continue;
      }

      if (!appEmojiById.has(String(emojiId))) {
        continue;
      }

      candidates.push({
        sourceId,
        emojiId: String(emojiId),
        count: Number(desiredBySource.get(sourceId)?.count || 0)
      });
    }

    if (!candidates.length) {
      const mappedIds = new Set([...sourceToAppEmojiId.values()].map((id) => String(id)));
      for (const emoji of appEmojiById.values()) {
        const emojiId = String(emoji?.id || '').trim();
        if (!emojiId || mappedIds.has(emojiId) || queuedDeleteIds.has(emojiId)) {
          continue;
        }

        candidates.push({
          sourceId: '',
          emojiId,
          count: -1
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.count !== b.count) {
        return a.count - b.count;
      }
      return String(a.emojiId).localeCompare(String(b.emojiId));
    });

    return candidates[0] || null;
  };

  const compactDeleteQueue = () => {
    queuedDeleteOrder = queuedDeleteOrder.filter((emojiId) => {
      const normalizedId = String(emojiId || '').trim();
      if (!normalizedId) {
        return false;
      }

      if (!queuedDeleteIds.has(normalizedId)) {
        return false;
      }

      if (!appEmojiById.has(normalizedId)) {
        queuedDeleteIds.delete(normalizedId);
        return false;
      }

      return true;
    });
  };

  const enqueueDeleteEmoji = (emojiId) => {
    const normalizedId = String(emojiId || '').trim();
    if (queuedDeleteOrder.length >= maxQueuedDeleteBacklog) {
      return false;
    }
    if (!normalizedId || !appEmojiById.has(normalizedId) || queuedDeleteIds.has(normalizedId)) {
      return false;
    }

    queuedDeleteIds.add(normalizedId);
    queuedDeleteOrder.push(normalizedId);
    schedulePersistSyncState();
    return true;
  };

  const unqueueDesiredEmojis = (desiredBySource = new Map()) => {
    let removed = 0;
    for (const sourceId of desiredBySource.keys()) {
      if (isServerEmojiAvailable(sourceId)) {
        continue;
      }

      const mappedEmojiId = String(sourceToAppEmojiId.get(String(sourceId)) || '').trim();
      if (!mappedEmojiId || !queuedDeleteIds.has(mappedEmojiId)) {
        continue;
      }

      queuedDeleteIds.delete(mappedEmojiId);
      removed += 1;
    }

    if (removed > 0) {
      compactDeleteQueue();
      schedulePersistSyncState();
      logger.info(`reclaimed ${removed} queued deletions because emojis returned to top coverage.`);
    }

    return removed;
  };

  const syncDeferredCreatesWithDesired = (desiredBySource = new Map()) => {
    let cancelled = 0;
    for (const sourceId of [...deferredCreatesBySource.keys()]) {
      if (desiredBySource.has(sourceId)) {
        continue;
      }

      deferredCreatesBySource.delete(sourceId);
      cancelled += 1;
    }

    if (cancelled > 0) {
      schedulePersistSyncState();
      logger.info(`cancelled ${cancelled} deferred creates that are no longer top-relevant.`);
    }

    for (const [sourceId, desired] of desiredBySource.entries()) {
      deferredCreatesBySource.set(sourceId, desired);
    }
    schedulePersistSyncState();
  };

  const dropDeferredCreateIfSatisfied = (desired) => {
    const desiredSourceId = String(desired?.sourceId || '').trim();
    if (!desiredSourceId) {
      return;
    }

    deferredCreatesBySource.delete(desiredSourceId);
    schedulePersistSyncState();
  };

  const queueServerAvailableSourceDeletes = (desiredBySource = new Map()) => {
    let queued = 0;

    for (const [sourceId, emojiId] of sourceToAppEmojiId.entries()) {
      const normalizedSourceId = String(sourceId || '').trim();
      const normalizedEmojiId = String(emojiId || '').trim();
      if (!normalizedSourceId || !normalizedEmojiId) {
        continue;
      }

      if (!isServerEmojiAvailable(normalizedSourceId)) {
        continue;
      }

      if (enqueueDeleteEmoji(normalizedEmojiId)) {
        queued += 1;
      }

      if (desiredBySource.has(normalizedSourceId)) {
        const desired = desiredBySource.get(normalizedSourceId);
        if (desired) {
          dropDeferredCreateIfSatisfied(desired);
        }
      } else {
        deferredCreatesBySource.delete(normalizedSourceId);
      }
    }

    if (queued > 0) {
      logger.info(`queued ${queued} app emoji deletions because source emojis are server-available.`);
      schedulePersistSyncState();
    }

    return queued;
  };

  const queueEvictionsForCapacity = async (desiredBySource = new Map(), requiredFreeSlots = 0) => {
    const targetMax = Math.max(0, maxManagedEmojisWithBuffer - Math.max(0, Number(requiredFreeSlots || 0)));
    unqueueDesiredEmojis(desiredBySource);
    compactDeleteQueue();

    while ((appEmojiById.size - queuedDeleteIds.size) > targetMax) {
      if (queuedDeleteOrder.length >= maxQueuedDeleteBacklog) {
        queuedDeletePressureEvents += 1;
        if (queuedDeletePressureEvents <= 5 || queuedDeletePressureEvents % 25 === 0) {
          logger.warn(
            `delete queue pressure: queued=${queuedDeleteOrder.length}/${maxQueuedDeleteBacklog} ` +
            `live=${appEmojiById.size} target=${maxManagedEmojisWithBuffer}`
          );
        }
        break;
      }

      const victim = chooseEvictionCandidate(desiredBySource);
      if (!victim) {
        break;
      }

      const queued = enqueueDeleteEmoji(victim.emojiId);
      if (!queued) {
        break;
      }
    }
  };

  const flushDeferredCreateCapacityLog = ({ force = false } = {}) => {
    if (deferredCreateCapacityLogState.totalEvents <= 0) {
      return;
    }

    const now = Date.now();
    if (!force && deferredCreateCapacityLogState.lastFlushedAtMs > 0) {
      const elapsedSinceLastFlushMs = now - deferredCreateCapacityLogState.lastFlushedAtMs;
      if (elapsedSinceLastFlushMs < deferredCreateLogIntervalMs) {
        return;
      }
    }

    const reasonText = deferredCreateCapacityLogState.lastReason.includes('capacity')
      ? ' app-storage-full'
      : '';

    logger.info(
      `pending uploads waiting: ${deferredCreatesBySource.size}; ` +
      `delete queue: ${queuedDeleteOrder.length}; app emojis: ${appEmojiById.size}/${maxManagedEmojisWithBuffer}${reasonText}`
    );

    deferredCreateCapacityLogState.startedAtMs = 0;
    deferredCreateCapacityLogState.totalEvents = 0;
    deferredCreateCapacityLogState.bySource = new Map();
    deferredCreateCapacityLogState.lastReason = '';
    deferredCreateCapacityLogState.lastFlushedAtMs = now;
  };

  const noteDeferredCreateCapacityEvent = (sourceId, reason) => {
    const normalizedSourceId = String(sourceId || '').trim() || 'unknown';
    const normalizedReason = String(reason || '').trim();
    const now = Date.now();

    if (deferredCreateCapacityLogState.totalEvents <= 0) {
      deferredCreateCapacityLogState.startedAtMs = now;
    }

    if (!deferredCreateCapacityLogState.bySource.has(normalizedSourceId)) {
      deferredCreateCapacityLogState.bySource.set(normalizedSourceId, 1);
      deferredCreateCapacityLogState.totalEvents += 1;
    }

    if (normalizedReason) {
      deferredCreateCapacityLogState.lastReason = normalizedReason;
    }

    flushDeferredCreateCapacityLog({ force: false });
  };

  const processQueuedDeletions = async ({ maxDeletes = 1, force = false } = {}) => {
    let processed = 0;
    compactDeleteQueue();

    while (processed < Math.max(1, Number(maxDeletes || 1)) && queuedDeleteOrder.length > 0) {
      if (shouldAbortSync()) {
        break;
      }
      const now = Date.now();
      if (!force && now < nextQueuedDeleteAtMs) {
        break;
      }

      const emojiId = String(queuedDeleteOrder.shift() || '').trim();
      if (!emojiId) {
        continue;
      }

      queuedDeleteIds.delete(emojiId);
      if (!appEmojiById.has(emojiId)) {
        continue;
      }

      try {
        await deleteApplicationEmoji(emojiId);
        processed += 1;
        nextQueuedDeleteAtMs = Date.now() + queuedDeleteIntervalMs;
        schedulePersistSyncState();
        logger.info(`drained delete queue: deleted=${emojiId} queue=${queuedDeleteOrder.length}`);
      } catch (error) {
        globalErrors.push(`Application emoji queued delete failed for ${emojiId}: ${error.message}`);
        enqueueDeleteEmoji(emojiId);
        nextQueuedDeleteAtMs = Date.now() + queuedDeleteIntervalMs;
        break;
      }

      compactDeleteQueue();
    }

    return processed;
  };

  const ensureCapacityForDesired = async (desiredBySource = new Map()) => {
    while (appEmojiById.size >= maxManagedEmojisWithBuffer) {
      if (shouldAbortSync()) {
        throw makeCapacityPendingError('Application emoji sync cancelled.');
      }
      const victim = chooseEvictionCandidate(desiredBySource);
      if (!victim) {
        throw new Error('Managed app emoji pool full and no evictable emoji outside current top pool.');
      }
      await deleteApplicationEmoji(victim.emojiId);
    }
  };

  const enforceLiveCapacityForCreate = async (desired) => {
    if (shouldAbortSync()) {
      throw makeCapacityPendingError('Application emoji sync cancelled.');
    }
    const desiredBySource = new Map();
    const desiredSourceId = String(desired?.sourceId || '').trim();
    if (desiredSourceId) {
      desiredBySource.set(desiredSourceId, desired);
    }

    await refreshApplicationEmojiIndex();
    await queueEvictionsForCapacity(desiredBySource, 1);
    await processQueuedDeletions({ maxDeletes: 1, force: false });
    await refreshApplicationEmojiIndex();

    if (appEmojiById.size >= maxManagedEmojisWithBuffer) {
      throw makeCapacityPendingError(
        `Managed app emoji pool is at capacity (${appEmojiById.size}/${maxManagedEmojisWithBuffer}); waiting for queued deletions (${queuedDeleteOrder.length}).`
      );
    }
  };

  const buildDesiredPool = (entries = []) => {
    const bySourceId = new Map();

    for (const entry of entries) {
      const parsed = EmojiTokenService.parseCustomEmojiToken(entry?.emoji);
      if (!parsed?.id) {
        continue;
      }

      const sourceId = String(parsed.id);
      const current = bySourceId.get(sourceId);
      const next = {
        sourceId,
        sourceName: parsed.name,
        desiredName: EmojiTokenService.makeApplicationEmojiName(parsed),
        animated: Boolean(parsed.animated),
        count: Number(entry?.count || 0),
        token: entry?.emoji || null
      };

      if (!current || next.count > current.count) {
        bySourceId.set(sourceId, next);
      }
    }

    return [...bySourceId.values()]
      .sort((a, b) => {
        if (b.count !== a.count) {
          return b.count - a.count;
        }
        return a.sourceId.localeCompare(b.sourceId);
      })
      .slice(0, maxManagedEmojis);
  };

  const reconcileDesiredPool = async (topPoolEntries = []) => {
    if (shouldAbortSync()) {
      return new Map();
    }
    await refreshServerEmojiIndex({ force: false });
    const desiredPool = buildDesiredPool(topPoolEntries);
    const desiredBySource = new Map(desiredPool.map((item) => [item.sourceId, item]));
    syncDeferredCreatesWithDesired(desiredBySource);
    queueServerAvailableSourceDeletes(desiredBySource);

    const deferredFirst = [];
    const freshSecond = [];
    for (const desired of desiredPool) {
      const sourceId = String(desired?.sourceId || '').trim();
      if (sourceId && deferredCreatesBySource.has(sourceId)) {
        deferredFirst.push(desired);
      } else {
        freshSecond.push(desired);
      }
    }
    const processingOrder = [...deferredFirst, ...freshSecond];

    await queueEvictionsForCapacity(desiredBySource, 0);
    await processQueuedDeletions({ maxDeletes: 1, force: false });

    for (const desired of processingOrder) {
      if (shouldAbortSync()) {
        break;
      }
      try {
        const desiredSourceId = String(desired?.sourceId || '').trim();
        if (isServerEmojiAvailable(desiredSourceId)) {
          const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
          if (mappedId) {
            enqueueDeleteEmoji(mappedId);
          }
          dropDeferredCreateIfSatisfied(desired);
          continue;
        }

        const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
        const alreadyMapped = Boolean(mappedId && appEmojiById.has(mappedId));
        const alreadyNamed = Boolean(appEmojiByName.has(String(desired?.desiredName || '')));
        if (alreadyMapped || alreadyNamed) {
          dropDeferredCreateIfSatisfied(desired);
        }

        await ensureApplicationEmojiForSource(desired);
        dropDeferredCreateIfSatisfied(desired);
      } catch (error) {
        if (String(error?.code || '') === 'APP_EMOJI_CAPACITY_PENDING') {
          deferredCreatesBySource.set(String(desired?.sourceId || ''), desired);
          schedulePersistSyncState();
          noteDeferredCreateCapacityEvent(desired?.sourceId, error?.message);
          continue;
        }
        deferredCreatesBySource.delete(String(desired?.sourceId || ''));
        schedulePersistSyncState();
        globalErrors.push(`Application emoji sync failed for ${desired.token || desired.sourceId}: ${error.message}`);
      }
    }

    await queueEvictionsForCapacity(desiredBySource, 0);
    await processQueuedDeletions({ maxDeletes: 1, force: false });

    return desiredBySource;
  };

  const deleteAllApplicationEmojis = async () => {
    const existing = [...appEmojiById.values()];
    for (const emoji of existing) {
      try {
        await deleteApplicationEmoji(emoji.id);
      } catch (error) {
        globalErrors.push(`Application emoji purge failed for ${emoji?.name || emoji?.id}: ${error.message}`);
      }
    }

    appEmojiByName = new Map();
    appEmojiById = new Map();
    sourceToAppEmojiId = new Map();
    queuedDeleteIds.clear();
    queuedDeleteOrder = [];
    nextQueuedDeleteAtMs = 0;
    deferredCreatesBySource.clear();
    schedulePersistSyncState();
  };

  return {
    async resolve(entries = [], options = {}) {
      if (shouldAbortSync()) {
        return entries;
      }
      await init();
      if (!initialized || failedInit) {
        return entries;
      }
      if (shouldAbortSync()) {
        return entries;
      }

      try {
        await refreshApplicationEmojiIndex();
        await refreshServerEmojiIndex({ force: false });
        queueServerAvailableSourceDeletes();
        compactDeleteQueue();
        logger.info(
          `live app emoji count: ${appEmojiById.size}/${maxManagedEmojis} ` +
          `(buffer-max=${maxManagedEmojisWithBuffer}) queued-deletes=${queuedDeleteOrder.length}/${maxQueuedDeleteBacklog} ` +
          `queue-pressure-events=${queuedDeletePressureEvents} deferred-creates=${deferredCreatesBySource.size}`
        );
      } catch (error) {
        globalErrors.push(`Application emoji pre-sync refresh failed: ${error.message}`);
        return entries;
      }

      const topPoolEntries = Array.isArray(options.topPoolEntries) ? options.topPoolEntries : entries;
      const forceReconcile = Boolean(options.forceReconcile);
      const signature = `${buildTopEmojiSignature(entries)}||pool:${buildTopEmojiSignature(topPoolEntries)}`;
      if (!forceReconcile && signature === lastSignature && lastResolved.length) {
        return lastResolved;
      }

      const desiredBySource = await reconcileDesiredPool(topPoolEntries);
      if (shouldAbortSync()) {
        return entries;
      }

      const resolved = [];

      for (const entry of entries) {
        if (shouldAbortSync()) {
          return entries;
        }
        const parsed = EmojiTokenService.parseCustomEmojiToken(entry.emoji);
        if (!parsed) {
          resolved.push(entry);
          continue;
        }

        if (isServerEmojiAvailable(parsed.id)) {
          const nativeToken = getServerAvailableEmojiDisplay(parsed.id, parsed.name, parsed.animated) || entry.emoji;
          resolved.push({
            ...entry,
            display: nativeToken,
            status: 'server-emoji-available',
            postable: true,
            applicationEmojiId: null,
            applicationEmojiName: null,
            applicationEmojiAnimated: null
          });
          continue;
        }

        try {
          const sourceId = String(parsed.id || '');
          const desired = desiredBySource.get(sourceId) || {
            sourceId,
            sourceName: parsed.name,
            desiredName: EmojiTokenService.makeApplicationEmojiName(parsed),
            animated: Boolean(parsed.animated),
            count: Number(entry?.count || 0),
            token: entry.emoji
          };

          const appEmoji = await ensureApplicationEmojiForSource(desired);
          const token = appEmoji.animated
            ? `<a:${appEmoji.name}:${appEmoji.id}>`
            : `<:${appEmoji.name}:${appEmoji.id}>`;

          resolved.push({
            ...entry,
            display: token,
            status: 'application-synced',
            postable: true,
            applicationEmojiId: appEmoji.id,
            applicationEmojiName: appEmoji.name,
            applicationEmojiAnimated: Boolean(appEmoji.animated)
          });
        } catch (error) {
          const fallbackAppEmoji = findExistingAppEmojiBySourceSuffix(parsed?.id, parsed?.animated);
          const fallbackToken = buildTokenFromAppEmoji(fallbackAppEmoji);
          if (fallbackToken) {
            const fallbackSourceId = String(parsed?.id || '').trim();
            if (fallbackSourceId) {
              sourceToAppEmojiId.set(fallbackSourceId, String(fallbackAppEmoji.id));
              schedulePersistSyncState();
            }
            resolved.push({
              ...entry,
              display: fallbackToken,
              status: 'application-synced-fallback-suffix',
              postable: true,
              applicationEmojiId: fallbackAppEmoji.id,
              applicationEmojiName: fallbackAppEmoji.name,
              applicationEmojiAnimated: Boolean(fallbackAppEmoji.animated)
            });
            continue;
          }

          globalErrors.push(`Application emoji sync failed for ${entry.emoji}: ${error.message}`);
          resolved.push(entry);
        }
      }

      lastSignature = signature;
      lastResolved = resolved;
      flushDeferredCreateCapacityLog({ force: false });
      schedulePersistSyncState();
      return resolved;
    },
    async rebuildFromEntries(entries = []) {
      if (shouldAbortSync()) {
        return { applied: false, reason: 'cancelled', rebuiltCount: 0 };
      }
      await init();
      if (!initialized || failedInit) {
        return { applied: false, reason: 'init-failed', rebuiltCount: 0 };
      }

      await deleteAllApplicationEmojis();
      await reconcileDesiredPool(entries);
      lastSignature = null;
      lastResolved = [];

      return {
        applied: true,
        rebuiltCount: appEmojiById.size,
        seedCount: Array.isArray(entries) ? entries.length : 0
      };
    },
    async clearStorage() {
      if (shouldAbortSync()) {
        return { deleted: 0, remaining: appEmojiById.size };
      }
      await init();
      if (!initialized || failedInit) {
        return { applied: false, reason: 'init-failed', clearedCount: 0 };
      }

      const before = appEmojiById.size;
      await deleteAllApplicationEmojis();
      lastSignature = null;
      lastResolved = [];

      return {
        applied: true,
        clearedCount: before
      };
    },
    async drainPending(options = {}) {
      await init();
      if (!initialized || failedInit) {
        return {
          applied: false,
          reason: 'init-failed',
          passes: 0,
          created: 0,
          deleted: 0,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      }

      const desiredPoolEntries = Array.isArray(options?.desiredPoolEntries)
        ? options.desiredPoolEntries
        : [];
      const maxPasses = Math.max(1, Number(options?.maxPasses || 250));
      const maxDurationMs = Math.max(5_000, Number(options?.maxDurationMs || 5 * 60_000));
      const forceDelete = Boolean(options?.forceDelete);
      const startedAtMs = Date.now();

      let created = 0;
      let deleted = 0;
      let passes = 0;

      const desiredBySource = new Map(buildDesiredPool(desiredPoolEntries).map((item) => [item.sourceId, item]));
      if (desiredBySource.size > 0) {
        syncDeferredCreatesWithDesired(desiredBySource);
      }

      while (passes < maxPasses && (Date.now() - startedAtMs) < maxDurationMs) {
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }

        passes += 1;
        await refreshApplicationEmojiIndex();
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }
        await refreshServerEmojiIndex({ force: false });
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }
        queueServerAvailableSourceDeletes(desiredBySource);

        await queueEvictionsForCapacity(desiredBySource, 0);
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }
        deleted += await processQueuedDeletions({ maxDeletes: 1, force: forceDelete });
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }

        let passCreated = 0;
        for (const desired of [...deferredCreatesBySource.values()]) {
          if (shouldAbortSync()) {
            await persistSyncStateNow();
            return {
              applied: false,
              reason: 'cancelled',
              passes,
              created,
              deleted,
              remainingDeferredCreates: deferredCreatesBySource.size,
              remainingQueuedDeletes: queuedDeleteOrder.length
            };
          }

          const desiredSourceId = String(desired?.sourceId || '').trim();
          if (desiredSourceId && isServerEmojiAvailable(desiredSourceId)) {
            const mappedId = String(sourceToAppEmojiId.get(desiredSourceId) || '').trim();
            if (mappedId) {
              enqueueDeleteEmoji(mappedId);
            }
            dropDeferredCreateIfSatisfied(desired);
            continue;
          }

          try {
            await ensureApplicationEmojiForSource(desired);
            if (shouldAbortSync()) {
              await persistSyncStateNow();
              return {
                applied: false,
                reason: 'cancelled',
                passes,
                created,
                deleted,
                remainingDeferredCreates: deferredCreatesBySource.size,
                remainingQueuedDeletes: queuedDeleteOrder.length
              };
            }
            dropDeferredCreateIfSatisfied(desired);
            passCreated += 1;
          } catch (error) {
            if (String(error?.code || '') === 'APP_EMOJI_CAPACITY_PENDING') {
              noteDeferredCreateCapacityEvent(desired?.sourceId, error?.message);
              continue;
            }

            deferredCreatesBySource.delete(String(desired?.sourceId || ''));
            schedulePersistSyncState();
            globalErrors.push(`Application emoji deferred create failed for ${desired?.token || desired?.sourceId}: ${error.message}`);
          }
        }
        created += passCreated;

        await queueEvictionsForCapacity(desiredBySource, 0);
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }
        deleted += await processQueuedDeletions({ maxDeletes: 1, force: forceDelete });
        if (shouldAbortSync()) {
          await persistSyncStateNow();
          return {
            applied: false,
            reason: 'cancelled',
            passes,
            created,
            deleted,
            remainingDeferredCreates: deferredCreatesBySource.size,
            remainingQueuedDeletes: queuedDeleteOrder.length
          };
        }
        flushDeferredCreateCapacityLog({ force: false });
        schedulePersistSyncState();

        const pendingCreates = deferredCreatesBySource.size;
        const pendingDeletes = queuedDeleteOrder.length;
        if (pendingCreates <= 0 && pendingDeletes <= 0) {
          break;
        }

        if (passCreated <= 0 && pendingDeletes <= 0) {
          break;
        }
      }

      await persistSyncStateNow();
      return {
        applied: true,
        reason: 'completed',
        passes,
        created,
        deleted,
        remainingDeferredCreates: deferredCreatesBySource.size,
        remainingQueuedDeletes: queuedDeleteOrder.length
      };
    },
    async persistQueueState() {
      try {
        await persistSyncStateNow();
        return {
          applied: true,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      } catch (error) {
        globalErrors.push(`Application emoji sync state persistence failed: ${error.message}`);
        return {
          applied: false,
          reason: error.message,
          remainingDeferredCreates: deferredCreatesBySource.size,
          remainingQueuedDeletes: queuedDeleteOrder.length
        };
      }
    }
  };
}

module.exports = {
  createApplicationEmojiSyncer
};
