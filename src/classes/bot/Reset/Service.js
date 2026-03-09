const fs = require('fs/promises');
const path = require('path');
const { Routes } = require('discord.js');
const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/reset' });

function createService(context = {}) {
  const {
    client,
    config,
    controlStore,
    flushLiveBuffer,
    clearBufferedLiveState,
    normalizeEmojiSyncState,
    readPersistedEmojiSyncState,
    writeStrictResetBaselineArtifacts,
    writeEmojiSyncState,
    emojiSyncFootprint,
    isValidSnowflake,
    getActiveScanPromise,
    setCancelRequested,
    getActiveEmojiStorageReset,
    getSlashCommandName
  } = context;

  const RESET_CONFIRM_EMOJI = '✅';
  const RESET_CANCEL_EMOJI = '❌';
  const RESET_CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;

  const scheduleMessageDeletion = (messageRef, delayMs) => {
    const target = messageRef;
    if (!target || typeof target.delete !== 'function') {
      return;
    }

    const waitMs = Math.max(250, Number(delayMs || 0));
    setTimeout(() => {
      void target.delete().catch(() => {
      });
    }, waitMs);
  };

  const addResetReactions = async (promptMessage) => {
    await promptMessage.react(RESET_CONFIRM_EMOJI);
    await promptMessage.react(RESET_CANCEL_EMOJI);
  };

  const waitForResetReaction = async (promptMessage, initiatorId) => {
    const filter = (reaction, user) => {
      if (!user || user.id !== initiatorId) {
        return false;
      }

      const emoji = reaction?.emoji?.name;
      return emoji === RESET_CONFIRM_EMOJI || emoji === RESET_CANCEL_EMOJI;
    };

    try {
      const collected = await promptMessage.awaitReactions({
        filter,
        max: 1,
        time: RESET_CONFIRM_TIMEOUT_MS,
        errors: ['time']
      });
      return collected.first() || null;
    } catch {
      return null;
    }
  };

  const clearApplicationEmojiStorageStandalone = async () => {
    const parseEmojiItems = (payload) => {
      if (Array.isArray(payload)) return payload;
      if (Array.isArray(payload?.items)) return payload.items;
      if (Array.isArray(payload?.emojis)) return payload.emojis;
      if (Array.isArray(payload?.data)) return payload.data;
      return [];
    };

    const resolveApplicationIdCandidates = async () => {
      const candidates = [];

      try {
        const me = await client.rest.get(Routes.oauth2CurrentApplication());
        const id = String(me?.id || '').trim();
        if (id) {
          candidates.push(id);
        }
      } catch {
      }

      try {
        await client.application?.fetch?.();
      } catch {
      }

      const fetchedAppId = String(client.application?.id || '').trim();
      if (fetchedAppId) {
        candidates.push(fetchedAppId);
      }

      const botUserId = String(client.user?.id || '').trim();
      if (botUserId) {
        candidates.push(botUserId);
      }

      const unique = [...new Set(candidates.filter(Boolean))];
      logger.info(`reset emoji candidate application ids: ${unique.join(', ') || '(none)'}`);
      return unique;
    };

    const applicationIds = await resolveApplicationIdCandidates();
    if (!applicationIds.length) {
      return { applied: false, reason: 'missing-application-id', clearedCount: 0 };
    }

    const clearForApplicationId = async (applicationId) => {
      const listRoute = Routes.applicationEmojis(applicationId);
      const restRequestTimeoutMs = 20_000;
      const fixedDeleteIntervalMs = 43_000;
      logger.info(`reset emoji begin clear for app=${applicationId} via ${listRoute}`);
      const startedAtMs = Date.now();
      let initialRemaining = null;
      let nextDeleteAllowedAtMs = Date.now();

      const discordApiBase = 'https://discord.com/api/v10';
      const botToken = String(config.token || '').trim();

      const httpCall = async (method, route, label) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), restRequestTimeoutMs);
        try {
          const response = await fetch(`${discordApiBase}${route}`, {
            method,
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json'
            },
            signal: controller.signal
          });

          if (response.status === 204) {
            return { status: 204, body: null, headers: response.headers };
          }

          const text = await response.text();
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }

          if (response.ok) {
            return { status: response.status, body: parsed, headers: response.headers };
          }

          const error = new Error(`${label} failed with HTTP ${response.status}`);
          error.status = response.status;
          error.httpStatus = response.status;
          error.data = parsed;
          error.headers = {
            'retry-after': response.headers.get('retry-after')
          };
          throw error;
        } catch (error) {
          if (error?.name === 'AbortError') {
            const timeoutError = new Error(`${label} timed out after ${restRequestTimeoutMs}ms`);
            timeoutError.code = '__REST_TIMEOUT__';
            throw timeoutError;
          }
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      };

      const fetchEmojiIdSet = async () => {
        const ids = new Set();
        let lastError = null;

        try {
          const response = await httpCall('GET', listRoute, `list application emojis (${applicationId})`);
          const items = parseEmojiItems(response?.body);
          logger.info(`reset emoji listed app=${applicationId} count=${items.length}`);
          for (const emoji of items) {
            const id = String(emoji?.id || '').trim();
            if (id) {
              ids.add(id);
            }
          }
        } catch (error) {
          logger.warn(`reset emoji list error app=${applicationId}: ${error.message}`);
          if (ids.size === 0) {
            lastError = error;
          }
        }

        if (ids.size === 0 && lastError) {
          throw lastError;
        }

        return ids;
      };

      const waitForDeleteSlot = async () => {
        const now = Date.now();
        if (now >= nextDeleteAllowedAtMs) {
          return;
        }

        const waitMs = nextDeleteAllowedAtMs - now;
        logger.info(`reset emoji fixed delete wait app=${applicationId} wait=${waitMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      };

      const deleteById = async (emojiId) => {
        const route = Routes.applicationEmoji(applicationId, emojiId);

        for (let attempt = 1; attempt <= 4; attempt += 1) {
          await waitForDeleteSlot();

          try {
            await httpCall('DELETE', route, `delete application emoji ${emojiId} (${applicationId})`);
            nextDeleteAllowedAtMs = Date.now() + fixedDeleteIntervalMs;
            logger.info(`reset emoji deleted app=${applicationId} emoji=${emojiId} attempt=${attempt}`);
            return true;
          } catch (error) {
            const status = Number(error?.status || error?.httpStatus || 0);
            const code = Number(error?.code || error?.rawError?.code || 0);

            if (code === 10014 || code === 10008 || status === 404) {
              nextDeleteAllowedAtMs = Date.now() + fixedDeleteIntervalMs;
              logger.info(`reset emoji already-gone app=${applicationId} emoji=${emojiId} code=${code || status}`);
              return true;
            }

            if (error?.code === '__REST_TIMEOUT__' && attempt < 4) {
              logger.warn(`reset emoji retry timeout app=${applicationId} emoji=${emojiId} attempt=${attempt}`);
              await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
              continue;
            }

            if (status === 429 && attempt < 4) {
              const retryAfterMs = Helper.parseRetryAfterMs(error) ?? 1500;
              logger.warn(`reset emoji retry 429 app=${applicationId} emoji=${emojiId} wait=${retryAfterMs}ms attempt=${attempt}`);
              await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
              continue;
            }

            if (attempt >= 4) {
              logger.error(`reset emoji delete failed app=${applicationId} emoji=${emojiId} status=${status} code=${code} message=${error.message}`);
              throw error;
            }
          }
        }

        return false;
      };

      const deletedIds = new Set();
      for (let pass = 1; pass <= 25; pass += 1) {
        let ids;
        try {
          ids = await fetchEmojiIdSet();
        } catch (error) {
          return { applied: false, reason: `list-failed:${applicationId}:${error.message}`, clearedCount: deletedIds.size, applicationId };
        }

        if (ids.size === 0) {
          logger.info(`reset emoji app=${applicationId} complete after pass ${pass}, deleted=${deletedIds.size}`);
          return { applied: true, clearedCount: deletedIds.size, passes: pass, applicationId };
        }

        if (initialRemaining == null) {
          initialRemaining = ids.size;
        }

        logger.info(`reset emoji app=${applicationId} pass ${pass} remaining=${ids.size} deleted=${deletedIds.size}`);

        for (const emojiId of ids.values()) {
          try {
            const ok = await deleteById(emojiId);
            if (ok) {
              deletedIds.add(emojiId);
              const elapsedSeconds = Math.max(1, Math.floor((Date.now() - startedAtMs) / 1000));
              const ratePerMinute = (deletedIds.size / elapsedSeconds) * 60;
              const remainingEstimate = Math.max(0, (initialRemaining || 0) - deletedIds.size);
              const etaSeconds = ratePerMinute > 0 ? Math.round((remainingEstimate / ratePerMinute) * 60) : null;
              const etaLabel = etaSeconds != null
                ? `${Math.floor(etaSeconds / 3600)}h ${Math.floor((etaSeconds % 3600) / 60)}m ${etaSeconds % 60}s`
                : 'unknown';

              logger.info(
                `reset emoji progress app=${applicationId} deleted=${deletedIds.size}/${initialRemaining || '?'} ` +
                `remaining~=${remainingEstimate} rate=${ratePerMinute.toFixed(2)}/min eta=${etaLabel}`
              );
            }
          } catch (error) {
            return { applied: false, reason: `delete-failed:${applicationId}:${emojiId}:${error.message}`, clearedCount: deletedIds.size, applicationId };
          }
        }
      }

      try {
        const finalIds = await fetchEmojiIdSet();
        logger.info(`reset emoji verification app=${applicationId} remaining=${finalIds.size}`);
        if (finalIds.size > 0) {
          return { applied: false, reason: `verification-failed:${applicationId}:${finalIds.size}-remaining`, clearedCount: deletedIds.size, applicationId };
        }
      } catch (error) {
        logger.warn(`reset emoji verification error app=${applicationId}: ${error.message}`);
        return { applied: false, reason: `verify-list-failed:${applicationId}:${error.message}`, clearedCount: deletedIds.size, applicationId };
      }

      return { applied: true, clearedCount: deletedIds.size, applicationId };
    };

    let totalCleared = 0;
    let appliedAny = false;
    const results = [];
    const authoritativeApplicationId = applicationIds[0] || null;

    for (const applicationId of applicationIds) {
      const result = await clearForApplicationId(applicationId);
      results.push(result);
      logger.info(
        `reset emoji app result id=${applicationId} applied=${Boolean(result?.applied)} cleared=${Number(result?.clearedCount || 0)} ` +
        `reason=${result?.reason || 'ok'}`
      );
      if (result?.applied) {
        appliedAny = true;
      }
      totalCleared += Math.max(0, Number(result?.clearedCount || 0));
    }

    const authoritativeResult = authoritativeApplicationId
      ? results.find((item) => String(item?.applicationId || '') === String(authoritativeApplicationId))
      : null;

    if (authoritativeApplicationId && !authoritativeResult?.applied) {
      const reason = String(authoritativeResult?.reason || 'unknown').trim() || 'unknown';
      return {
        applied: false,
        reason: `authoritative-app-not-cleared:${authoritativeApplicationId}:${reason}`,
        clearedCount: totalCleared,
        applicationIds,
        details: results
      };
    }

    if (!appliedAny) {
      const reason = results.map((item) => item?.reason).filter(Boolean).join(' | ') || 'unknown';
      return { applied: false, reason, clearedCount: totalCleared, applicationIds };
    }

    return { applied: true, clearedCount: totalCleared, applicationIds, details: results };
  };

  const resetEmojiStorage = async () => {
    let clearedEmojiStorage = null;
    const activeEmojiStorageReset = getActiveEmojiStorageReset();
    if (typeof activeEmojiStorageReset === 'function') {
      try {
        clearedEmojiStorage = await activeEmojiStorageReset();
      } catch (error) {
        logger.warn(`reset failed to clear application emoji storage via active scanner: ${error.message}`);
      }
    }

    if (!clearedEmojiStorage?.applied) {
      try {
        const fallbackClear = await clearApplicationEmojiStorageStandalone();
        if (fallbackClear?.applied || !clearedEmojiStorage) {
          clearedEmojiStorage = fallbackClear;
        }
      } catch (error) {
        logger.warn(`reset failed to clear application emoji storage via fallback API path: ${error.message}`);
      }
    }

    if (!clearedEmojiStorage?.applied) {
      const reason = String(clearedEmojiStorage?.reason || 'unknown').trim() || 'unknown';
      throw new Error(`Emoji reset failed (${reason}).`);
    }

    return clearedEmojiStorage;
  };

  const resetStoredScanData = async (options = {}) => {
    const includeEmojiStorage = Boolean(options.includeEmojiStorage);
    const preservedEmojiSync = includeEmojiStorage
      ? normalizeEmojiSyncState({})
      : await readPersistedEmojiSyncState(config.statePath, config.emojiSyncPath);
    await clearBufferedLiveState();

    let clearedEmojiStorage = null;
    if (includeEmojiStorage) {
      clearedEmojiStorage = await resetEmojiStorage();
    }

    const targets = [
      config.statePath,
      config.checkpointsPath,
      config.snapshotPath,
      config.emojiSyncPath,
      String(config.emojiSyncPath || '').replace(/emoji\.json$/i, 'emoji_sync.json'),
      config.messagesRootPath,
      config.outputPath,
      path.join(path.dirname(config.outputPath), 'top')
    ].filter(Boolean);
    const uniqueTargets = [...new Set(targets)];

    const result = {
      deleted: [],
      missing: [],
      failed: [],
      emojiStorage: clearedEmojiStorage
    };

    for (const targetPath of uniqueTargets) {
      try {
        await fs.rm(targetPath, { recursive: true, force: false });
        result.deleted.push(targetPath);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          result.missing.push(targetPath);
        } else {
          result.failed.push({ path: targetPath, error: error.message });
        }
      }
    }

    if (result.failed.length) {
      const detail = result.failed.map((item) => `${item.path} (${item.error})`).join('; ');
      throw new Error(`Reset failed for: ${detail}`);
    }

    await writeStrictResetBaselineArtifacts(config.statePath, config.checkpointsPath);
    await writeEmojiSyncState(config.emojiSyncPath, preservedEmojiSync);
    const verifyEmojiSync = await readPersistedEmojiSyncState(config.statePath, config.emojiSyncPath);
    const before = emojiSyncFootprint(preservedEmojiSync);
    const after = emojiSyncFootprint(verifyEmojiSync);
    const shouldHavePreserved = before.queuedDeletes > 0 || before.deferredCreates > 0 || before.mappings > 0;
    const preservationFailed = shouldHavePreserved && (after.queuedDeletes <= 0 && after.deferredCreates <= 0 && after.mappings <= 0);
    if (preservationFailed) {
      await writeStrictResetBaselineArtifacts(config.statePath, config.checkpointsPath);
      await writeEmojiSyncState(config.emojiSyncPath, preservedEmojiSync);
    }

    return result;
  };

  const postResetUpdaterNotice = async (statusTarget, fallbackChannelId, options = {}) => {
    const content = `Data has been reset, use ${getSlashCommandName()} run to start anew.`;
    const replaceExisting = Boolean(options.replaceExisting);
    const deleteOnly = Boolean(options.deleteOnly);

    if (replaceExisting && statusTarget?.channelId && statusTarget?.messageId) {
      try {
        const channel = await client.channels.fetch(statusTarget.channelId);
        if (channel?.isTextBased?.()) {
          const msg = await channel.messages.fetch(statusTarget.messageId);
          await msg.delete();
        }
      } catch {
      }
    }

    if (deleteOnly) {
      await controlStore.setStatusMessage(null, { scope: 'full' });
      await controlStore.setStatusMessage(null, { scope: 'single' });
      return { changed: true, mode: 'delete-only' };
    }

    if (!replaceExisting && statusTarget?.channelId && statusTarget?.messageId) {
      try {
        const channel = await client.channels.fetch(statusTarget.channelId);
        if (channel?.isTextBased?.()) {
          const msg = await channel.messages.fetch(statusTarget.messageId);
          await msg.edit(content);
          await controlStore.setStatusMessage({
            guildId: msg.guildId || config.guildId,
            channelId: msg.channelId,
            messageId: msg.id,
            messageUrl: msg.url
          });
          return { changed: true, mode: 'edit' };
        }
      } catch {
      }
    }

    const fallbackId = String(fallbackChannelId || '').trim();
    if (isValidSnowflake(fallbackId)) {
      try {
        const channel = await client.channels.fetch(fallbackId);
        if (channel?.isTextBased?.()) {
          const msg = await channel.send(content);
          await controlStore.setStatusMessage({
            guildId: msg.guildId || config.guildId,
            channelId: msg.channelId,
            messageId: msg.id,
            messageUrl: msg.url
          });
          return { changed: true, mode: 'send' };
        }
      } catch {
      }
    }

    return { changed: false, mode: 'none' };
  };

  const stopActiveScanForReset = async () => {
    const activeScanPromise = getActiveScanPromise();
    if (!activeScanPromise) {
      return { hadActiveScan: false };
    }

    setCancelRequested(true);
    try {
      await Promise.race([
        activeScanPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for active scan to stop.')), 120_000))
      ]);
    } catch (error) {
      throw new Error(`Could not stop active scan before reset: ${error.message}`);
    }

    return { hadActiveScan: true };
  };

  return {
    scheduleMessageDeletion,
    addResetReactions,
    waitForResetReaction,
    resetStoredScanData,
    postResetUpdaterNotice,
    stopActiveScanForReset,
    resetEmojiStorage
  };
}

module.exports = {
  createService
};
