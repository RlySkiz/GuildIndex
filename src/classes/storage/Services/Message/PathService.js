const path = require('path');

function normalizeId(value) {
  const text = String(value || '').trim();
  return text || null;
}

function resolveMessageShardRelativePath(record = {}) {
  const locationId = normalizeId(record.channelId || record.locationId);
  const parentId = normalizeId(record.parentId);

  if (parentId && locationId && parentId !== locationId) {
    return path.join(parentId, locationId, 'msg.jsonl');
  }

  if (locationId) {
    return path.join(locationId, 'msg.jsonl');
  }

  if (parentId) {
    return path.join(parentId, 'msg.jsonl');
  }

  return path.join('_misc', 'msg.jsonl');
}

function resolveMessageShardFile(messagesRootPath, record = {}) {
  const root = String(messagesRootPath || '').trim();
  if (!root) {
    throw new Error('messagesRootPath is required');
  }

  return path.join(root, resolveMessageShardRelativePath(record));
}

function resolveLocationDirectoryRelativePath(record = {}) {
  const locationId = normalizeId(record.channelId || record.locationId);
  const parentId = normalizeId(record.parentId);

  if (parentId && locationId && parentId !== locationId) {
    return path.join(parentId, locationId);
  }
  if (locationId) {
    return locationId;
  }
  if (parentId) {
    return parentId;
  }
  return null;
}

module.exports = {
  normalizeId,
  resolveMessageShardRelativePath,
  resolveMessageShardFile,
  resolveLocationDirectoryRelativePath
};
