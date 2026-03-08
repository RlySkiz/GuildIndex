require('dotenv').config();
const fs = require('fs/promises');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  ChannelType,
  Routes
} = require('discord.js');
const { resolveConfig } = require('../src/config');
const { runGuildScan, runIdleEmojiSyncMaintenance, buildStatusContent } = require('../src/scan/scanner');
const { ControlStore } = require('../src/storage/controlStore');
const {
  readRecentStoredMessageRecordsFromShards,
  appendDeletionTombstonesToShards,
  listMessageShardFiles
} = require('../src/storage/messageShardStore');
const { registerCommandHandler } = require('./command-handler');

function isAdmin(member) {
  const perms = member?.permissions;
  return Boolean(perms?.has(PermissionsBitField.Flags.Administrator));
}

function hasAllowedRole(member, allowedRoleId) {
  const normalizedRoleId = String(allowedRoleId || '').trim();
  if (!normalizedRoleId) {
    return false;
  }

  return Boolean(member?.roles?.cache?.has(normalizedRoleId));
}

function isValidSnowflake(value) {
  return /^\d{15,25}$/.test(String(value || '').trim());
}

function parseCustomEmojiToken(token) {
  const match = /^<a?:([^:>]+):(\d{15,25})>$/.exec(String(token || '').trim());
  if (!match) {
    return null;
  }
  return {
    name: match[1],
    id: match[2]
  };
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(2)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  if (value < 1024 * 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(value / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

function formatElapsedDuration(totalSeconds) {
  const safeSeconds = Math.max(1, Math.floor(Number(totalSeconds || 0)));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }

  return `${seconds}s`;
}

function formatDurationAllowZero(totalSeconds) {
  const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds || 0)));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }

  return `${seconds}s`;
}

function createIdleLiveRecord(message) {
  const channelId = String(message.channelId || '').trim();
  const parentId = String(message.channel?.parentId || '').trim() || null;
  const messageId = String(message.id || '').trim() || null;
  return {
    id: messageId,
    lastMessageIds: messageId ? [messageId] : [],
    channelId,
    parentId,
    totalNewMessages: 1
  };
}

const DISCORD_EPOCH_MS = 1420070400000n;

function snowflakeToBigInt(value) {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function snowflakeToTimestampMs(value) {
  const id = snowflakeToBigInt(value);
  if (id <= 0n) {
    return Date.now();
  }
  return Number((id >> 22n) + DISCORD_EPOCH_MS);
}

function sortMessagesDescBySnowflake(messages = []) {
  return [...messages].sort((a, b) => {
    const aId = snowflakeToBigInt(a?.id);
    const bId = snowflakeToBigInt(b?.id);
    if (aId > bId) return -1;
    if (aId < bId) return 1;
    return 0;
  });
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function sumCheckpointMessageCounts(checkpointsPath) {
  const parsed = await readJsonSafe(checkpointsPath);
  const checkpoints = parsed?.checkpoints && typeof parsed.checkpoints === 'object'
    ? parsed.checkpoints
    : (parsed && typeof parsed === 'object' ? parsed : {});
  let total = 0;
  for (const checkpoint of Object.values(checkpoints || {})) {
    total += Math.max(0, Number(checkpoint?.messageCount || 0));
  }
  return Math.max(0, total);
}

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

async function readScanState(checkpointsPath) {
  try {
    const raw = await fs.readFile(checkpointsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.checkpoints && typeof parsed.checkpoints === 'object') {
      return parsed.checkpoints;
    }
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function readPersistedStatusMessage(statePath) {
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    const channelId = String(parsed?.statusUpdaterChannelId || parsed?.statusChannelId || parsed?.statusMessage?.channelId || '').trim();
    const messageId = String(parsed?.statusUpdaterMessageId || parsed?.statusMessage?.messageId || '').trim();
    if (!channelId || !messageId) {
      return null;
    }

    return {
      channelId,
      messageId
    };
  } catch {
    return null;
  }
}

function normalizeEmojiSyncState(value) {
  const safe = value && typeof value === 'object' ? value : {};
  return {
    queuedDeleteOrder: Array.isArray(safe.queuedDeleteOrder)
      ? safe.queuedDeleteOrder.map((item) => String(item || '').trim()).filter(Boolean)
      : [],
    deferredCreates: Array.isArray(safe.deferredCreates)
      ? safe.deferredCreates.map((item) => (item && typeof item === 'object' ? item : null)).filter(Boolean)
      : [],
    sourceToAppEmojiPairs: Array.isArray(safe.sourceToAppEmojiPairs)
      ? safe.sourceToAppEmojiPairs.map((item) => (Array.isArray(item) ? item : null)).filter(Boolean)
      : [],
    emojiAssetSizePairs: Array.isArray(safe.emojiAssetSizePairs)
      ? safe.emojiAssetSizePairs
          .map((item) => (
            Array.isArray(item) && item.length >= 2
              ? [String(item[0] || '').trim(), Math.max(0, Number(item[1] || 0))]
              : null
          ))
          .filter((item) => item && item[0] && Number.isFinite(item[1]))
      : [],
    updatedAt: safe.updatedAt ? String(safe.updatedAt) : null
  };
}

function emojiSyncFootprint(syncState = {}) {
  const normalized = normalizeEmojiSyncState(syncState);
  return {
    queuedDeletes: normalized.queuedDeleteOrder.length,
    deferredCreates: normalized.deferredCreates.length,
    mappings: normalized.sourceToAppEmojiPairs.length
  };
}

async function readPersistedEmojiSyncState(statePath, emojiSyncPath = null) {
  const normalizedEmojiPath = String(emojiSyncPath || '').trim();
  const legacyEmojiPath = normalizedEmojiPath
    ? normalizedEmojiPath.replace(/emoji\.json$/i, 'emoji_sync.json')
    : null;
  const candidates = [normalizedEmojiPath, legacyEmojiPath, statePath].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.queuedDeleteOrder && Array.isArray(parsed.queuedDeleteOrder)) {
        return normalizeEmojiSyncState(parsed);
      }
      if (parsed && typeof parsed === 'object' && parsed.emojiSync && typeof parsed.emojiSync === 'object') {
        return normalizeEmojiSyncState(parsed.emojiSync || {});
      }
    } catch {
    }
  }

  return normalizeEmojiSyncState({});
}

async function writeEmojiSyncState(emojiSyncPath, emojiSync = {}) {
  const normalizedPath = String(emojiSyncPath || '').trim();
  if (!normalizedPath) {
    return;
  }

  await fs.mkdir(path.dirname(normalizedPath), { recursive: true });
  await fs.writeFile(normalizedPath, `${JSON.stringify(normalizeEmojiSyncState(emojiSync), null, 2)}\n`, 'utf8');
}

function createFreshScanState() {
  try {
    return {
    version: 4,
    appVersion: null,
    lastRunStartedAt: null,
    lastRunUpdatedAt: null,
    lastRunFinishedAt: null,
    interrupted: false,
    counters: {
      totalStoredMessages: 0,
      retryPendingChannels: 0,
      retryPendingThreads: 0,
      threadEstimatedTotal: 0,
      threadEstimatedRemaining: 0,
      threadCountWithEstimate: 0
    }
    };
  } catch {
    return {
      version: 4,
      appVersion: null,
      lastRunStartedAt: null,
      lastRunUpdatedAt: null,
      lastRunFinishedAt: null,
      interrupted: false,
      counters: {
        totalStoredMessages: 0,
        retryPendingChannels: 0,
        retryPendingThreads: 0,
        threadEstimatedTotal: 0,
        threadEstimatedRemaining: 0,
        threadCountWithEstimate: 0
      }
    };
  }
}

async function writeScanState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function persistStatusMessageToState(statePath, statusMessage) {
  let nextState = null;
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      nextState = parsed;
    }
  } catch {
    nextState = null;
  }

  if (!nextState) {
    nextState = createFreshScanState();
  }

  nextState.statusMessage = statusMessage && typeof statusMessage === 'object'
    ? {
        ...statusMessage,
        updatedAt: new Date().toISOString()
      }
    : null;
  nextState.lastRunUpdatedAt = new Date().toISOString();
  await writeScanState(statePath, nextState);
}

async function writeCheckpointsState(checkpointsPath, checkpoints = {}) {
  await fs.mkdir(path.dirname(checkpointsPath), { recursive: true });
  await fs.writeFile(checkpointsPath, `${JSON.stringify(checkpoints, null, 2)}\n`, 'utf8');
}

async function writeStrictResetBaselineArtifacts(statePath, checkpointsPath) {
  await writeScanState(statePath, createFreshScanState());
  await writeCheckpointsState(checkpointsPath, {});
}

async function ensureFreshResetBaselineState(statePath, checkpointsPath) {
  let parsed = null;
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }

  const counters = parsed?.counters && typeof parsed.counters === 'object'
    ? parsed.counters
    : {};

  const checkpoints = await readScanState(checkpointsPath);
  const checkpointCount = Object.keys(checkpoints || {}).length;
  const totalStoredMessages = Math.max(0, Number(counters.totalStoredMessages || 0));
  const retryPendingChannels = Math.max(0, Number(counters.retryPendingChannels || 0));
  const retryPendingThreads = Math.max(0, Number(counters.retryPendingThreads || 0));
  const threadEstimatedTotal = Math.max(0, Number(counters.threadEstimatedTotal || 0));
  const threadEstimatedRemaining = Math.max(0, Number(counters.threadEstimatedRemaining || 0));
  const threadCountWithEstimate = Math.max(0, Number(counters.threadCountWithEstimate || 0));
  const interrupted = Boolean(parsed?.interrupted);
  const hasRunMarkers = Boolean(parsed?.lastRunStartedAt || parsed?.lastRunFinishedAt);

  const needsRewrite =
    !parsed ||
    checkpointCount > 0 ||
    totalStoredMessages > 0 ||
    retryPendingChannels > 0 ||
    retryPendingThreads > 0 ||
    threadEstimatedTotal > 0 ||
    threadEstimatedRemaining > 0 ||
    threadCountWithEstimate > 0 ||
    interrupted ||
    hasRunMarkers;

  if (needsRewrite) {
    await writeScanState(statePath, createFreshScanState());
  }
  await writeCheckpointsState(checkpointsPath, {});

  return {
    rewritten: needsRewrite,
    checkpointCount,
    totalStoredMessages
  };
}

function parseIsoTimestampMs(value) {
  if (!value) {
    return null;
  }

  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

async function readFirstKnownScanStartMs(statePath, snapshotDirPath = null) {
  const candidates = [];

  const collectFromRaw = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      const ms = parseIsoTimestampMs(parsed?.lastRunStartedAt);
      if (ms != null) {
        candidates.push(ms);
      }
    } catch {
    }
  };

  try {
    const raw = await fs.readFile(statePath, 'utf8');
    collectFromRaw(raw);
  } catch {
  }

  const snapshotDir = String(snapshotDirPath || '').trim() || `${statePath}.snapshots`;
  try {
    const entries = await fs.readdir(snapshotDir);
    const snapshotFiles = entries.filter((name) => name.endsWith('.json'));
    for (const name of snapshotFiles) {
      try {
        const raw = await fs.readFile(path.join(snapshotDir, name), 'utf8');
        collectFromRaw(raw);
      } catch {
      }
    }
  } catch {
  }

  if (!candidates.length) {
    return null;
  }

  return Math.min(...candidates);
}

function formatDiscordFullTime(ms) {
  if (ms == null || !Number.isFinite(ms)) {
    return 'an unknown time';
  }
  return `<t:${Math.floor(ms / 1000)}:F>`;
}

function isMessageContainerChannel(channel) {
  if (!channel) return false;
  if (channel.isThread?.()) return true;
  return channel.isTextBased?.() && channel.type !== ChannelType.GuildForum && channel.type !== ChannelType.GuildMedia;
}

async function fetchCheckpointCatchupMessages(channel, newestSeenId) {
  if (!newestSeenId) {
    return [];
  }

  const output = [];
  const seen = new Set();
  const overlapCutoff = snowflakeToTimestampMs(newestSeenId) - 60_000;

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
      const aId = snowflakeToBigInt(a.id);
      const bId = snowflakeToBigInt(b.id);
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
  const normalizedRecords = Array.isArray(records) ? records : [];
  console.log(
    `[scan][startup-backlog] resolving startup backlog estimate across ${normalizedRecords.length} channel/thread locations...`
  );
  if (!guild || !normalizedRecords.length) {
    const totalLowerBound = normalizedRecords.reduce((sum, record) => (
      sum + Math.max(0, Number(record?.totalNewMessages || 0))
    ), 0);
    console.log(
      `[scan][startup-backlog] using lower-bound only: messages=${totalLowerBound}, unresolved=${normalizedRecords.length}`
    );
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
      if ((resolvedCount + unresolvedCount) % 25 === 0) {
        console.log(
          `[scan][startup-backlog] progress ${resolvedCount + unresolvedCount}/${normalizedRecords.length} ` +
          `(resolved=${resolvedCount}, unresolved=${unresolvedCount})`
        );
      }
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
      if ((resolvedCount + unresolvedCount) % 25 === 0) {
        console.log(
          `[scan][startup-backlog] progress ${resolvedCount + unresolvedCount}/${normalizedRecords.length} ` +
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

      const ordered = sortMessagesDescBySnowflake([...batch.values()]);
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
      nextRecords.push({
        ...nextRecord,
        totalNewMessages: exactCount,
        lastMessageIds: []
      });
    } else {
      unresolvedCount += 1;
      totalMessages += lowerBound;
      nextRecords.push(nextRecord);
    }
    if ((resolvedCount + unresolvedCount) % 25 === 0) {
      console.log(
        `[scan][startup-backlog] progress ${resolvedCount + unresolvedCount}/${normalizedRecords.length} ` +
        `(resolved=${resolvedCount}, unresolved=${unresolvedCount})`
      );
    }
  }

  if (resolvedCount > 0) {
    console.log(`[scan][startup] Resolved exact startup backlog for ${resolvedCount} channel/thread locations.`);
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

function shouldCheckDepth(depth) {
  if (depth < 3000) return true;
  if (depth < 7000) return depth % 2 === 0;
  if (depth < 15000) return depth % 4 === 0;
  if (depth < 30000) return depth % 8 === 0;
  return depth % 16 === 0;
}

async function appendDeletionTombstones(messagesRootPath, records = []) {
  await appendDeletionTombstonesToShards(messagesRootPath, records);
}

async function main() {
  const config = resolveConfig();

  if (!config.token) {
    throw new Error('Missing bot token. Set DISCORD_BOT_TOKEN in your .env file.');
  }

  if (!config.guildId) {
    throw new Error('Missing guild id. Set DISCORD_GUILD_ID in your .env file.');
  }

  const controlStore = await ControlStore.create({
    settingsPath: config.guildSettingsPath || config.controlStatePath,
    channelUpdatesPath: config.channelUpdatesPath
  });
  const slashCommand = '/scan';
  const pidPath = config.botPidPath;

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent
    ]
  });

  let activeScanPromise = null;
  let cancelRequested = false;
  let cancelRequestedByUserId = null;
  let isShuttingDown = false;
  let shutdownPromise = null;
  let activeRequestPacer = null;
  let activeStatusReporter = null;
  let activeTopEmojiRefresh = null;
  let activeEmojiStorageReset = null;
  let runtimeStatusUpdateIntervalMs = Math.max(1000, Number(config.statusUpdateIntervalMs || 5000));
  const activeIgnoredIds = new Set(controlStore.getIgnoredChannelIds());
  const activeTopIgnoredIds = new Set(controlStore.getTopIgnoredChannelIds());
  let activeCompactMode = Boolean(controlStore.getCompactMode());
  let activeTopCustomEmojiOnly = Boolean(controlStore.getTopCustomEmojiOnly());
  let activeTopAmounts = controlStore.getTopAmounts();
  let activeSingleChannelModeChannelId = controlStore.getSingleChannelModeChannelId();
  let liveBuffer = [];
  let flushPromise = null;
  let liveBufferFlushTimer = null;
  let resetInProgress = false;
  let idleStatusUpdateInterval = null;
  let idleEmojiSyncInterval = null;
  let idleEmojiSyncInFlight = false;
  let idleStatusUpdateInFlight = false;
  let idleStatusDirty = true;
  let idleStatusLastUpdatedAt = 0;
  const enableIdleStatusAutoUpdates = Boolean(config.idleStatusAutoUpdates);

  const idleStatusCache = {
    reportMtimeMs: 0,
    guildName: null,
    baseTotalMessages: 0,
    idleStartedAtMs: null,
    scanStartedAtMs: null,
    scanFinishedAtMs: null,
    guildCreatedAtMs: null
  };
  let idleStatsRecheckPromise = null;
  let idleStatsRecheckDone = false;

  const flushLiveBuffer = async () => {
    if (!liveBuffer.length) {
      return;
    }

    if (flushPromise) {
      await flushPromise;
    }

    const chunk = liveBuffer;
    liveBuffer = [];
    flushPromise = controlStore.appendLiveRecords(chunk).finally(() => {
      flushPromise = null;
    });
    await flushPromise;
  };

  const scheduleLiveBufferFlush = (delayMs = 5000) => {
    if (liveBufferFlushTimer || isShuttingDown) {
      return;
    }
    const delay = Math.max(250, Number(delayMs || 5000));
    liveBufferFlushTimer = setTimeout(async () => {
      liveBufferFlushTimer = null;
      if (!liveBuffer.length) {
        return;
      }
      try {
        await flushLiveBuffer();
        markIdleStatusDirty();
        if (enableIdleStatusAutoUpdates && !activeScanPromise) {
          void updateIdleStatusMessage();
        }
      } catch {
      }
    }, delay);
  };

  const readIdleStatusBase = async () => {
    try {
      const stat = await fs.stat(config.outputPath);
      const mtimeMs = Number(stat.mtimeMs || 0);
      if (mtimeMs > 0 && mtimeMs === idleStatusCache.reportMtimeMs) {
        return idleStatusCache;
      }

      const raw = await fs.readFile(config.outputPath, 'utf8');
      const parsed = JSON.parse(raw);
      const baseTotalMessages = Number(parsed?.summary?.totalMessages || 0);
      const guildName = String(parsed?.guild?.name || client.user?.username || 'Unknown Guild');
      const scanStartedAtMs = Date.parse(String(parsed?.metadata?.scannedStartedAt || '')) || 0;
      const scanFinishedAtMs = Date.parse(String(parsed?.metadata?.scannedFinishedAt || '')) || Date.now();
      const idleStartedAtMs = scanFinishedAtMs;
      const guildCreatedAtMs = Date.parse(String(parsed?.guild?.created || '')) || 0;

      idleStatusCache.reportMtimeMs = mtimeMs;
      idleStatusCache.baseTotalMessages = Math.max(0, baseTotalMessages);
      idleStatusCache.guildName = guildName;
      idleStatusCache.idleStartedAtMs = idleStartedAtMs;
      idleStatusCache.scanStartedAtMs = scanStartedAtMs;
      idleStatusCache.scanFinishedAtMs = scanFinishedAtMs;
      if (guildCreatedAtMs > 0) {
        idleStatusCache.guildCreatedAtMs = guildCreatedAtMs;
      }
      return idleStatusCache;
    } catch {
      return idleStatusCache;
    }
  };

  const readIdleTopSnapshot = async () => {
    const topRoot = path.join(path.dirname(config.outputPath), 'top');
    const readJson = async (fileName) => {
      try {
        const raw = await fs.readFile(path.join(topRoot, fileName), 'utf8');
        return JSON.parse(raw);
      } catch {
        return null;
      }
    };

    const [emoji, channel, react] = await Promise.all([
      readJson('emoji.json'),
      readJson('channel.json'),
      readJson('react.json')
    ]);

    return {
      emojis: Array.isArray(emoji?.topEmojisResolved) && emoji.topEmojisResolved.length
        ? emoji.topEmojisResolved
        : (Array.isArray(emoji?.topEmojis) ? emoji.topEmojis : []),
      channels: Array.isArray(channel?.topLocations) ? channel.topLocations : [],
      reacted: Array.isArray(react?.topReactedMessages) ? react.topReactedMessages : []
    };
  };

  const updateIdleStatusMessage = async () => {
    if (idleStatusUpdateInFlight || activeScanPromise || isShuttingDown) {
      return;
    }

    const now = Date.now();
    const minIntervalMs = 60_000;
    if (!idleStatusDirty && (now - idleStatusLastUpdatedAt) < minIntervalMs) {
      return;
    }

    idleStatusUpdateInFlight = true;
    try {
      const statusTarget = controlStore.getStatusMessage();
      if (!statusTarget?.channelId || !statusTarget?.messageId) {
        return;
      }

      const idleBase = await readIdleStatusBase();
      const persistedBacklogMessages = Number(controlStore.getLiveBacklogMessageCount?.() || 0);
      const inMemoryBacklogMessages = Number(liveBuffer.length || 0);
      const backlog = Math.max(0, persistedBacklogMessages + inMemoryBacklogMessages);
      const scanStartedAtMs = Number(idleBase.scanStartedAtMs || 0);
      const scanFinishedAtMs = Number(idleBase.scanFinishedAtMs || 0);
      const idleStartedAt = scanStartedAtMs > 0
        ? scanStartedAtMs
        : Number(idleBase.idleStartedAtMs || Date.now());
      const topSnapshot = await readIdleTopSnapshot();
      const topAmounts = controlStore.getTopAmounts?.() || { emoji: 10, channel: 5, reacts: 3, member: 5 };
      const topIgnoredIds = new Set(
        (controlStore.getTopIgnoredChannelIds?.() || []).map((id) => String(id || '').trim()).filter(Boolean)
      );
      const scopeChannelId = String(controlStore.getSingleChannelModeChannelId?.() || '').trim() || null;
      const suppressTopChannels = Boolean(scopeChannelId);
      const useCompactMode = Boolean(controlStore.getCompactMode?.());

      let report = null;
      try {
        const raw = await fs.readFile(config.outputPath, 'utf8');
        report = JSON.parse(raw);
      } catch {
        report = null;
      }

      const ensureIdleStatsRecheck = async () => {
        if (idleStatsRecheckDone || idleStatsRecheckPromise) {
          return idleStatsRecheckPromise;
        }
        const summary = report?.summary || {};
        const stats = report?.metadata?.artifactStats || {};
        const needsRecheck =
          Number(summary?.totalMessages || 0) <= 0 ||
          Number(stats?.apiPayloadBytes || 0) <= 0 ||
          (
            Number(stats?.attachmentCount || 0) > 0 &&
            Number(stats?.attachmentImageCount || 0) <= 0 &&
            Number(stats?.attachmentVideoCount || 0) <= 0 &&
            Number(stats?.attachmentOtherCount || 0) <= 0
          );
        if (!needsRecheck) {
          idleStatsRecheckDone = true;
          return null;
        }

        idleStatsRecheckPromise = (async () => {
          const checkpointTotalMessages = await sumCheckpointMessageCounts(config.checkpointsPath);
          const rebuiltStats = await rebuildArtifactStatsFromLocalMessages(config.messagesRootPath);
          if (!report || !rebuiltStats) {
            idleStatsRecheckDone = true;
            return null;
          }

          report.summary = {
            ...(report.summary || {}),
            totalMessages: Math.max(
              Number(report?.summary?.totalMessages || 0),
              Number(checkpointTotalMessages || 0),
              Number(rebuiltStats.totalMessages || 0)
            )
          };
          report.metadata = {
            ...(report.metadata || {}),
            artifactStats: {
              ...(report.metadata?.artifactStats || {}),
              apiPayloadBytes: Math.max(Number(report.metadata?.artifactStats?.apiPayloadBytes || 0), Number(rebuiltStats.apiPayloadBytes || 0)),
              attachmentCount: Math.max(Number(report.metadata?.artifactStats?.attachmentCount || 0), Number(rebuiltStats.attachmentCount || 0)),
              attachmentBytes: Math.max(Number(report.metadata?.artifactStats?.attachmentBytes || 0), Number(rebuiltStats.attachmentBytes || 0)),
              attachmentImageCount: Math.max(Number(report.metadata?.artifactStats?.attachmentImageCount || 0), Number(rebuiltStats.attachmentImageCount || 0)),
              attachmentImageBytes: Math.max(Number(report.metadata?.artifactStats?.attachmentImageBytes || 0), Number(rebuiltStats.attachmentImageBytes || 0)),
              attachmentVideoCount: Math.max(Number(report.metadata?.artifactStats?.attachmentVideoCount || 0), Number(rebuiltStats.attachmentVideoCount || 0)),
              attachmentVideoBytes: Math.max(Number(report.metadata?.artifactStats?.attachmentVideoBytes || 0), Number(rebuiltStats.attachmentVideoBytes || 0)),
              attachmentOtherCount: Math.max(Number(report.metadata?.artifactStats?.attachmentOtherCount || 0), Number(rebuiltStats.attachmentOtherCount || 0)),
              attachmentOtherBytes: Math.max(Number(report.metadata?.artifactStats?.attachmentOtherBytes || 0), Number(rebuiltStats.attachmentOtherBytes || 0)),
              gifCount: Math.max(Number(report.metadata?.artifactStats?.gifCount || 0), Number(rebuiltStats.gifCount || 0)),
              gifBytes: Math.max(Number(report.metadata?.artifactStats?.gifBytes || 0), Number(rebuiltStats.gifBytes || 0)),
              stickerCount: Math.max(Number(report.metadata?.artifactStats?.stickerCount || 0), Number(rebuiltStats.stickerCount || 0)),
              stickerBytes: Math.max(Number(report.metadata?.artifactStats?.stickerBytes || 0), Number(rebuiltStats.stickerBytes || 0)),
              emojiCount: Math.max(Number(report.metadata?.artifactStats?.emojiCount || 0), Number(rebuiltStats.emojiCount || 0)),
              reactionEmojiCount: Math.max(Number(report.metadata?.artifactStats?.reactionEmojiCount || 0), Number(rebuiltStats.reactionEmojiCount || 0)),
              uniqueEmojiCount: Math.max(Number(report.metadata?.artifactStats?.uniqueEmojiCount || 0), Number(rebuiltStats.uniqueEmojiCount || 0))
            }
          };

          await fs.writeFile(config.outputPath, JSON.stringify(report, null, 2), 'utf8');
          idleStatusCache.reportMtimeMs = 0;
          idleStatsRecheckDone = true;
          console.log('[scan][idle-recheck] Rebuilt missing updater counters from local message storage.');
          return true;
        })()
          .catch(() => null)
          .finally(() => {
            idleStatsRecheckPromise = null;
          });

        return idleStatsRecheckPromise;
      };

      await ensureIdleStatsRecheck();
      if (report) {
        const refreshed = await readJsonSafe(config.outputPath);
        if (refreshed && typeof refreshed === 'object') {
          report = refreshed;
        }
      }

      const summary = report?.summary || {};
      const statsFromReport = report?.metadata?.artifactStats || {};
      const stats = {
        historyMessagesScanned: 0,
        liveMessagesApplied: 0,
        totalEstimatedBytes: Number(summary?.totalEstimatedBytes || 0),
        emojiCount: 0,
        reactionEmojiCount: 0,
        uniqueEmojiCount: 0,
        uniqueEmojiAssetBytes: 0,
        apiPayloadBytes: 0,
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
        ...statsFromReport
      };

      let guildCreatedAtMs = Date.parse(String(report?.guild?.created || '')) || Number(idleBase.guildCreatedAtMs || 0);
      if (!(guildCreatedAtMs > 0)) {
        try {
          const guildRef = await client.guilds.fetch(config.guildId);
          guildCreatedAtMs = Number(guildRef?.createdTimestamp || 0);
          if (guildCreatedAtMs > 0) {
            idleStatusCache.guildCreatedAtMs = guildCreatedAtMs;
          }
        } catch {
          guildCreatedAtMs = 0;
        }
      }

      const content = buildStatusContent({
        guildName: String(report?.guild?.name || idleBase.guildName || client.user?.username || 'Unknown Guild'),
        guildCreatedAtMs: guildCreatedAtMs || null,
        phase: 'Idle',
        startedAt: idleStartedAt,
        phaseElapsedAtMs: scanFinishedAtMs > 0 ? scanFinishedAtMs : undefined,
        stats,
        channelsDone: Number(summary?.channelCount || 0),
        channelsTotal: Number(summary?.channelCount || 0),
        queueSize: backlog,
        liveSentMessages: backlog,
        liveMessagesApproximate: backlog > 0,
        reportSummary: {
          channelCount: Number(summary?.channelCount || 0),
          threadCount: Number(summary?.threadCount || 0),
          totalEstimatedBytes: Number(summary?.totalEstimatedBytes || 0)
        },
        targetRps: null,
        rateLimitPressurePct: null,
        threadsDone: Number(summary?.threadCount || 0),
        threadsTotal: Number(summary?.threadCount || 0),
        suppressTopChannels,
        scopeChannelId,
        scopeCreatedAtMs: null,
        topIgnoredIds,
        forceCompactMode: useCompactMode,
        topCustomEmojiOnly: Boolean(controlStore.getTopCustomEmojiOnly?.()),
        topAmounts,
        topEmojiEntries: Array.isArray(topSnapshot?.emojis) ? topSnapshot.emojis : [],
        topLocationEntries: Array.isArray(topSnapshot?.channels) ? topSnapshot.channels : [],
        topReactedMessageEntries: Array.isArray(topSnapshot?.reacted) ? topSnapshot.reacted : [],
        topPosterEntries: []
      });

      const channel = await client.channels.fetch(statusTarget.channelId);
      if (!channel?.isTextBased?.()) {
        return;
      }

      const statusMessage = await channel.messages.fetch(statusTarget.messageId);
      await statusMessage.edit({ content });
      idleStatusDirty = false;
      idleStatusLastUpdatedAt = Date.now();
    } catch {
    } finally {
      idleStatusUpdateInFlight = false;
    }
  };

  const markIdleStatusDirty = () => {
    idleStatusDirty = true;
  };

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

  const RESET_CONFIRM_EMOJI = '✅';
  const RESET_CANCEL_EMOJI = '❌';
  const RESET_CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;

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

  const parseRetryAfterMs = (error) => {
    const sec =
      error?.data?.retry_after ??
      error?.rawError?.retry_after ??
      error?.requestData?.json?.retry_after;

    if (typeof sec === 'number' && Number.isFinite(sec)) {
      return Math.max(0, sec * 1000);
    }

    const headerValue =
      error?.headers?.['retry-after'] ??
      error?.response?.headers?.['retry-after'] ??
      error?.response?.headers?.get?.('retry-after');

    const parsed = Number(headerValue);
    if (Number.isFinite(parsed)) {
      return Math.max(0, parsed * 1000);
    }

    return null;
  };

  const clearApplicationEmojiStorageStandalone = async () => {
    const parseEmojiItems = (payload) => {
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
      console.log(`[scan][reset][emoji] candidate application ids: ${unique.join(', ') || '(none)'}`);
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
      console.log(`[scan][reset][emoji] begin clear for app=${applicationId} via ${listRoute}`);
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
            return {
              status: response.status,
              body: parsed,
              headers: response.headers
            };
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
          const response = await httpCall(
            'GET',
            listRoute,
            `list application emojis (${applicationId})`
          );
          const items = parseEmojiItems(response?.body);
          console.log(`[scan][reset][emoji] listed app=${applicationId} count=${items.length}`);
          for (const emoji of items) {
            const id = String(emoji?.id || '').trim();
            if (id) {
              ids.add(id);
            }
          }
        } catch (error) {
          console.warn(`[scan][reset][emoji] list error app=${applicationId}: ${error.message}`);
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
        console.log(`[scan][reset][emoji] fixed delete wait app=${applicationId} wait=${waitMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      };

      const deleteById = async (emojiId) => {
        const route = Routes.applicationEmoji(applicationId, emojiId);

        for (let attempt = 1; attempt <= 4; attempt += 1) {
          await waitForDeleteSlot();

          try {
            await httpCall(
              'DELETE',
              route,
              `delete application emoji ${emojiId} (${applicationId})`
            );
            nextDeleteAllowedAtMs = Date.now() + fixedDeleteIntervalMs;
            console.log(`[scan][reset][emoji] deleted app=${applicationId} emoji=${emojiId} attempt=${attempt}`);
            return true;
          } catch (error) {
            const status = Number(error?.status || error?.httpStatus || 0);
            const code = Number(error?.code || error?.rawError?.code || 0);

            if (code === 10014 || code === 10008 || status === 404) {
              nextDeleteAllowedAtMs = Date.now() + fixedDeleteIntervalMs;
              console.log(`[scan][reset][emoji] already-gone app=${applicationId} emoji=${emojiId} code=${code || status}`);
              return true;
            }

            if (error?.code === '__REST_TIMEOUT__' && attempt < 4) {
              console.warn(`[scan][reset][emoji] retry timeout app=${applicationId} emoji=${emojiId} attempt=${attempt}`);
              await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
              continue;
            }

            if (status === 429 && attempt < 4) {
              const retryAfterMs = parseRetryAfterMs(error) ?? 1500;
              console.warn(`[scan][reset][emoji] retry 429 app=${applicationId} emoji=${emojiId} wait=${retryAfterMs}ms attempt=${attempt}`);
              await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
              continue;
            }

            if (attempt >= 4) {
              console.error(`[scan][reset][emoji] delete failed app=${applicationId} emoji=${emojiId} status=${status} code=${code} message=${error.message}`);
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
          return {
            applied: false,
            reason: `list-failed:${applicationId}:${error.message}`,
            clearedCount: deletedIds.size,
            applicationId
          };
        }

        if (ids.size === 0) {
          console.log(`[scan][reset][emoji] app=${applicationId} complete after pass ${pass}, deleted=${deletedIds.size}`);
          return {
            applied: true,
            clearedCount: deletedIds.size,
            passes: pass,
            applicationId
          };
        }

        if (initialRemaining == null) {
          initialRemaining = ids.size;
        }

        console.log(`[scan][reset][emoji] app=${applicationId} pass ${pass} remaining=${ids.size} deleted=${deletedIds.size}`);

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

              console.log(
                `[scan][reset][emoji] progress app=${applicationId} deleted=${deletedIds.size}/${initialRemaining || '?'} ` +
                `remaining~=${remainingEstimate} rate=${ratePerMinute.toFixed(2)}/min eta=${etaLabel}`
              );
            }
          } catch (error) {
            return {
              applied: false,
              reason: `delete-failed:${applicationId}:${emojiId}:${error.message}`,
              clearedCount: deletedIds.size,
              applicationId
            };
          }
        }
      }

      try {
        const finalIds = await fetchEmojiIdSet();
        console.log(`[scan][reset][emoji] verification app=${applicationId} remaining=${finalIds.size}`);
        if (finalIds.size > 0) {
          return {
            applied: false,
            reason: `verification-failed:${applicationId}:${finalIds.size}-remaining`,
            clearedCount: deletedIds.size,
            applicationId
          };
        }
      } catch (error) {
        console.warn(`[scan][reset][emoji] verification error app=${applicationId}: ${error.message}`);
        return {
          applied: false,
          reason: `verify-list-failed:${applicationId}:${error.message}`,
          clearedCount: deletedIds.size,
          applicationId
        };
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
      console.log(
        `[scan][reset][emoji] app result id=${applicationId} applied=${Boolean(result?.applied)} cleared=${Number(result?.clearedCount || 0)} ` +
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

    return {
      applied: true,
      clearedCount: totalCleared,
      applicationIds,
      details: results
    };
  };

  const resetEmojiStorage = async () => {
    let clearedEmojiStorage = null;
    if (typeof activeEmojiStorageReset === 'function') {
      try {
        clearedEmojiStorage = await activeEmojiStorageReset();
      } catch (error) {
        console.warn(`[scan][reset] Failed to clear application emoji storage via active scanner: ${error.message}`);
      }
    }

    if (!clearedEmojiStorage?.applied) {
      try {
        const fallbackClear = await clearApplicationEmojiStorageStandalone();
        if (fallbackClear?.applied || !clearedEmojiStorage) {
          clearedEmojiStorage = fallbackClear;
        }
      } catch (error) {
        console.warn(`[scan][reset] Failed to clear application emoji storage via fallback API path: ${error.message}`);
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
    await flushLiveBuffer();
    liveBuffer = [];
    await controlStore.drainLiveBacklog();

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
    const shouldHavePreserved =
      before.queuedDeletes > 0 || before.deferredCreates > 0 || before.mappings > 0;
    const preservationFailed =
      shouldHavePreserved &&
      (after.queuedDeletes <= 0 && after.deferredCreates <= 0 && after.mappings <= 0);
    if (preservationFailed) {
      await writeStrictResetBaselineArtifacts(config.statePath, config.checkpointsPath);
      await writeEmojiSyncState(config.emojiSyncPath, preservedEmojiSync);
    }

    return result;
  };

  const postResetUpdaterNotice = async (statusTarget, fallbackChannelId, options = {}) => {
    const content = `Data has been reset, use ${slashCommand} run to start anew.`;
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
    if (!activeScanPromise) {
      return { hadActiveScan: false };
    }

    cancelRequested = true;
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

  const writePidFile = async () => {
    await fs.mkdir(require('path').dirname(pidPath), { recursive: true });
    await fs.writeFile(pidPath, `${process.pid}\n`, 'utf8');
  };

  const removePidFile = async () => {
    try {
      await fs.unlink(pidPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn(`Failed to remove PID file (${pidPath}): ${error.message}`);
      }
    }
  };

  const gracefulShutdown = async (signal) => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    isShuttingDown = true;
    shutdownPromise = (async () => {
      console.log(`Received ${signal}; starting graceful shutdown...`);

      try {
        if (activeScanPromise) {
          cancelRequested = true;
          console.log('Waiting for active scan to stop gracefully...');
          try {
            await Promise.race([
              activeScanPromise,
              new Promise((resolve) => setTimeout(resolve, 60_000))
            ]);
            console.log('Active scan stop sequence completed.');
          } catch {
          }
        }

        await flushLiveBuffer();
        if (liveBufferFlushTimer) {
          clearTimeout(liveBufferFlushTimer);
          liveBufferFlushTimer = null;
        }
        if (idleEmojiSyncInterval) {
          clearInterval(idleEmojiSyncInterval);
          idleEmojiSyncInterval = null;
        }
        if (idleStatusUpdateInterval) {
          clearInterval(idleStatusUpdateInterval);
          idleStatusUpdateInterval = null;
        }
      } finally {
        try {
          await client.destroy();
        } catch {
        }
        await removePidFile();
      }
    })();

    return shutdownPromise;
  };

  const runIdleStartupCatchup = async () => {
    const checkpoints = await readScanState(config.checkpointsPath);
    const checkpointEntries = Object.values(checkpoints).filter((cp) => cp?.id && cp?.newestSeenId);
    if (!checkpointEntries.length) {
      return;
    }

    let catchupCount = 0;
    const catchupRecords = [];

    const guild = await client.guilds.fetch(config.guildId);
    const singleChannelModeChannelId = String(activeSingleChannelModeChannelId || '').trim() || null;

    for (const checkpoint of checkpointEntries) {
      if (
        singleChannelModeChannelId &&
        String(checkpoint.id || '') !== singleChannelModeChannelId &&
        String(checkpoint.parentId || '') !== singleChannelModeChannelId
      ) {
        continue;
      }

      if (activeIgnoredIds.has(checkpoint.id) || activeIgnoredIds.has(checkpoint.parentId)) {
        continue;
      }

      let channel;
      try {
        channel = await guild.channels.fetch(checkpoint.id);
      } catch {
        channel = null;
      }

      if (!channel || !isMessageContainerChannel(channel) || !channel.messages?.fetch) {
        continue;
      }

      try {
        const caughtMessages = await fetchCheckpointCatchupMessages(channel, checkpoint.newestSeenId);
        for (const message of caughtMessages) {
          catchupRecords.push(createIdleLiveRecord(message));
        }
        catchupCount += caughtMessages.length;
      } catch {
      }
    }

    if (catchupRecords.length) {
      await controlStore.appendLiveRecords(catchupRecords);
    }

    if (catchupCount > 0) {
      console.log(`Idle startup catchup (startup-only) added ${catchupCount} message(s) to live backlog.`);
    }
  };

  const runIdleEmojiSyncMaintenanceTick = async (trigger = 'interval') => {
    if (idleEmojiSyncInFlight || isShuttingDown || activeScanPromise) {
      return;
    }

    idleEmojiSyncInFlight = true;
    try {
      const result = await runIdleEmojiSyncMaintenance({
        ...config,
        client,
        shouldCancel: () => isShuttingDown || Boolean(activeScanPromise)
      });

      if (!result?.applied) {
        return;
      }

      const deleted = Number(result?.deleted || 0);
      const created = Number(result?.created || 0);
      const remainingDeletes = Number(result?.remainingQueuedDeletes || 0);
      const remainingCreates = Number(result?.remainingDeferredCreates || 0);
      const didWork = deleted > 0 || created > 0;
      if (didWork || trigger !== 'interval') {
        console.log(
          `[scan][emoji-sync][idle] ${trigger}: created=${created}, deleted=${deleted}, ` +
          `remaining-deletes=${remainingDeletes}, remaining-creates=${remainingCreates}`
        );
      }

      if (Array.isArray(result?.errors) && result.errors.length > 0) {
        const lastError = String(result.errors[result.errors.length - 1] || '').trim();
        if (lastError) {
          console.warn(`[scan][emoji-sync][idle] last warning: ${lastError}`);
        }
      }
    } catch (error) {
      if (error?.message === '__SCAN_CANCELLED__') {
        return;
      }
      console.warn(`[scan][emoji-sync][idle] maintenance failed: ${error.message}`);
    } finally {
      idleEmojiSyncInFlight = false;
    }
  };

  const refreshIdleScopeFromCheckpoints = async (reason = 'channel-filter-change') => {
    if (activeScanPromise || isShuttingDown) {
      return { applied: false, reason: 'scan-active-or-shutdown', added: 0 };
    }

    await flushLiveBuffer();
    liveBuffer = [];
    await controlStore.drainLiveBacklog();

    const before = Number(controlStore.getLiveBacklog().length || 0);
    await runIdleStartupCatchup();
    const after = Number(controlStore.getLiveBacklog().length || 0);

    markIdleStatusDirty();
    await updateIdleStatusMessage();
    console.log(`[scan][idle-refresh] Refreshed backlog for ${reason}. Added ${Math.max(0, after - before)} message(s).`);

    return {
      applied: true,
      reason,
      added: Math.max(0, after - before)
    };
  };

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
      const maxChecks = Math.max(
        1,
        Math.min(
          fixedMaxChecksPerLocation,
          perLocationMaxChecksCap,
          totalMessages
        )
      );
      const minChecksBeforeStop = Math.min(
        maxChecks,
        Math.max(1, fixedMinChecksBeforeStop)
      );
      const existsStreakStop = Math.min(
        maxChecks,
        Math.max(1, fixedExistStreakStop)
      );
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
      if (!locationState) {
        continue;
      }

      if (locationState.done) {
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

  const startScan = async (message) => {
    const scanCommandStartedAtMs = Date.now();
    if (activeScanPromise) {
      if (cancelRequested) {
        await message.reply('A scan stop is already in progress. Please wait for the stop confirmation message.');
      } else {
        await message.reply(`A scan is already running. Use \`${slashCommand} stop\` to stop it first.`);
      }
      return;
    }

    cancelRequested = false;
    cancelRequestedByUserId = null;

    const patchPreScanStatusPhase = async (phaseText) => {
      try {
        const scopedStatus = await controlStore.getScopedStatusMessage(Boolean(activeSingleChannelModeChannelId));
        const targetChannelId = String(scopedStatus?.channelId || effectiveStatusChannelId || '').trim();
        const targetMessageId = String(scopedStatus?.messageId || '').trim();
        if (!targetChannelId || !targetMessageId) {
          return;
        }

        const channel = await client.channels.fetch(targetChannelId);
        if (!channel?.isTextBased?.()) {
          return;
        }

        const messageRef = await channel.messages.fetch(targetMessageId);
        const oldContent = String(messageRef?.content || '').trim();
        if (!oldContent) {
          return;
        }

        const nextPhaseLine = `**Phase:** ${String(phaseText || '').trim() || 'Initializing'}`;
        let nextContent = oldContent;
        if (/\*\*Phase:\*\*.*$/m.test(nextContent)) {
          nextContent = nextContent.replace(/\*\*Phase:\*\*.*$/m, nextPhaseLine);
        } else {
          const lines = nextContent.split('\n');
          lines.splice(1, 0, nextPhaseLine);
          nextContent = lines.join('\n');
        }

        await messageRef.edit({ content: nextContent });
      } catch {
      }
    };

    const configuredUpdateChannelId = controlStore.getStatusChannelId();
    const effectiveStatusChannelId = configuredUpdateChannelId || message.channelId;
    await patchPreScanStatusPhase('Initializing - Resolving startup backlog');

    const startupReply = await message.reply('Preparing scan startup backlog...');
    scheduleMessageDeletion(startupReply, 10_000);

    await flushLiveBuffer();
    let initialLiveRecords = await controlStore.drainLiveBacklog();
    const guildForBacklogResolve = await client.guilds.fetch(config.guildId);
    const resolvedBacklog = await resolveInitialBacklogApproximation(guildForBacklogResolve, initialLiveRecords);
    initialLiveRecords = resolvedBacklog.records;
    const initialLiveMessageCount = Math.max(0, Number(resolvedBacklog.totalMessages || 0));
    const initialLiveApproximate = initialLiveMessageCount > 0 && Number(resolvedBacklog.unresolvedCount || 0) > 0;
    const startedByMention = `<@${message.author.id}>`;
    const stopMessageFor = (userId) => {
      const prefix = userId ? `<@${userId}> ` : '';
      return `${prefix}Scan stopped. You can rerun by resetting via /scan reset database or resume via /scan run`;
    };
    let stopCompletionLogged = false;
    const logStopCompletion = (userId, reason = 'cancelled') => {
      if (stopCompletionLogged) {
        return;
      }
      stopCompletionLogged = true;
      const requester = userId || 'unknown-user';
      console.log(`[scan] Stop completed. Active scan halted (${reason}, requested by ${requester}, pid=${process.pid}).`);
      console.log(`[scan] STOP CONFIRMED: scan worker is fully stopped for pid=${process.pid}; it is now safe to press Ctrl+C to exit this bot process.`);
    };

    const mergedIgnored = [...activeIgnoredIds];
    const activeSingleChannelMode = String(activeSingleChannelModeChannelId || '').trim() || null;

    const sendFinalSummary = async (content, options = {}) => {
      let targetChannel = null;
      try {
        targetChannel = await client.channels.fetch(effectiveStatusChannelId);
      } catch {
        targetChannel = null;
      }

      const autoDeleteMs = Number(options?.autoDeleteMs || 0);

      if (targetChannel?.isTextBased?.()) {
        const sent = await targetChannel.send(content);
        if (autoDeleteMs > 0) {
          scheduleMessageDeletion(sent, autoDeleteMs);
        }
        return;
      }

      const fallbackSent = await message.channel.send(`Update channel unavailable; posting summary here. ${content}`);
      if (autoDeleteMs > 0) {
        scheduleMessageDeletion(fallbackSent, autoDeleteMs);
      }
    };

    const startedReply = await message.reply(
      `Scan started. Ignored channels loaded: ${mergedIgnored.length}. Live backlog loaded: ${initialLiveRecords.length}. ` +
      `(messages: ${initialLiveMessageCount}${initialLiveApproximate ? '+' : ''}). ` +
      `Updater channel: ${effectiveStatusChannelId}. ` +
      `${activeSingleChannelMode ? `Single-channel mode: ${activeSingleChannelMode}. ` : ''}` +
      `Use \`${slashCommand} stop\` to request stop.`
    );
    scheduleMessageDeletion(startedReply, 5_000);
    console.log(`[scan] Run started by ${message.author.id} (pid=${process.pid}).`);

    activeScanPromise = runGuildScan({
      ...config,
      statusUpdateIntervalMs: runtimeStatusUpdateIntervalMs,
      statusChannelId: effectiveStatusChannelId,
      client,
      shouldCancel: () => cancelRequested,
      enableInternalRateCommand: false,
      onRequestPacerReady: (pacer) => {
        activeRequestPacer = pacer;
      },
      onStatusReporterReady: (reporter) => {
        activeStatusReporter = reporter || null;
      },
      onStatusMessageRefChanged: async (statusMessage) => {
        await controlStore.setStatusMessage(statusMessage || null, {
          scope: activeSingleChannelMode ? 'single' : 'full'
        });
      },
      onTopEmojiRefreshReady: (refreshFn) => {
        activeTopEmojiRefresh = typeof refreshFn === 'function' ? refreshFn : null;
      },
      onEmojiStorageResetReady: (resetFn) => {
        activeEmojiStorageReset = typeof resetFn === 'function' ? resetFn : null;
      },
      onLiveRecordObserved: (record) => {
        if (!record || !record.channelId) {
          return;
        }
        liveBuffer.push(record);
        if (liveBuffer.length >= 20) {
          void flushLiveBuffer().catch(() => {
          });
        } else {
          scheduleLiveBufferFlush(2000);
        }
      },
        onPostScanGapClosed: async (scanState) => {
          try {
            await runDeletionSweepAfterScanGap(scanState);
          } catch (err) {
            console.warn(`[scan][post-gap-sweep] sweep failed: ${err?.message || err}`);
          }
        },
      getCompactMode: () => Boolean(activeCompactMode),
      getTopCustomEmojiOnly: () => Boolean(activeTopCustomEmojiOnly),
      getTopAmounts: () => ({ ...activeTopAmounts }),
      dynamicIgnoredIds: activeIgnoredIds,
      dynamicTopIgnoredIds: activeTopIgnoredIds,
      onlyChannelId: activeSingleChannelMode,
      singleChannelModeChannelId: activeSingleChannelMode,
      getPersistedStatusMessage: async () => controlStore.getScopedStatusMessage(Boolean(activeSingleChannelMode)),
      initialLiveRecords,
      initialLiveMessagesApproximate: initialLiveApproximate,
      ignoredChannelIds: mergedIgnored
    })
      .then(async (output) => {
        if (output?.metadata?.cancelled) {
          const stopMentionUserId = cancelRequestedByUserId || message.author.id;
          await sendFinalSummary(stopMessageFor(stopMentionUserId), { autoDeleteMs: 5_000 });
          logStopCompletion(stopMentionUserId, 'metadata-cancelled');
          return;
        }

        const wallClockElapsedSeconds = Math.max(
          1,
          Math.floor((Date.now() - scanCommandStartedAtMs) / 1000)
        );
        const deletionSweep = await runDeletionSweep(output?.summary?.totalMessages, output?.channels);
        console.log(
          `[scan][offline-delete-sweep] checked=${deletionSweep.checked}, deleted=${deletionSweep.deleted}, ` +
          `stoppedLocations=${deletionSweep.stoppedLocations || 0}`
        );
        const elapsedSeconds = Math.max(
          wallClockElapsedSeconds,
          Math.max(1, Math.floor((Date.now() - scanCommandStartedAtMs) / 1000))
        );
        const rawThrottleBackoffMs = Number(output?.metadata?.rateLimitHandling?.throttleBackoffMs || 0);
        const throttleBackoffMs = Math.max(0, Math.min(rawThrottleBackoffMs, elapsedSeconds * 1000));
        const throttleBackoffSeconds = Math.max(0, Math.floor(throttleBackoffMs / 1000));
        const statusUrl = output?.metadata?.statusReporting?.messageUrl || null;
        const linkText = statusUrl ? ` [View full results](${statusUrl})` : '';
        await sendFinalSummary(
          `${startedByMention} Scan finished after ${formatElapsedDuration(elapsedSeconds)} ` +
          `(throttle delay: ${formatDurationAllowZero(throttleBackoffSeconds)}).${linkText}`
        );
      })
      .catch(async (error) => {
        if (error?.message === '__SCAN_CANCELLED__') {
          const stopMentionUserId = cancelRequestedByUserId || message.author.id;
          await sendFinalSummary(stopMessageFor(stopMentionUserId), { autoDeleteMs: 5_000 });
          logStopCompletion(stopMentionUserId, 'cancel-signal');
          return;
        }

        await sendFinalSummary(`${startedByMention} Scan failed: ${error.message}`);
      })
      .finally(() => {
        const stopRequestedBeforeReset = cancelRequested || Boolean(cancelRequestedByUserId);
        const stopRequesterBeforeReset = cancelRequestedByUserId || message.author.id;
        if (stopRequestedBeforeReset) {
          logStopCompletion(stopRequesterBeforeReset, 'finalized');
        }
        activeScanPromise = null;
        cancelRequested = false;
        cancelRequestedByUserId = null;
        activeRequestPacer = null;
        activeStatusReporter = null;
        activeTopEmojiRefresh = null;
        activeEmojiStorageReset = null;
        void controlStore.drainLiveBacklog().catch(() => {
        });
        markIdleStatusDirty();
        if (enableIdleStatusAutoUpdates) {
          void updateIdleStatusMessage();
        }
      });
  };

  client.on('messageCreate', async (message) => {
    if (isShuttingDown) {
      return;
    }

    if (message.author?.bot || !message.guildId || message.guildId !== config.guildId) {
      return;
    }

    const singleChannelModeChannelId = String(activeSingleChannelModeChannelId || '').trim();
    if (
      singleChannelModeChannelId &&
      message.channelId !== singleChannelModeChannelId &&
      String(message.channel?.parentId || '') !== singleChannelModeChannelId
    ) {
      return;
    }

    if (!activeScanPromise) {
      liveBuffer.push(createIdleLiveRecord(message));
      markIdleStatusDirty();
      if (liveBuffer.length >= 20) {
        try {
          await flushLiveBuffer();
          markIdleStatusDirty();
          if (enableIdleStatusAutoUpdates) {
            void updateIdleStatusMessage();
          }
        } catch {
        }
      } else {
        scheduleLiveBufferFlush(2000);
      }
    }
  });

  const runDeletionSweepAfterScanGap = async (scanState, channelsReport = []) => {
    if (!scanState?.summary?.totalMessages) return;
    await runDeletionSweep(scanState.summary.totalMessages, channelsReport || scanState.channels);
  };

  registerCommandHandler({
    client,
    config,
    controlStore,
    isShuttingDown: () => isShuttingDown,
    getActiveScanPromise: () => activeScanPromise,
    setCancelRequested: (next) => {
      cancelRequested = Boolean(next);
      if (!cancelRequested) {
        cancelRequestedByUserId = null;
      }
    },
    requestScanStop: (userId) => {
      if (!activeScanPromise) {
        return { accepted: false, alreadyRequested: false };
      }
      if (cancelRequested) {
        return { accepted: false, alreadyRequested: true };
      }
      cancelRequested = true;
      cancelRequestedByUserId = userId ? String(userId) : null;
      console.log(`[scan] Stop requested by ${cancelRequestedByUserId || 'unknown-user'}. Waiting for graceful cancellation checkpoint...`);
      return { accepted: true, alreadyRequested: false };
    },
    isCancelRequested: () => cancelRequested,
    markIdleStatusDirty,
    updateIdleStatusMessage,
    getActiveRequestPacer: () => activeRequestPacer,
    setActiveRequestPacer: (next) => {
      activeRequestPacer = next || null;
    },
    getActiveStatusReporter: () => activeStatusReporter,
    refreshActiveTopEmoji: async (options = {}) => {
      if (!activeScanPromise) {
        return { ok: false, reason: 'scan-not-running' };
      }
      if (typeof activeTopEmojiRefresh !== 'function') {
        return { ok: false, reason: 'unavailable' };
      }
      try {
        const result = await activeTopEmojiRefresh(options);
        return {
          ok: true,
          ...(result && typeof result === 'object' ? result : {})
        };
      } catch (error) {
        return {
          ok: false,
          reason: error?.message || 'refresh-failed'
        };
      }
    },
    getStatusUpdateIntervalMs: () => runtimeStatusUpdateIntervalMs,
    setStatusUpdateIntervalMs: (nextMs) => {
      const normalized = Math.max(1000, Number(nextMs || runtimeStatusUpdateIntervalMs || 5000));
      runtimeStatusUpdateIntervalMs = normalized;
      if (activeStatusReporter && typeof activeStatusReporter.setUpdateIntervalMs === 'function') {
        activeStatusReporter.setUpdateIntervalMs(normalized);
      }
      return normalized;
    },
    setActiveCompactMode: (enabled) => {
      activeCompactMode = Boolean(enabled);
      return activeCompactMode;
    },
    getActiveCompactMode: () => Boolean(activeCompactMode),
    setActiveTopCustomEmojiOnly: (enabled) => {
      activeTopCustomEmojiOnly = Boolean(enabled);
      return activeTopCustomEmojiOnly;
    },
    getActiveTopCustomEmojiOnly: () => Boolean(activeTopCustomEmojiOnly),
    setActiveTopAmount: (kind, value) => {
      const key = String(kind || '').trim().toLowerCase();
      if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
        return { ...activeTopAmounts };
      }

      const normalized = Math.max(1, Math.min(100, Math.floor(Number(value || 0))));
      if (!Number.isFinite(normalized)) {
        return { ...activeTopAmounts };
      }

      activeTopAmounts = {
        ...activeTopAmounts,
        [key]: normalized
      };
      return { ...activeTopAmounts };
    },
    getActiveTopAmounts: () => ({ ...activeTopAmounts }),
    refreshIdleScopeFromCheckpoints,
    getActiveSingleChannelModeChannelId: () => activeSingleChannelModeChannelId,
    getActiveOnlyChannelId: () => activeSingleChannelModeChannelId,
    activeTopIgnoredIds,
    setActiveSingleChannelModeChannelId: (nextChannelId) => {
      const normalized = String(nextChannelId || '').trim();
      activeSingleChannelModeChannelId = normalized || null;
      return activeSingleChannelModeChannelId;
    },
    setActiveOnlyChannelId: (nextChannelId) => {
      const normalized = String(nextChannelId || '').trim();
      activeSingleChannelModeChannelId = normalized || null;
      return activeSingleChannelModeChannelId;
    },
    startScan,
    isResetInProgress: () => resetInProgress,
    setResetInProgress: (next) => {
      resetInProgress = Boolean(next);
    },
    readPersistedStatusMessage: async () => controlStore.getScopedStatusMessage(Boolean(activeSingleChannelModeChannelId)),
    readFirstKnownScanStartMs,
    formatDiscordFullTime,
    addResetReactions,
    waitForResetReaction,
    stopActiveScanForReset,
    resetStoredScanData,
    writeStrictResetBaselineArtifacts,
    ensureFreshResetBaselineState,
    resetEmojiStorage,
    postResetUpdaterNotice,
    isValidSnowflake,
    isAdmin,
    hasAllowedRole,
    activeIgnoredIds
  });

  client.on('messageDelete', async (message) => {
    if (activeScanPromise || message?.guildId !== config.guildId) {
      return;
    }

    try {
      await flushLiveBuffer();
      await controlStore.removeLiveRecordByMessageId(message.id);
      markIdleStatusDirty();
      if (enableIdleStatusAutoUpdates) {
        void updateIdleStatusMessage();
      }
    } catch {
    }
  });


  client.once('clientReady', () => {
    console.log(`Bot is online as ${client.user?.tag || 'unknown-user'}.`);
    console.log(`Idle mode enabled. Use '${slashCommand} run' in guild ${config.guildId} to start a scan.`);
    void runIdleStartupCatchup();
    void runIdleEmojiSyncMaintenanceTick('startup');
    if (idleEmojiSyncInterval) {
      clearInterval(idleEmojiSyncInterval);
      idleEmojiSyncInterval = null;
    }
    idleEmojiSyncInterval = setInterval(() => {
      void runIdleEmojiSyncMaintenanceTick('interval');
    }, 15_000);
    if (enableIdleStatusAutoUpdates) {
      if (idleStatusUpdateInterval) {
        clearInterval(idleStatusUpdateInterval);
        idleStatusUpdateInterval = null;
      }
      idleStatusUpdateInterval = setInterval(() => {
        void updateIdleStatusMessage();
      }, Math.max(2000, Math.min(5000, runtimeStatusUpdateIntervalMs)));
      markIdleStatusDirty();
      void updateIdleStatusMessage();
    }
  });

  process.on('SIGINT', async () => {
    await gracefulShutdown('SIGINT');
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await gracefulShutdown('SIGTERM');
    process.exit(0);
  });

  await writePidFile();
  await client.login(config.token);
}

main().catch((error) => {
  console.error('Bot startup failed:', error.message);
  process.exitCode = 1;
});
