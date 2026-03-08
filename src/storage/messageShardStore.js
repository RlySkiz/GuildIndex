const fs = require('fs/promises');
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

async function removeLocationStorage(messagesRootPath, record = {}, options = {}) {
  const root = String(messagesRootPath || '').trim();
  if (!root) {
    return false;
  }

  const removeParentTree = Boolean(options.removeParentTree);
  const channelId = normalizeId(record.channelId || record.locationId);
  const relativeDir = removeParentTree && channelId
    ? channelId
    : resolveLocationDirectoryRelativePath(record);
  if (!relativeDir) {
    return false;
  }

  const targetPath = path.join(root, relativeDir);
  await fs.rm(targetPath, { recursive: true, force: true });
  return true;
}

async function appendRecordsToShards(messagesRootPath, records = []) {
  const valid = Array.isArray(records) ? records.filter((record) => record && typeof record === 'object') : [];
  if (!valid.length) {
    return;
  }

  const byFile = new Map();
  for (const record of valid) {
    const filePath = resolveMessageShardFile(messagesRootPath, record);
    const current = byFile.get(filePath) || [];
    current.push(JSON.stringify(record));
    byFile.set(filePath, current);
  }

  for (const [filePath, lines] of byFile.entries()) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.appendFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }
}

async function listMessageShardFiles(messagesRootPath) {
  const files = [];

  async function walk(dirPath) {
    let entries = [];
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const absolutePath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (entry.isFile() && entry.name === 'msg.jsonl') {
        files.push(absolutePath);
      }
    }
  }

  await walk(messagesRootPath);
  return files;
}

async function readRecentStoredMessageRecordsFromShards(messagesRootPath, maxRecords = 20000) {
  const targetMax = Math.max(1, Number(maxRecords || 1));
  const output = [];
  const tombstonedIds = new Set();
  const seenMessageIds = new Set();

  const shardFiles = await listMessageShardFiles(messagesRootPath);
  if (!shardFiles.length) {
    return [];
  }

  const filesWithMtime = [];
  for (const filePath of shardFiles) {
    try {
      const stat = await fs.stat(filePath);
      filesWithMtime.push({ filePath, mtimeMs: Number(stat.mtimeMs || 0) });
    } catch {
    }
  }

  filesWithMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of filesWithMtime) {
    if (output.length >= targetMax) {
      break;
    }

    let raw = '';
    try {
      raw = await fs.readFile(item.filePath, 'utf8');
    } catch {
      continue;
    }

    const lines = raw.split('\n').filter(Boolean);
    for (let index = lines.length - 1; index >= 0 && output.length < targetMax; index -= 1) {
      try {
        const parsed = JSON.parse(lines[index]);
        if (parsed?.recordType === 'message-delete' && parsed?.id) {
          tombstonedIds.add(String(parsed.id));
          continue;
        }

        if (parsed?.recordType) {
          continue;
        }

        if (!parsed?.id || !parsed?.channelId) {
          continue;
        }

        const messageId = String(parsed.id);
        if (tombstonedIds.has(messageId) || seenMessageIds.has(messageId)) {
          continue;
        }

        seenMessageIds.add(messageId);
        output.push(parsed);
      } catch {
      }
    }
  }

  return output;
}

async function appendDeletionTombstonesToShards(messagesRootPath, records = []) {
  const valid = Array.isArray(records)
    ? records.filter((item) => item?.id && item?.channelId)
    : [];

  if (!valid.length) {
    return;
  }

  const tombstones = valid.map((entry) => ({
    recordType: 'message-delete',
    at: new Date().toISOString(),
    id: entry.id,
    channelId: entry.channelId,
    parentId: entry.parentId || null,
    source: 'post-scan-deletion-sweep'
  }));

  await appendRecordsToShards(messagesRootPath, tombstones);
}

module.exports = {
  resolveMessageShardRelativePath,
  resolveMessageShardFile,
  removeLocationStorage,
  appendRecordsToShards,
  listMessageShardFiles,
  readRecentStoredMessageRecordsFromShards,
  appendDeletionTombstonesToShards
};
