const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/structure' });

function sortScannableChannelsFromGuild(guild, store, options = {}) {
  const {
    isScannableParentChannel,
    sortLocationsByResumeOldestFirst
  } = options;

  return sortLocationsByResumeOldestFirst(
    [...guild.channels.cache.values()].filter(
      (channel) => channel && isScannableParentChannel(channel)
    ),
    store
  );
}

function indexLocations(locations, locationById, options = {}) {
  const {
    onlyChannelId,
    currentScopeChannelCreatedAtMs = null,
    snowflakeToTimestampMs
  } = options;

  let scopeChannelCreatedAtMs = currentScopeChannelCreatedAtMs;
  for (const location of locations) {
    if (!location?.id) {
      continue;
    }

    locationById.set(String(location.id), {
      id: String(location.id),
      name: String(location.name || ''),
      createdTimestamp: Number(location.createdTimestamp || snowflakeToTimestampMs(location.id) || Date.now())
    });

    if (onlyChannelId && String(location.id) === onlyChannelId && !scopeChannelCreatedAtMs) {
      scopeChannelCreatedAtMs = Number(location.createdTimestamp || snowflakeToTimestampMs(location.id) || 0);
    }
  }

  return {
    scopeChannelCreatedAtMs
  };
}

function filterReadableChannels(channels, botMember, options = {}) {
  const {
    isMessageContainerChannel,
    getMissingScanPermissions
  } = options;

  if (!botMember) {
    return {
      channels,
      skippedDueToPermissions: 0
    };
  }

  let skippedDueToPermissions = 0;
  const filteredChannels = [];

  for (const channel of channels) {
    if (!isMessageContainerChannel(channel)) {
      filteredChannels.push(channel);
      continue;
    }

    const missing = getMissingScanPermissions(channel, botMember);
    if (missing.length) {
      skippedDueToPermissions += 1;
      logger.warn(
        `permissions skipping #${channel.name || channel.id} (${channel.id}) missing: ${missing.join(', ')} | ` +
        `quick-fix: /scan set read-permissions channel-id:${channel.id}`
      );
      continue;
    }

    filteredChannels.push(channel);
  }

  return {
    channels: filteredChannels,
    skippedDueToPermissions
  };
}

module.exports = {
  sortScannableChannelsFromGuild,
  indexLocations,
  filterReadableChannels
};
