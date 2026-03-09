const fs = require('fs/promises');
const { Helper } = require('../../../util/Helper');
const { DebugLogger } = require('../../../util/DebugLogger');
const { Storage } = require('../../../classes/storage/Storage');
const {
  parseCustomEmojiToken
} = require('../Common/ValueFormatting');

const logger = new DebugLogger({ scope: 'bot/scan-data' });
const storage = new Storage();
const readRecentStoredMessageRecordsFromShards = storage.readRecentStoredMessageRecordsFromShards;
const appendDeletionTombstonesToShards = storage.appendDeletionTombstonesToShards;
const listMessageShardFiles = storage.listMessageShardFiles;

async function rebuildArtifactStatsFromLocalMessages(messagesRootPath) {
  const files = await listMessageShardFiles(messagesRootPath);
  if (!Array.isArray(files) || files.length === 0) {
    return null;
  }

  const tombstonedMessageIds = new Set();
  for (const filePath of files) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        if (String(parsed?.recordType || '') === 'message-delete' && parsed?.id) {
          tombstonedMessageIds.add(String(parsed.id));
        }
      }
    } catch {
    }
  }

  const seenMessageIds = new Set();
  const totals = {
    totalMessages: 0,
    attachmentCount: 0,
    attachmentBytes: 0,
    attachmentImageCount: 0,
    attachmentImageBytes: 0,
    attachmentVideoCount: 0,
    attachmentVideoBytes: 0,
    attachmentOtherCount: 0,
    attachmentOtherBytes: 0,
    gifCount: 0,
    gifBytes: 0,
    stickerCount: 0,
    stickerBytes: 0,
    emojiCount: 0,
    reactionEmojiCount: 0,
    apiPayloadBytes: 0,
    uniqueEmojiCount: 0
  };
  const uniqueEmojiRefs = new Set();

  for (const filePath of files) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        if (parsed?.recordType) {
          continue;
        }

        const messageId = String(parsed?.id || '').trim();
        if (!messageId || seenMessageIds.has(messageId) || tombstonedMessageIds.has(messageId)) {
          continue;
        }
        seenMessageIds.add(messageId);
        totals.totalMessages += 1;

        const analysis = parsed?.artifactAnalysis || {};
        const reactions = parsed?.reactions || {};
        totals.attachmentCount += Math.max(0, Number(analysis.attachmentCount || 0));
        totals.attachmentBytes += Math.max(0, Number(analysis.attachmentBytes || 0));
        totals.attachmentImageCount += Math.max(
          0,
          Number(analysis?.attachmentTypeCounts?.images ?? analysis?.attachmentImageCount ?? 0)
        );
        totals.attachmentImageBytes += Math.max(
          0,
          Number(analysis?.attachmentTypeBytes?.images ?? analysis?.attachmentImageBytes ?? 0)
        );
        totals.attachmentVideoCount += Math.max(
          0,
          Number(analysis?.attachmentTypeCounts?.videos ?? analysis?.attachmentVideoCount ?? 0)
        );
        totals.attachmentVideoBytes += Math.max(
          0,
          Number(analysis?.attachmentTypeBytes?.videos ?? analysis?.attachmentVideoBytes ?? 0)
        );
        totals.attachmentOtherCount +=
          Math.max(0, Number(analysis?.attachmentTypeCounts?.other ?? analysis?.attachmentOtherCount ?? 0)) +
          Math.max(0, Number(analysis?.attachmentTypeCounts?.audio || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeCounts?.files || 0));
        totals.attachmentOtherBytes +=
          Math.max(0, Number(analysis?.attachmentTypeBytes?.other ?? analysis?.attachmentOtherBytes ?? 0)) +
          Math.max(0, Number(analysis?.attachmentTypeBytes?.audio || 0)) +
          Math.max(0, Number(analysis?.attachmentTypeBytes?.files || 0));
        totals.gifCount += Math.max(0, Number(analysis.gifCount || 0));
        totals.gifBytes += Math.max(0, Number(analysis.gifBytes || 0));
        totals.stickerCount += Math.max(0, Number(analysis.stickerCount || 0));
        totals.stickerBytes += Math.max(0, Number(analysis.stickerBytes || 0));
        totals.emojiCount += Math.max(0, Number(analysis.emojiCount || 0));
        totals.reactionEmojiCount += Math.max(0, Number(reactions.uniqueReactions || 0));
        totals.apiPayloadBytes += Math.max(0, Number(analysis.apiPayloadBytes || 0));

        for (const ref of (analysis?.emojiRefs || [])) {
          const token = String(ref?.token || '').trim();
          if (!token) {
            continue;
          }
          const custom = parseCustomEmojiToken(token);
          if (custom?.id) {
            uniqueEmojiRefs.add(`custom:${custom.id}`);
          } else {
            uniqueEmojiRefs.add(`unicode:${token}`);
          }
        }

        for (const reactionEntry of (reactions?.entries || [])) {
          const token = String(reactionEntry?.emoji || '').trim();
          if (!token) {
            continue;
          }
          const custom = parseCustomEmojiToken(token);
          if (custom?.id) {
            uniqueEmojiRefs.add(`custom:${custom.id}`);
          } else {
            uniqueEmojiRefs.add(`unicode:${token}`);
          }
        }
      }
    } catch {
    }
  }

  totals.uniqueEmojiCount = uniqueEmojiRefs.size;
  return totals;
}

async function fetchCheckpointCatchupMessages(channel, newestSeenId) {
  if (!newestSeenId) {
    return [];
  }

  const output = [];
  const seen = new Set();
  const overlapCutoff = Helper.snowflakeToTimestampMs(newestSeenId) - 60_000;

  try {
    const overlap = await channel.messages.fetch({
      around: newestSeenId,
      limit: 100,
      cache: false
    });

    for (const message of overlap.values()) {
      if (seen.has(message.id)) continue;
      if (Number(message.createdTimestamp || 0) >= overlapCutoff) {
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
  const normalizedRecords = (Array.isArray(records) ? records : []).filter((record) => {
    const totalNewMessages = Math.max(0, Number(record?.totalNewMessages || 0));
    const boundaryCount =
      (Array.isArray(record?.lastMessageIds) ? record.lastMessageIds : []).filter(Boolean).length +
      (Array.isArray(record?.newestMessageIds) ? record.newestMessageIds : []).filter(Boolean).length +
      (record?.lastMessageId ? 1 : 0);
    return totalNewMessages > 0 || boundaryCount > 0;
  });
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
    const boundaryIds = new Set(
      (Array.isArray(record?.lastMessageIds) ? record.lastMessageIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    );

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
      resolvedCount += 1;
      totalMessages += exactCount;
      if (exactCount > 0) {
        nextRecords.push({
          ...nextRecord,
          totalNewMessages: exactCount,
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

async function readRecentStoredMessageRecords(messagesRootPath, maxRecords = 20000) {
  return readRecentStoredMessageRecordsFromShards(messagesRootPath, maxRecords);
}

async function appendDeletionTombstones(messagesRootPath, records = []) {
  await appendDeletionTombstonesToShards(messagesRootPath, records);
}

module.exports = {
  rebuildArtifactStatsFromLocalMessages,
  fetchCheckpointCatchupMessages,
  resolveInitialBacklogApproximation,
  readRecentStoredMessageRecords,
  appendDeletionTombstones
};
