const { Helper } = require('../../../../util/Helper');

function defaultControlState() {
  return {
    version: 9,
    ignoredChannelIds: [],
    topIgnoredChannelIds: [],
    compactMode: false,
    topCustomEmojiOnly: false,
    topAmounts: {
      emoji: 10,
      channel: 5,
      reacts: 3,
      member: 5
    },
    singleChannelModeChannelId: null,
    statusUpdaterChannelId: null,
    statusUpdaterMessageId: null,
    statusMessage: {
      fullScanMessageId: null,
      singleChannelMessageId: null
    },
    allowedRoleId: null,
    updatedAt: null
  };
}

function defaultChannelUpdatesState() {
  return {
    version: 4,
    updates: [],
    lastLiveCapturedAt: null,
    updatedAt: null
  };
}

function normalizeTopAmountValue(value, fallback) {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(1, Math.min(100, parsed));
}

function normalizeTopAmounts(input = {}) {
  const defaults = defaultControlState().topAmounts;
  return {
    emoji: normalizeTopAmountValue(input?.emoji, defaults.emoji),
    channel: normalizeTopAmountValue(input?.channel, defaults.channel),
    reacts: normalizeTopAmountValue(input?.reacts, defaults.reacts),
    member: normalizeTopAmountValue(input?.member, defaults.member)
  };
}

function sortMessageIdsDesc(ids = []) {
  return [...ids].sort((a, b) => {
    const aId = Helper.snowflakeToBigInt(a);
    const bId = Helper.snowflakeToBigInt(b);
    if (aId > bId) return -1;
    if (aId < bId) return 1;
    return String(a).localeCompare(String(b));
  });
}

function collectChannelUpdateBoundaryIds(record = {}) {
  const output = [];
  const seen = new Set();

  const add = (value) => {
    const normalized = String(value || '').trim();
    if (!normalized || seen.has(normalized)) {
      return;
    }
    seen.add(normalized);
    output.push(normalized);
  };

  for (const id of Array.isArray(record?.lastMessageIds) ? record.lastMessageIds : []) {
    add(id);
  }
  for (const id of Array.isArray(record?.newestMessageIds) ? record.newestMessageIds : []) {
    add(id);
  }
  add(record?.lastMessageId);

  return output;
}

function hasMeaningfulChannelUpdateRecord(record = null) {
  return Math.max(0, Number(record?.totalNewMessages || 0)) > 0 ||
    collectChannelUpdateBoundaryIds(record).length > 0;
}

function normalizeChannelUpdateRecord(record) {
  if (!record) {
    return null;
  }

  const channelId = String(record.channelId || record.id || '').trim();
  if (!channelId) {
    return null;
  }

  const parentId = String(record.parentId || '').trim() || null;
  const lastMessageIds = collectChannelUpdateBoundaryIds({
    ...record,
    lastMessageId: record.lastMessageId || record.id || null
  });
  const totalMessageSource =
    record?.totalNewMessages ??
    record?.messageCount ??
    1;
  const totalNewMessages = Math.max(0, Number(totalMessageSource));

  return {
    channelId,
    parentId,
    totalNewMessages: Number.isFinite(totalNewMessages) ? totalNewMessages : 1,
    lastMessageIds: sortMessageIdsDesc([...new Set(lastMessageIds)]).slice(0, 10)
  };
}

function mergeChannelUpdateRecords(records = []) {
  const merged = new Map();
  for (const record of records) {
    const normalized = normalizeChannelUpdateRecord(record);
    if (!normalized) {
      continue;
    }

    const key = String(normalized.channelId || '').trim();
    if (!key) {
      continue;
    }

    const existing = merged.get(key) || {
      channelId: key,
      parentId: normalized.parentId || null,
      totalNewMessages: 0,
      lastMessageIds: []
    };

    existing.parentId = normalized.parentId || existing.parentId || null;
    existing.totalNewMessages += Math.max(0, Number(normalized.totalNewMessages || 0));
    existing.lastMessageIds = sortMessageIdsDesc([
      ...(Array.isArray(existing.lastMessageIds) ? existing.lastMessageIds : []),
      ...(Array.isArray(normalized.lastMessageIds) ? normalized.lastMessageIds : [])
    ]).slice(0, 10);
    merged.set(key, existing);
  }

  return [...merged.values()];
}

function normalizeChannelUpdateRecords(records = []) {
  return mergeChannelUpdateRecords(Array.isArray(records) ? records : []);
}

function indexChannelUpdateRecords(records = []) {
  const byLocation = new Map();
  for (const record of normalizeChannelUpdateRecords(records)) {
    const locationId = String(record?.channelId || '').trim();
    if (!locationId) {
      continue;
    }
    byLocation.set(locationId, record);
  }
  return byLocation;
}

function normalizeSettings(parsed = {}) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  return {
    version: Number(defaultControlState().version),
    ignoredChannelIds: Array.isArray(raw?.ignoredChannelIds)
      ? raw.ignoredChannelIds.map((id) => String(id)).filter(Boolean)
      : [],
    topIgnoredChannelIds: Array.isArray(raw?.topIgnoredChannelIds)
      ? raw.topIgnoredChannelIds.map((id) => String(id)).filter(Boolean)
      : [],
    compactMode: Boolean(raw?.compactMode),
    topCustomEmojiOnly: Boolean(raw?.topCustomEmojiOnly),
    topAmounts: normalizeTopAmounts(raw?.topAmounts || {}),
    singleChannelModeChannelId: raw?.singleChannelModeChannelId
      ? String(raw.singleChannelModeChannelId).trim()
      : (raw?.onlyChannelId ? String(raw.onlyChannelId).trim() : null),
    statusUpdaterChannelId: raw?.statusUpdaterChannelId
      ? String(raw.statusUpdaterChannelId).trim()
      : (raw?.statusChannelId ? String(raw.statusChannelId).trim() : null),
    statusUpdaterMessageId: raw?.statusUpdaterMessageId
      ? String(raw.statusUpdaterMessageId).trim()
      : (raw?.statusMessage?.messageId ? String(raw.statusMessage.messageId).trim() : null),
    statusMessage: {
      fullScanMessageId: String(
        raw?.statusMessage?.fullScanMessageId ||
        raw?.statusUpdaterMessageId ||
        raw?.statusMessage?.messageId ||
        ''
      ).trim() || null,
      singleChannelMessageId: String(raw?.statusMessage?.singleChannelMessageId || '').trim() || null
    },
    allowedRoleId: raw?.allowedRoleId ? String(raw.allowedRoleId).trim() : null,
    updatedAt: raw?.updatedAt ? String(raw.updatedAt) : null
  };
}

function normalizeChannelUpdates(parsed = {}) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const updates = Array.isArray(raw?.updates)
    ? raw.updates
    : (Array.isArray(raw?.liveBacklog) ? raw.liveBacklog : []);
  return {
    version: Number(defaultChannelUpdatesState().version),
    updates: mergeChannelUpdateRecords(updates),
    lastLiveCapturedAt: raw?.lastLiveCapturedAt ? String(raw.lastLiveCapturedAt) : null,
    updatedAt: raw?.updatedAt ? String(raw.updatedAt) : null
  };
}

function buildLiveBacklogCounts(channelUpdates = {}) {
  const counts = {};
  for (const record of Array.isArray(channelUpdates?.updates) ? channelUpdates.updates : []) {
    const locationId = String(record?.channelId || '').trim();
    if (!locationId) {
      continue;
    }
    counts[locationId] = Number(counts[locationId] || 0) + Math.max(0, Number(record.totalNewMessages || 0));
  }
  return counts;
}

module.exports = {
  defaultControlState,
  defaultChannelUpdatesState,
  normalizeTopAmountValue,
  normalizeTopAmounts,
  collectChannelUpdateBoundaryIds,
  hasMeaningfulChannelUpdateRecord,
  normalizeChannelUpdateRecord,
  sortMessageIdsDesc,
  mergeChannelUpdateRecords,
  normalizeChannelUpdateRecords,
  indexChannelUpdateRecords,
  normalizeSettings,
  normalizeChannelUpdates,
  buildLiveBacklogCounts
};
