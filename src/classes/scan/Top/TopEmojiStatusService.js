const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/top-emoji' });

function createTopEmojiStatusService(context = {}) {
  const {
    fs,
    path,
    config,
    runningStats,
    client,
    guild,
    statusReporter,
    applicationEmojiSyncer,
    readTopEmojiSeedFromOutput,
    resolveTopEmojiEntries,
    getTopEmojis,
    parseCustomEmojiToken,
    normalizeEmojiLookupName,
    resolvePreferredTopEmojiDisplay,
    getStatusTopEmojiLimit,
    readTopAmounts,
    readTopCustomEmojiOnly,
    sleep,
    writeTopSnapshots
  } = context;

  const oneTimeEmojiRebuildMarker = path.join(path.dirname(config.outputPath), '.emoji-rebuild-once');
  let cachedStatusTopEmojiEntries = getTopEmojis(runningStats, getStatusTopEmojiLimit(20));
  let cachedStatusTopEmojiResolvedViaAppSync = false;
  let lastStatusTopEmojiAppSyncAt = 0;
  let statusTopEmojiUpdateTick = 0;
  const statusTopEmojiAppSyncIntervalMs = Math.max(
    5_000,
    Number(config.statusTopEmojiAppSyncIntervalMs || 20_000)
  );
  const statusTopEmojiResolveEveryUpdates = Math.max(
    1,
    Math.floor(Number(config.statusTopEmojiResolveEveryUpdates || 2))
  );

  const buildVisibleTopEmojiSignature = () => {
    const dynamicTopEmojiAmount = Math.max(1, Number(readTopAmounts().emoji || 0));
    const statusTopEmojiLimit = getStatusTopEmojiLimit(20);
    const customEmojiOnly = readTopCustomEmojiOnly();
    const rawTopEntries = getTopEmojis(runningStats, statusTopEmojiLimit);
    const visibleEntries = (customEmojiOnly
      ? rawTopEntries.filter((entry) => Boolean(entry?.isCustom))
      : rawTopEntries)
      .slice(0, dynamicTopEmojiAmount);

    const entrySignature = visibleEntries
      .map((entry) => `${String(entry?.emoji || '')}:${Number(entry?.count || 0)}`)
      .join('|');

    return `${statusTopEmojiLimit}|${dynamicTopEmojiAmount}|${customEmojiOnly ? 1 : 0}|${entrySignature}`;
  };

  let cachedStatusTopEmojiSignature = buildVisibleTopEmojiSignature();

  const runOneTimeEmojiRebuildIfRequested = async () => {
    let shouldRunOneTimeEmojiRebuild = false;
    try {
      await fs.access(oneTimeEmojiRebuildMarker);
      shouldRunOneTimeEmojiRebuild = true;
    } catch {
      shouldRunOneTimeEmojiRebuild = false;
    }

    if (!shouldRunOneTimeEmojiRebuild) {
      return;
    }

    const seedEntries = await readTopEmojiSeedFromOutput(config.outputPath, 100);
    logger.info(`emoji-rebuild one-time rebuild requested. Purging app emojis and reseeding from ${seedEntries.length} prior top-emoji entries.`);
    const rebuildResult = await applicationEmojiSyncer.rebuildFromEntries(seedEntries);
    if (rebuildResult?.applied) {
      logger.info(`emoji-rebuild one-time rebuild completed. Managed app emojis now: ${rebuildResult.rebuiltCount}.`);
      try {
        await fs.unlink(oneTimeEmojiRebuildMarker);
        logger.info('emoji-rebuild marker removed; rebuild will not run on subsequent restarts.');
      } catch (error) {
        logger.warn(`emoji-rebuild succeeded but failed to remove marker: ${error.message}`);
      }
    } else {
      logger.warn('emoji-rebuild could not run successfully; marker retained for next restart.');
    }
  };

  const prepareTopEmojiEntries = async (options = {}) => {
    const limit = Math.max(1, Math.min(100, Number(options.limit || getStatusTopEmojiLimit(20))));
    const skipApplicationSync = Boolean(options.skipApplicationSync);
    const emojiResolveTimeoutMs = Math.max(1_500, Number(config.historyTopEmojiResolveTimeoutMs || 4_000));
    const resolvedTop20 = resolveTopEmojiEntries(runningStats, {
      client,
      guildId: guild.id,
      canUseExternalEmojis: statusReporter.canUseExternalEmojis,
      limit
    });
    if (skipApplicationSync) {
      return resolvedTop20;
    }
    const topPoolEntries = getTopEmojis(runningStats, Math.max(1, Number(config.appEmojiPoolLimit || 100)));
    const syncTimedOut = Symbol('emojiResolveTimeout');
    const syncOutcome = await Promise.race([
      applicationEmojiSyncer.resolve(resolvedTop20, {
        topPoolEntries,
        forceReconcile: Boolean(options.forceReconcile)
      }),
      sleep(emojiResolveTimeoutMs).then(() => syncTimedOut)
    ]);

    if (syncOutcome === syncTimedOut) {
      throw new Error(`Top emoji resolve timed out after ${emojiResolveTimeoutMs}ms`);
    }

    return syncOutcome;
  };

  const getCachedStatusTopEmojiEntries = async (options = {}) => {
    const force = Boolean(options.force);
    const nextSignature = buildVisibleTopEmojiSignature();
    const resolveApplicationSync = Boolean(options.resolveApplicationSync || options.forceReconcile);
    const previousCachedEntries = Array.isArray(cachedStatusTopEmojiEntries)
      ? cachedStatusTopEmojiEntries
      : [];
    const previousResolvedViaAppSync = Boolean(cachedStatusTopEmojiResolvedViaAppSync);
    const canReuseCached = !force &&
      Array.isArray(cachedStatusTopEmojiEntries) &&
      cachedStatusTopEmojiSignature === nextSignature &&
      (!resolveApplicationSync || cachedStatusTopEmojiResolvedViaAppSync);
    if (canReuseCached) {
      return cachedStatusTopEmojiEntries;
    }

    try {
      const skipApplicationSync = !resolveApplicationSync;
      cachedStatusTopEmojiEntries = await prepareTopEmojiEntries({
        limit: options.limit,
        forceReconcile: options.forceReconcile,
        skipApplicationSync
      });
      cachedStatusTopEmojiResolvedViaAppSync = !skipApplicationSync;
      if (!skipApplicationSync) {
        lastStatusTopEmojiAppSyncAt = Date.now();
      }
    } catch {
      const freshBase = resolveTopEmojiEntries(runningStats, {
        limit: Math.max(1, Number(options.limit || getStatusTopEmojiLimit(20))),
        client,
        guildId: guild.id,
        canUseExternalEmojis: statusReporter.canUseExternalEmojis
      });

      if (previousCachedEntries.length > 0) {
        const previousByEmoji = new Map(
          previousCachedEntries.map((entry) => [String(entry?.emoji || ''), entry])
        );
        const previousByName = new Map();

        for (const previousEntry of previousCachedEntries) {
          const previousDisplayParsed = parseCustomEmojiToken(previousEntry?.display);
          const previousEmojiParsed = parseCustomEmojiToken(previousEntry?.emoji);
          const previousParsed = previousDisplayParsed || previousEmojiParsed;
          const previousName = normalizeEmojiLookupName(previousParsed?.name || previousEntry?.name);
          if (!previousName) {
            continue;
          }

          if (!previousByName.has(previousName)) {
            previousByName.set(previousName, []);
          }
          previousByName.get(previousName).push(previousEntry);
        }

        cachedStatusTopEmojiEntries = freshBase.map((entry) => {
          const previous = previousByEmoji.get(String(entry?.emoji || ''));
          if (previous) {
            const merged = {
              ...entry,
              status: previous?.status || entry?.status,
              postable: previous?.postable != null ? Boolean(previous.postable) : entry?.postable,
              applicationEmojiId: previous?.applicationEmojiId || entry?.applicationEmojiId,
              applicationEmojiName: previous?.applicationEmojiName || entry?.applicationEmojiName,
              applicationEmojiAnimated: previous?.applicationEmojiAnimated ?? entry?.applicationEmojiAnimated
            };

            return {
              ...merged,
              display: resolvePreferredTopEmojiDisplay(merged)
            };
          }

          const entryParsed = parseCustomEmojiToken(entry?.emoji) || parseCustomEmojiToken(entry?.display);
          const entryName = normalizeEmojiLookupName(entryParsed?.name || entry?.name);
          const nameCandidates = entryName ? (previousByName.get(entryName) || []) : [];

          if (nameCandidates.length > 0) {
            const preferAnimated = entryParsed ? Boolean(entryParsed.animated) : null;
            let chosen = nameCandidates[0];
            if (preferAnimated != null) {
              const animatedMatch = nameCandidates.find((candidate) => {
                const candidateParsed = parseCustomEmojiToken(candidate?.display) || parseCustomEmojiToken(candidate?.emoji);
                return candidateParsed ? Boolean(candidateParsed.animated) === preferAnimated : false;
              });
              if (animatedMatch) {
                chosen = animatedMatch;
              }
            }

            const merged = {
              ...entry,
              status: chosen?.status || entry?.status,
              postable: chosen?.postable != null ? Boolean(chosen.postable) : entry?.postable,
              applicationEmojiId: chosen?.applicationEmojiId || entry?.applicationEmojiId,
              applicationEmojiName: chosen?.applicationEmojiName || entry?.applicationEmojiName,
              applicationEmojiAnimated: chosen?.applicationEmojiAnimated ?? entry?.applicationEmojiAnimated
            };
            return {
              ...merged,
              display: resolvePreferredTopEmojiDisplay(merged)
            };
          }

          return {
            ...entry,
            display: resolvePreferredTopEmojiDisplay(entry)
          };
        });
        cachedStatusTopEmojiResolvedViaAppSync = previousResolvedViaAppSync;
      } else {
        cachedStatusTopEmojiEntries = freshBase;
        cachedStatusTopEmojiResolvedViaAppSync = false;
      }
    }
    cachedStatusTopEmojiSignature = nextSignature;
    return cachedStatusTopEmojiEntries;
  };

  const getStatusTopEmojiEntriesForStatusUpdate = async (options = {}) => {
    const now = Date.now();
    statusTopEmojiUpdateTick += 1;
    const reconcileByCadence = (statusTopEmojiUpdateTick % statusTopEmojiResolveEveryUpdates) === 0;
    const allowApplicationSync = options.allowApplicationSync !== false;
    const shouldResolveApplicationSync =
      allowApplicationSync && (
        Boolean(options.forceResolveApplicationSync) ||
        !cachedStatusTopEmojiResolvedViaAppSync ||
        ((now - lastStatusTopEmojiAppSyncAt) >= statusTopEmojiAppSyncIntervalMs && reconcileByCadence)
      );

    return getCachedStatusTopEmojiEntries({
      ...options,
      resolveApplicationSync: shouldResolveApplicationSync
    });
  };

  const registerControlCallbacks = () => {
    if (typeof config.onTopEmojiRefreshReady === 'function') {
      config.onTopEmojiRefreshReady(async (options = {}) => {
        const limit = Math.max(1, Math.min(100, Number(options.limit || getStatusTopEmojiLimit(20))));
        const ensureTopCoverageCount = Math.max(
          1,
          Math.min(limit, Number(options.ensureTopCoverageCount || limit))
        );
        const customOnly = options.customOnly !== false;
        const existingEntries = await getCachedStatusTopEmojiEntries({
          force: false,
          forceReconcile: false,
          resolveApplicationSync: false,
          limit
        });

        const coverageSlice = (Array.isArray(existingEntries) ? existingEntries : [])
          .filter((entry) => (customOnly ? Boolean(entry?.isCustom) : true))
          .slice(0, ensureTopCoverageCount);

        const missingCustomSync = coverageSlice.some((entry) => {
          if (!entry?.isCustom) {
            return false;
          }
          return String(entry?.status || '') !== 'application-synced';
        });

        const shouldForceReconcile = Boolean(options.forceReconcile) || missingCustomSync;

        await getCachedStatusTopEmojiEntries({
          force: shouldForceReconcile,
          forceReconcile: shouldForceReconcile,
          resolveApplicationSync: shouldForceReconcile,
          limit
        });
        await writeTopSnapshots(guild.id, true);
        return {
          ok: true,
          refreshedAt: new Date().toISOString(),
          limit,
          reconciled: shouldForceReconcile,
          coverageChecked: coverageSlice.length
        };
      });
    }

    if (typeof config.onEmojiStorageResetReady === 'function') {
      config.onEmojiStorageResetReady(async () => {
        return applicationEmojiSyncer.clearStorage();
      });
    }
  };

  return {
    runOneTimeEmojiRebuildIfRequested,
    getCachedStatusTopEmojiEntries,
    getStatusTopEmojiEntriesForStatusUpdate,
    registerControlCallbacks
  };
}

module.exports = {
  createTopEmojiStatusService
};
