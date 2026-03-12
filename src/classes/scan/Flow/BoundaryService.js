function recordBoundaryNewestCandidate(boundary = [], message = null, limit = 10) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const candidate = {
    id: String(message.id || '').trim(),
    createdTimestamp: Number(message.createdTimestamp || 0) || null
  };
  if (!candidate.id) {
    return boundary;
  }

  if (boundary.some((entry) => String(entry?.id || '') === candidate.id)) {
    return boundary;
  }

  const filtered = [
    candidate,
    ...boundary
  ];
  return filtered.slice(0, normalizedLimit);
}

function recordDeltaBoundaryNewestCandidate(boundary = [], message = null, limit = 10) {
  return recordBoundaryNewestCandidate(boundary, message, limit);
}

function recordFirstBoundaryCandidate(boundary = [], message = null, limit = 10, snowflakeToTimestampMs = null) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const seen = new Set(boundary.map((entry) => String(entry?.id || '')));
  if (seen.has(String(message.id))) {
    return boundary;
  }

  const fallbackTs = typeof snowflakeToTimestampMs === 'function'
    ? snowflakeToTimestampMs(message.id)
    : Number(message.createdTimestamp || 0);
  const createdTimestamp = Number(message.createdTimestamp || fallbackTs);
  const next = [
    ...boundary,
    {
      id: String(message.id),
      createdTimestamp: Number.isFinite(createdTimestamp) ? createdTimestamp : null
    }
  ];

  next.sort((a, b) => {
    const aTs = Number.isFinite(Number(a?.createdTimestamp)) ? Number(a.createdTimestamp) : Number.MAX_SAFE_INTEGER;
    const bTs = Number.isFinite(Number(b?.createdTimestamp)) ? Number(b.createdTimestamp) : Number.MAX_SAFE_INTEGER;
    if (aTs !== bTs) {
      return aTs - bTs;
    }
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  });

  return next.slice(0, normalizedLimit);
}

function recordRunBoundaryNewestCandidate(boundary = [], message = null, limit = 10, snowflakeToTimestampMs = null) {
  if (!message?.id) {
    return boundary;
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const id = String(message.id);
  if (boundary.some((entry) => String(entry?.id || '') === id)) {
    return boundary;
  }

  if (boundary.length >= normalizedLimit) {
    return boundary;
  }

  const fallbackTs = typeof snowflakeToTimestampMs === 'function'
    ? snowflakeToTimestampMs(message.id)
    : Number(message.createdTimestamp || 0);
  const createdTimestamp = Number(message.createdTimestamp || fallbackTs);
  return [
    ...boundary,
    {
      id,
      createdTimestamp: Number.isFinite(createdTimestamp) ? createdTimestamp : null
    }
  ];
}

function recordLastScannedCandidate(lastScanned = [], message = null, limit = 10) {
  if (!message?.id) {
    return Array.isArray(lastScanned) ? lastScanned : [];
  }

  const normalizedLimit = Math.max(1, Math.floor(Number(limit || 10)));
  const nextId = String(message.id || '').trim();
  if (!nextId) {
    return Array.isArray(lastScanned) ? lastScanned : [];
  }

  const output = [
    ...(Array.isArray(lastScanned) ? lastScanned.map((id) => String(id || '').trim()).filter(Boolean) : []),
    nextId
  ];
  return output.slice(-normalizedLimit);
}

function hasStoredBoundaryForCheckpoint(checkpoint = {}) {
  return getStoredHeadBoundaryIds(checkpoint).length > 0;
}

function getStoredHeadBoundaryIds(checkpoint = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    return [];
  }

  return Array.isArray(checkpoint.first10MessageIds)
    ? checkpoint.first10MessageIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
}

function currentHeadMatchesStoredBoundary(location = {}, checkpoint = {}) {
  const currentHeadId = String(location?.lastMessageId || '').trim();
  if (!currentHeadId) {
    return false;
  }

  return getStoredHeadBoundaryIds(checkpoint).includes(currentHeadId);
}

function resolveCheckpointHeadBoundaryAnchorId(checkpoint = {}) {
  const first10 = getStoredHeadBoundaryIds(checkpoint);
  if (first10.length > 0) {
    return first10[0];
  }

  return String(checkpoint?.newestSeenId || '').trim();
}

function resolveCheckpointNewestSeenId(checkpoint = {}) {
  const newestSeenId = String(checkpoint?.newestSeenId || '').trim();
  if (newestSeenId) {
    return newestSeenId;
  }
  const first10 = getStoredHeadBoundaryIds(checkpoint);
  return first10.length > 0 ? first10[0] : '';
}

function buildFixedDeletionSweepThreshold(totalMessages) {
  const total = Math.max(0, Number(totalMessages || 0));
  if (total <= 0) {
    return {
      maxChecks: 0,
      minChecksBeforeStop: 0,
      existsStreakStop: 0
    };
  }

  const maxChecks = Math.max(1, Math.min(1000, total));
  const minChecksBeforeStop = Math.max(1, Math.min(500, maxChecks));
  const existsStreakStop = Math.max(1, Math.min(100, maxChecks));
  return {
    maxChecks,
    minChecksBeforeStop,
    existsStreakStop
  };
}

module.exports = {
  recordBoundaryNewestCandidate,
  recordDeltaBoundaryNewestCandidate,
  recordFirstBoundaryCandidate,
  recordRunBoundaryNewestCandidate,
  recordLastScannedCandidate,
  hasStoredBoundaryForCheckpoint,
  getStoredHeadBoundaryIds,
  currentHeadMatchesStoredBoundary,
  resolveCheckpointHeadBoundaryAnchorId,
  resolveCheckpointNewestSeenId,
  buildFixedDeletionSweepThreshold
};
