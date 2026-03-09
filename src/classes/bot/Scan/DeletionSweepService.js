function createDeletionSweepService(context = {}) {
  const {
    config,
    client,
    controlStore,
    readRecentStoredMessageRecords,
    appendDeletionTombstones,
    shouldCheckDepth
  } = context;

  const runDeletionSweep = async (totalScannedMessages, channelsReport = []) => {
    const total = Math.max(0, Number(totalScannedMessages || 0));
    if (total <= 0) {
      return {
        checked: 0,
        deleted: 0,
        exists: 0,
        skipped: 0,
        stoppedByConfidence: false,
        stoppedLocations: 0,
        thresholds: {
          globalMaxChecks: 0,
          perLocationMaxChecksCap: 0,
          adaptivePivotMessages: 0,
          maxChecksPerLocation: 0,
          minChecksBeforeStop: 0,
          existStreakStop: 0
        }
      };
    }

    const globalMaxChecksCap = Math.max(100, Math.floor(Number(config.deleteSweepGlobalMaxChecks || 12000)));
    const perLocationMaxChecksCap = Math.max(25, Math.floor(Number(config.deleteSweepPerLocationMaxChecks || 1000)));
    const adaptivePivotMessages = Math.max(1000, Math.floor(Number(config.deleteSweepAdaptivePivotMessages || 50000)));
    const fixedMaxChecksPerLocation = 1000;
    const fixedMinChecksBeforeStop = 500;
    const fixedExistStreakStop = 100;
    const globalMaxChecks = Math.max(100, Math.min(globalMaxChecksCap, Math.ceil(total * 0.2)));

    const locationTotals = new Map();
    for (const channel of Array.isArray(channelsReport) ? channelsReport : []) {
      if (channel?.id) {
        locationTotals.set(String(channel.id), Math.max(0, Number(channel.messageCount || 0)));
      }

      for (const thread of Array.isArray(channel?.threads) ? channel.threads : []) {
        if (!thread?.id) {
          continue;
        }
        locationTotals.set(String(thread.id), Math.max(0, Number(thread.messageCount || 0)));
      }
    }

    const buildLocationThreshold = (locationTotalMessages) => {
      const totalMessages = Math.max(1, Number(locationTotalMessages || 0));
      const maxChecks = Math.max(1, Math.min(fixedMaxChecksPerLocation, perLocationMaxChecksCap, totalMessages));
      const minChecksBeforeStop = Math.min(maxChecks, Math.max(1, fixedMinChecksBeforeStop));
      const existsStreakStop = Math.min(maxChecks, Math.max(1, fixedExistStreakStop));
      const minDynamicStreak = Math.max(3, Math.ceil(existsStreakStop * 0.1));
      const progressDenominator = Math.max(1, maxChecks - minChecksBeforeStop);

      const dynamicRequiredStreak = (checkedCount) => {
        if (checkedCount <= minChecksBeforeStop) {
          return existsStreakStop;
        }

        const progress = Math.min(1, Math.max(0, (checkedCount - minChecksBeforeStop) / progressDenominator));
        const scaled = Math.ceil(existsStreakStop - ((existsStreakStop - minDynamicStreak) * progress));
        return Math.max(minDynamicStreak, Math.min(existsStreakStop, scaled));
      };

      return {
        totalMessages,
        maxChecks,
        minChecksBeforeStop,
        existsStreakStop,
        minDynamicStreak,
        dynamicRequiredStreak
      };
    };

    const recordsReadLimit = Math.max(globalMaxChecks * 4, globalMaxChecks, 5000);
    const records = await readRecentStoredMessageRecords(config.messagesRootPath, recordsReadLimit);
    if (!records.length) {
      return {
        checked: 0,
        deleted: 0,
        exists: 0,
        skipped: 0,
        stoppedByConfidence: false,
        stoppedLocations: 0,
        thresholds: {
          globalMaxChecks,
          perLocationMaxChecksCap,
          adaptivePivotMessages,
          maxChecksPerLocation: fixedMaxChecksPerLocation,
          minChecksBeforeStop: fixedMinChecksBeforeStop,
          existStreakStop: fixedExistStreakStop
        }
      };
    }

    const guild = await client.guilds.fetch(config.guildId);
    const channelCache = new Map();
    const deletedRecords = [];
    const locationStates = new Map();

    let checked = 0;
    let exists = 0;
    let skipped = 0;
    let stoppedLocations = 0;

    const getLocationState = (locationId) => {
      const id = String(locationId || '').trim();
      if (!id) {
        return null;
      }

      if (!locationStates.has(id)) {
        const totalMessages = Number(locationTotals.get(id) || 0);
        locationStates.set(id, {
          id,
          checked: 0,
          confidenceStreak: 0,
          done: false,
          threshold: buildLocationThreshold(totalMessages)
        });
      }

      return locationStates.get(id);
    };

    for (let depth = 0; depth < records.length; depth += 1) {
      if (checked >= globalMaxChecks) {
        break;
      }

      if (!shouldCheckDepth(depth)) {
        continue;
      }

      const record = records[depth];
      if (record.guildId && record.guildId !== config.guildId) {
        continue;
      }

      const locationState = getLocationState(record.channelId);
      if (!locationState || locationState.done) {
        continue;
      }

      if (locationState.checked >= locationState.threshold.maxChecks) {
        locationState.done = true;
        continue;
      }

      checked += 1;
      locationState.checked += 1;

      let channel = channelCache.get(record.channelId);
      if (channel === undefined) {
        try {
          channel = await guild.channels.fetch(record.channelId);
        } catch {
          channel = null;
        }
        channelCache.set(record.channelId, channel);
      }

      if (!channel?.messages?.fetch) {
        skipped += 1;
        locationState.confidenceStreak += 1;
      } else {
        try {
          await channel.messages.fetch(record.id, { cache: false });
          exists += 1;
          locationState.confidenceStreak += 1;
        } catch (error) {
          const code = Number(error?.code || error?.rawError?.code || 0);
          if (code === 10008 || code === 10003) {
            deletedRecords.push(record);
            locationState.confidenceStreak = 0;
          } else {
            skipped += 1;
            locationState.confidenceStreak += 1;
          }
        }
      }

      const requiredStreak = locationState.threshold.dynamicRequiredStreak(locationState.checked);
      if (
        locationState.checked >= locationState.threshold.minChecksBeforeStop &&
        locationState.confidenceStreak >= requiredStreak
      ) {
        locationState.done = true;
        stoppedLocations += 1;
      }
    }

    for (const record of deletedRecords) {
      await controlStore.removeLiveRecordByMessageId(record.id);
    }
    await appendDeletionTombstones(config.messagesRootPath, deletedRecords);

    return {
      checked,
      deleted: deletedRecords.length,
      exists,
      skipped,
      stoppedByConfidence: stoppedLocations > 0,
      stoppedLocations,
      thresholds: {
        globalMaxChecks,
        perLocationMaxChecksCap,
        adaptivePivotMessages,
        maxChecksPerLocation: fixedMaxChecksPerLocation,
        minChecksBeforeStop: fixedMinChecksBeforeStop,
        existStreakStop: fixedExistStreakStop
      }
    };
  };

  const runDeletionSweepAfterScanGap = async (scanState, channelsReport = []) => {
    if (!scanState?.summary?.totalMessages) {
      return;
    }
    await runDeletionSweep(scanState.summary.totalMessages, channelsReport || scanState.channels);
  };

  return {
    runDeletionSweep,
    runDeletionSweepAfterScanGap
  };
}

module.exports = {
  createDeletionSweepService
};
