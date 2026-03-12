const fs = require('fs/promises');
const { Helper } = require('../../../../util/Helper');
const {
  normalizeId,
  resolveMessageShardFile,
  resolveLocationDirectoryRelativePath
} = require('./PathService');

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
    await Helper.ensureParentDirectory(filePath);
    await fs.appendFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }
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
  removeLocationStorage,
  appendRecordsToShards,
  appendDeletionTombstonesToShards
};
