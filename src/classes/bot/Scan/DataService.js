const path = require('path');
const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');
const storage = require('../../../classes/storage/Storage');
const stats = require('../../scan/Stats');
const { createEmojiAssetSizeMap } = require('../../storage/Services/Persistent/RuntimeStateService');
const {
  collectChannelUpdateBoundaryIds,
  normalizeChannelUpdateRecords
} = require('../../storage/Services/Control/StateService');
const {
  parseCustomEmojiToken
} = require('../Common/ValueFormatting');

const logger = new DebugLogger({ scope: 'bot/scan-data' });
const readRecentStoredMessageRecordsFromShards = storage.readRecentStoredMessageRecordsFromShards;
const appendDeletionTombstones = storage.appendDeletionTombstonesToShards;
const listMessageShardFiles = storage.listMessageShardFiles;
const artifactStatsRebuilder = stats.createArtifactStatsRebuilder({
  listMessageShardFiles,
  CUSTOM_EMOJI_SIZE_FALLBACK_BYTES: stats.CUSTOM_EMOJI_SIZE_FALLBACK_BYTES,
  parseCustomEmojiToken
});

async function rebuildArtifactStatsFromLocalMessages(messagesRootPath) {
  const scanRootPath = path.dirname(String(messagesRootPath || '').trim());
  const persistedEmojiSync = await Helper.readJsonIfExists(path.join(scanRootPath, 'emoji.json'));
  const emojiAssetSizeById = createEmojiAssetSizeMap(persistedEmojiSync);

  return artifactStatsRebuilder.rebuildArtifactStatsFromStoredMessages(messagesRootPath, emojiAssetSizeById);
}

async function fetchCheckpointCatchupMessages(channel, newestSeenId) {
  if (!newestSeenId) {
    return [];
  }

  const output = [];
  const seen = new Set();
  const baselineId = Helper.snowflakeToBigInt(newestSeenId);

  try {
    const overlap = await channel.messages.fetch({
      around: newestSeenId,
      limit: 100,
      cache: false
    });

    for (const message of overlap.values()) {
      if (seen.has(message.id)) continue;
      if (Helper.snowflakeToBigInt(message.id) > baselineId) {
        seen.add(message.id);
        output.push(message);
      }
    }
  } catch {
  }

  let cursor = newestSeenId;
  for (;;) {
    const batch = await channel.messages.fetch({
      after: cursor,
      limit: 100,
      cache: false
    });

    if (!batch.size) {
      break;
    }

    const sorted = [...batch.values()].sort((a, b) => {
      const aId = Helper.snowflakeToBigInt(a.id);
      const bId = Helper.snowflakeToBigInt(b.id);
      if (aId < bId) return -1;
      if (aId > bId) return 1;
      return 0;
    });

    for (const message of sorted) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      output.push(message);
    }

    const newest = sorted[sorted.length - 1]?.id;
    if (!newest || newest === cursor || batch.size < 100) {
      break;
    }
    cursor = newest;
  }

  return output;
}

async function resolveInitialBacklogApproximation(guild, records = []) {
  const normalizedRecords = normalizeChannelUpdateRecords(records);
  logger.info(`startup-backlog resolving startup backlog estimate across ${normalizedRecords.length} channel/thread locations...`);
  if (!guild || !normalizedRecords.length) {
    const totalLowerBound = normalizedRecords.reduce((sum, record) => (
      sum + Math.max(0, Number(record?.totalNewMessages || 0))
    ), 0);
    logger.info(`startup-backlog using lower-bound only: messages=${totalLowerBound}, unresolved=${normalizedRecords.length}`);
    return {
      records: normalizedRecords,
      totalMessages: totalLowerBound,
      unresolvedCount: normalizedRecords.length > 0 ? normalizedRecords.length : 0
    };
  }

  let totalMessages = 0;
  let unresolvedCount = 0;
  let resolvedCount = 0;
  const nextRecords = [];

  for (const record of normalizedRecords) {
    const locationId = String(record?.channelId || '').trim();
    const parentId = String(record?.parentId || '').trim() || null;
    const lowerBound = Math.max(0, Number(record?.totalNewMessages || 0));
    const boundaryIds = new Set(collectChannelUpdateBoundaryIds(record));

    const nextRecord = {
      channelId: locationId,
      parentId,
      totalNewMessages: lowerBound,
      lastMessageIds: [...boundaryIds]
    };

    if (!locationId || !boundaryIds.size) {
      unresolvedCount += 1;
      totalMessages += lowerBound;
      nextRecords.push(nextRecord);
      continue;
    }

    let location = null;
    try {
      location = guild.channels?.cache?.get(locationId) || await guild.channels.fetch(locationId);
    } catch {
      location = null;
    }

    if (!location?.isTextBased?.() || !location.messages?.fetch) {
      unresolvedCount += 1;
      totalMessages += lowerBound;
      nextRecords.push(nextRecord);
      continue;
    }

    const currentHeadId = String(location?.lastMessageId || '').trim();
    if (currentHeadId && boundaryIds.has(currentHeadId)) {
      resolvedCount += 1;
      totalMessages += lowerBound;
      if (lowerBound > 0) {
        nextRecords.push({
          ...nextRecord,
          totalNewMessages: lowerBound,
          lastMessageIds: []
        });
      }
      if ((resolvedCount + unresolvedCount) % 25 === 0) {
        logger.info(
          `startup-backlog progress ${resolvedCount + unresolvedCount}/${normalizedRecords.length} ` +
          `(resolved=${resolvedCount}, unresolved=${unresolvedCount})`
        );
      }
      continue;
    }

    let before = undefined;
    let exactCount = 0;
    let hitBoundary = false;
    for (;;) {
      const batch = await location.messages.fetch({
        limit: 100,
        before,
        cache: false
      });

      if (!batch.size) {
        break;
      }

      const ordered = Helper.sortMessagesDescBySnowflake([...batch.values()]);
      for (const message of ordered) {
        const messageId = String(message?.id || '').trim();
        if (!messageId) {
          continue;
        }
        if (boundaryIds.has(messageId)) {
          hitBoundary = true;
          break;
        }
        exactCount += 1;
      }

      if (hitBoundary) {
        break;
      }

      before = batch.last()?.id;
      if (!before || batch.size < 100) {
        break;
      }
    }

    if (hitBoundary) {
      const exactTotal = Math.max(0, lowerBound + exactCount);
      resolvedCount += 1;
      totalMessages += exactTotal;
      if (exactTotal > 0) {
        nextRecords.push({
          ...nextRecord,
          totalNewMessages: exactTotal,
          lastMessageIds: []
        });
      }
    } else {
      unresolvedCount += 1;
      totalMessages += lowerBound;
      nextRecords.push(nextRecord);
    }
    if ((resolvedCount + unresolvedCount) % 25 === 0) {
      logger.info(
        `startup-backlog progress ${resolvedCount + unresolvedCount}/${normalizedRecords.length} ` +
        `(resolved=${resolvedCount}, unresolved=${unresolvedCount})`
      );
    }
  }

  if (resolvedCount > 0) {
    logger.info(`startup resolved exact startup backlog for ${resolvedCount} channel/thread locations.`);
  }

  return {
    records: nextRecords,
    totalMessages,
    unresolvedCount
  };
}

module.exports = {
  rebuildArtifactStatsFromLocalMessages,
  fetchCheckpointCatchupMessages,
  resolveInitialBacklogApproximation,
  readRecentStoredMessageRecords: readRecentStoredMessageRecordsFromShards,
  appendDeletionTombstones
};
