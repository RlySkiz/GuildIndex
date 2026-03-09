const fs = require('fs/promises');
const path = require('path');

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

module.exports = {
  listMessageShardFiles,
  readRecentStoredMessageRecordsFromShards
};
