const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/init' });

async function bootstrapGuildScan(params = {}) {
  const {
    executeWithRateLimitRetry,
    client,
    config,
    requestPacer,
    scanOptions,
    onlyChannelId,
    scopeChannelState,
    statusService,
    statusRequestPacer,
    rateControlService,
    startedAtMs,
    createApplicationEmojiSyncer,
    createTopEmojiStatusService,
    initializeStatusRuntime,
    createInitializationPhaseStatusService,
    hasHistoricalState,
    globalErrors,
    fs,
    path,
    liveEventHandlers,
    flow,
    store,
    locationById,
    files,
    readSnowflakeTimestampMs,
    flowRuntimeFacadeService
  } = params;

  logger.info('Fetching guild metadata...');
  const guild = await executeWithRateLimitRetry(
    () => client.guilds.fetch(config.guildId),
    requestPacer,
    scanOptions
  );
  const guildCreatedAtMs = Number(guild?.createdTimestamp || 0);

  logger.info('Fetching guild channel cache...');
  await executeWithRateLimitRetry(
    () => guild.channels.fetch(),
    requestPacer,
    scanOptions
  );

  if (onlyChannelId) {
    const cachedScoped = guild.channels?.cache?.get(onlyChannelId) || null;
    if (cachedScoped?.createdTimestamp) {
      scopeChannelState.value = Number(cachedScoped.createdTimestamp || 0);
    }
  }

  logger.info('Preparing status reporter...');
  const statusReporter = statusService.createStatusReporter({
    client,
    guildId: guild.id,
    channelId: config.statusChannelId,
    requestPacer: statusRequestPacer,
    scanOptions: {
      ...scanOptions,
      onRateLimit: (event) => rateControlService.recordRateLimitEvent(event, 'status')
    },
    startedAt: startedAtMs,
    updateIntervalMs: config.statusUpdateIntervalMs,
    onMessageRefChanged: async (status) => {
      if (typeof config.onStatusMessageRefChanged === 'function') {
        try {
          await config.onStatusMessageRefChanged({
            guildId: guild.id,
            channelId: status.channelId,
            messageId: status.messageId,
            messageUrl: status.messageUrl
          });
        } catch {
        }
      }
    }
  });

  if (typeof config.onStatusReporterReady === 'function') {
    config.onStatusReporterReady(statusReporter);
  }

  const applicationEmojiSyncer = createApplicationEmojiSyncer({
    client,
    requestPacer,
    scanOptions,
    globalErrors
  });

  const topEmojiStatusService = createTopEmojiStatusService({
    fs,
    path,
    client,
    guild,
    statusReporter,
    applicationEmojiSyncer
  });

  let initPhaseStatusService;
  try {
    initPhaseStatusService = await initializeStatusRuntime({
      fs,
      path,
      client,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      statusReporter,
      hasHistoricalState,
      scanOptions,
      topEmojiStatusService
    });
  } catch (error) {
    globalErrors.push(`Status message initialization failed: ${error.message}`);
    initPhaseStatusService = createInitializationPhaseStatusService({
      statusReporter,
      guild,
      guildCreatedAtMs,
      startedAtMs,
      scanOptions,
      topEmojiStatusService
    });
  }

  await initPhaseStatusService.updateInitializationPhase('Wiring live event listeners');
  client.on('messageCreate', liveEventHandlers.onMessageCreate);
  client.on('messageDelete', liveEventHandlers.onMessageDelete);
  client.on('channelCreate', liveEventHandlers.onChannelCreate);
  client.on('channelDelete', liveEventHandlers.onChannelDelete);
  client.on('threadCreate', liveEventHandlers.onThreadCreate);
  client.on('threadDelete', liveEventHandlers.onThreadDelete);

  let allChannels = flow.sortScannableChannelsFromGuild(guild, store, {
    isScannableParentChannel: flow.isScannableParentChannel,
    sortLocationsByResumeOldestFirst: flow.sortLocationsByResumeOldestFirst
  });
  ({ scopeChannelCreatedAtMs: scopeChannelState.value } = flow.indexLocations(allChannels, locationById, {
    onlyChannelId,
    currentScopeChannelCreatedAtMs: scopeChannelState.value,
    snowflakeToTimestampMs: readSnowflakeTimestampMs
  }));

  await initPhaseStatusService.updateInitializationPhase('Resolving bot member identity');
  let me = guild.members?.me || null;
  if (!me) {
    try {
      me = await executeWithRateLimitRetry(
        () => guild.members.fetchMe(),
        requestPacer,
        scanOptions
      );
    } catch (error) {
      globalErrors.push(`Failed to fetch bot guild member for permission check: ${error.message}`);
    }
  }

  await initPhaseStatusService.updateInitializationPhase('Checking channel read permissions');
  if (me) {
    const permissionFilterResult = flow.filterReadableChannels(allChannels, me, {
      isMessageContainerChannel: flow.isMessageContainerChannel,
      getMissingScanPermissions: files.FileService.getMissingScanPermissions
    });
    allChannels = permissionFilterResult.channels;
    const skippedDueToPermissions = permissionFilterResult.skippedDueToPermissions;

    if (skippedDueToPermissions > 0) {
      logger.warn(`Permissions check skipped ${skippedDueToPermissions} channels.`);
    } else {
      logger.info('Bot has message-history access to all scannable channels.');
    }
  } else {
    logger.warn('Unable to verify per-channel permissions; continuing without pre-check filtering.');
  }

  await initPhaseStatusService.updateInitializationPhase('Collecting active/archived threads');
  let lastThreadDiscoveryProgressAt = 0;
  let threadMap = await flowRuntimeFacadeService.collectThreadsByParent(guild, allChannels, globalErrors, requestPacer, {
    ...scanOptions,
    onThreadDiscoveryProgress: async (progress = {}) => {
      const now = Date.now();
      if ((now - lastThreadDiscoveryProgressAt) < 1500) {
        return;
      }
      lastThreadDiscoveryProgressAt = now;

      const parentsProcessed = Number(progress.parentsProcessed ?? progress.processed ?? 0);
      const totalParents = Number(progress.totalParents ?? progress.total ?? 0);
      const discovered = Number(progress.discoveredThreads || 0);
      const totalChannels = Math.max(0, Number(allChannels.length || 0));
      const otherChannels = Math.max(0, totalChannels - totalParents);
      initPhaseStatusService.initDiscoveryProgress.active = true;
      initPhaseStatusService.initDiscoveryProgress.threadEligibleTotal = Math.max(0, totalParents);
      initPhaseStatusService.initDiscoveryProgress.otherChannels = otherChannels;
      initPhaseStatusService.initDiscoveryProgress.channelsTotal = totalChannels;
      initPhaseStatusService.initDiscoveryProgress.channelsDone = Math.min(totalChannels, parentsProcessed + otherChannels);
      initPhaseStatusService.initDiscoveryProgress.threadsDone = discovered;
      initPhaseStatusService.initDiscoveryProgress.threadsTotal = discovered;
      const label = `Collecting active/archived threads (${parentsProcessed}/${totalParents}(+${otherChannels}) channels - ${discovered} threads)`;
      await initPhaseStatusService.updateInitializationPhase(label);
    }
  });

  const discoveredThreadsFlat = [...threadMap.values()].flatMap((threads) => [...threads.values()]);
  ({ scopeChannelCreatedAtMs: scopeChannelState.value } = flow.indexLocations(discoveredThreadsFlat, locationById, {
    onlyChannelId,
    currentScopeChannelCreatedAtMs: scopeChannelState.value,
    snowflakeToTimestampMs: readSnowflakeTimestampMs
  }));
  const discoveredThreads = [...threadMap.values()].reduce((sum, threads) => sum + Number(threads?.size || 0), 0);
  initPhaseStatusService.initDiscoveryProgress.active = false;
  await initPhaseStatusService.updateInitializationPhase(`Thread discovery complete (${discoveredThreads} threads)`);

  return {
    guild,
    guildCreatedAtMs,
    statusReporter,
    applicationEmojiSyncer,
    topEmojiStatusService,
    initPhaseStatusService,
    allChannels,
    threadMap
  };
}

module.exports = {
  bootstrapGuildScan
};
