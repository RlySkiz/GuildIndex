const fs = require('fs/promises');
const path = require('path');
const { Helper } = require('../../util/Helper');
const { AssetHelper } = require('../../util/AssetHelper');

class DataHelper {
  static ASSET_DOWNLOAD_CONCURRENCY = 8;

  static EMOJI_MATRIX_DATE_COLUMN = 'date';

  static parseCsvLine(line = '') {
    const cells = [];
    let current = '';
    let inQuotes = false;

    for (let index = 0; index < String(line || '').length; index += 1) {
      const char = line[index];
      const next = line[index + 1];

      if (char === '"') {
        if (inQuotes && next === '"') {
          current += '"';
          index += 1;
          continue;
        }

        inQuotes = !inQuotes;
        continue;
      }

      if (char === ',' && !inQuotes) {
        cells.push(current);
        current = '';
        continue;
      }

      current += char;
    }

    cells.push(current);
    return cells;
  }

  static async readCsvRows(filePath, headers = []) {
    const normalizedHeaders = Array.isArray(headers) ? headers.map((header) => String(header || '')) : [];
    const content = await Helper.readFileIfExists(filePath, 'utf8');
    if (!content) {
      return [];
    }

    const lines = String(content || '')
      .split(/\r?\n/)
      .filter((line) => String(line || '').trim().length > 0);
    if (lines.length <= 1) {
      return [];
    }

    const rows = [];
    for (const line of lines.slice(1)) {
      const values = DataHelper.parseCsvLine(line);
      const row = {};
      for (let index = 0; index < normalizedHeaders.length; index += 1) {
        row[normalizedHeaders[index]] = values[index] ?? '';
      }
      rows.push(row);
    }

    return rows;
  }

  static buildCsvValue(value) {
    const raw = value == null ? '' : String(value);
    if (!/[",\n]/.test(raw)) {
      return raw;
    }
    return `"${raw.replace(/"/g, '""')}"`;
  }

  static async writeCsv(filePath, headers = [], rows = []) {
    const normalizedHeaders = Array.isArray(headers) ? headers.map((header) => String(header || '')) : [];
    const normalizedRows = Array.isArray(rows) ? rows : [];
    const lines = [];

    if (normalizedHeaders.length) {
      lines.push(normalizedHeaders.map((value) => DataHelper.buildCsvValue(value)).join(','));
    }

    for (const row of normalizedRows) {
      const values = normalizedHeaders.map((header) => DataHelper.buildCsvValue(row?.[header]));
      lines.push(values.join(','));
    }

    await Helper.ensureParentDirectory(filePath);
    await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  }

  static formatExportProgress(progress = {}) {
    const percent = Math.max(0, Math.min(100, Math.floor(Number(progress.percent || 0))));
    const phase = String(progress.phase || 'Preparing export').trim() || 'Preparing export';
    const scannedMessages = Helper.formatGroupedNumber(progress.scannedMessages || 0);
    const processedFiles = Helper.formatGroupedNumber(progress.processedFiles || 0);
    const totalFiles = Helper.formatGroupedNumber(progress.totalFiles || 0);
    const exportedEmojiAssets = Helper.formatGroupedNumber(progress.exportedEmojiAssets || 0);
    const totalEmojiAssets = Helper.formatGroupedNumber(progress.totalEmojiAssets || 0);
    const outputBytes = Helper.formatBytes(progress.outputBytes || 0);
    return (
      `Emoji data export ${percent}%\n` +
      `Phase: ${phase}\n` +
      `Stored messages processed: ${scannedMessages}\n` +
      `Shard files: ${processedFiles}/${totalFiles}\n` +
      `Emoji assets: ${exportedEmojiAssets}/${totalEmojiAssets}\n` +
      `Output size: ${outputBytes}`
    );
  }

  static async buildExpectedAssetRelativePathById(guildEmojis = [], emojiOutputPath = '') {
    const pathsById = new Map();

    for (const emoji of Array.isArray(guildEmojis) ? guildEmojis : []) {
      const emojiId = String(emoji?.id || '').trim();
      if (!emojiId) {
        continue;
      }

      const existing = await AssetHelper.resolveExistingDiscordEmojiAssetFile(emoji, emojiOutputPath);
      const preferred = existing || AssetHelper.resolvePreferredDiscordEmojiAssetFile(emoji, emojiOutputPath);
      if (!preferred?.fileName) {
        continue;
      }

      pathsById.set(emojiId, preferred.relativePath);
    }

    return pathsById;
  }

  static async partitionExistingEmojiAssets(guildEmojis = [], emojiOutputPath) {
    const missingGuildEmojis = [];
    let existingCount = 0;

    for (const emoji of Array.isArray(guildEmojis) ? guildEmojis : []) {
      const fileName = AssetHelper.buildDiscordEmojiAssetFileName(emoji);
      if (!fileName) {
        continue;
      }
      const existing = await AssetHelper.resolveExistingDiscordEmojiAssetFile(emoji, emojiOutputPath);
      if (existing) {
        existingCount += 1;
        continue;
      }
      missingGuildEmojis.push(emoji);
    }

    return {
      existingCount,
      missingGuildEmojis
    };
  }

  static async processItemsWithConcurrency(items = [], worker, options = {}) {
    const normalizedItems = Array.isArray(items) ? items : [];
    const normalizedWorker = typeof worker === 'function' ? worker : null;
    const concurrency = Math.max(1, Math.floor(Number(options.concurrency || 1)));

    if (!normalizedWorker || !normalizedItems.length) {
      return [];
    }

    const results = new Array(normalizedItems.length);
    let nextIndex = 0;

    async function runWorker() {
      while (nextIndex < normalizedItems.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await normalizedWorker(normalizedItems[currentIndex], currentIndex);
      }
    }

    const workers = [];
    const workerCount = Math.min(concurrency, normalizedItems.length);
    for (let index = 0; index < workerCount; index += 1) {
      workers.push(runWorker());
    }

    await Promise.all(workers);
    return results;
  }

  static buildCountsCsvRows(entries = [], assetRelativePathById = new Map()) {
    return entries.map((entry) => ({
      emoji_id: String(entry.id || '').trim(),
      emoji_name: String(entry.name || '').trim(),
      animated: Boolean(entry.animated),
      count: Math.max(0, Number(entry.count || 0)),
      image_path: assetRelativePathById.get(String(entry.id || '').trim()) || ''
    }));
  }

  static buildDailyCsvRows(rows = [], assetRelativePathById = new Map()) {
    return rows.map((row) => ({
      date: String(row.date || '').trim(),
      emoji_id: String(row.emojiId || '').trim(),
      emoji_name: String(row.emojiName || '').trim(),
      animated: Boolean(row.animated),
      count: Math.max(0, Number(row.count || 0)),
      image_path: assetRelativePathById.get(String(row.emojiId || '').trim()) || ''
    }));
  }

  static buildEmojiMatrixColumnName(row = {}) {
    const emojiId = String(row?.emoji_id || row?.emojiId || '').trim();
    const emojiName = String(row?.emoji_name || row?.emojiName || '').trim();
    const baseName = emojiName || 'unknown_emoji';
    const safeName = baseName.replace(/\s+/g, '_');
    return emojiId ? `${safeName}_${emojiId}` : safeName;
  }

  static buildEmojiMatrixColumns(countRows = [], dailyRows = []) {
    const columnsById = new Map();
    const orderedIds = [];

    const register = (row = {}) => {
      const emojiId = String(row?.emoji_id || row?.emojiId || '').trim();
      if (!emojiId || columnsById.has(emojiId)) {
        return;
      }
      columnsById.set(emojiId, DataHelper.buildEmojiMatrixColumnName(row));
      orderedIds.push(emojiId);
    };

    for (const row of Array.isArray(countRows) ? countRows : []) {
      register(row);
    }

    for (const row of Array.isArray(dailyRows) ? dailyRows : []) {
      register(row);
    }

    return {
      orderedIds,
      columnsById
    };
  }

  static buildEmojiSortedByDateRows(dailyRows = [], countRows = [], options = {}) {
    const accumulative = Boolean(options.accumulative);
    const { orderedIds, columnsById } = DataHelper.buildEmojiMatrixColumns(countRows, dailyRows);
    const dayMaps = new Map();

    for (const row of Array.isArray(dailyRows) ? dailyRows : []) {
      const date = String(row?.date || '').trim();
      const emojiId = String(row?.emoji_id || row?.emojiId || '').trim();
      if (!date || !emojiId || !columnsById.has(emojiId)) {
        continue;
      }

      const current = dayMaps.get(date) || new Map();
      current.set(emojiId, Math.max(0, Number(row?.count || 0)));
      dayMaps.set(date, current);
    }

    const rows = [];
    const runningTotals = new Map();
    const sortedDates = [...dayMaps.keys()].sort();

    for (const date of sortedDates) {
      const dayMap = dayMaps.get(date) || new Map();
      const nextRow = {
        [DataHelper.EMOJI_MATRIX_DATE_COLUMN]: date
      };

      for (const emojiId of orderedIds) {
        const header = columnsById.get(emojiId);
        const dayCount = Math.max(0, Number(dayMap.get(emojiId) || 0));
        const value = accumulative
          ? Math.max(0, Number(runningTotals.get(emojiId) || 0) + dayCount)
          : dayCount;
        if (accumulative) {
          runningTotals.set(emojiId, value);
        }
        nextRow[header] = value;
      }

      rows.push(nextRow);
    }

    return {
      headers: [
        DataHelper.EMOJI_MATRIX_DATE_COLUMN,
        ...orderedIds.map((emojiId) => columnsById.get(emojiId)).filter(Boolean)
      ],
      rows
    };
  }

  static buildEmojiFrequencyRows(dailyRows = [], countRows = []) {
    const firstSeenById = new Map();
    let latestDate = '';

    for (const row of Array.isArray(dailyRows) ? dailyRows : []) {
      const emojiId = String(row?.emoji_id || row?.emojiId || '').trim();
      const date = String(row?.date || '').trim();
      if (!emojiId || !date) {
        continue;
      }

      if (!firstSeenById.has(emojiId) || date < firstSeenById.get(emojiId)) {
        firstSeenById.set(emojiId, date);
      }

      if (!latestDate || date > latestDate) {
        latestDate = date;
      }
    }

    const rows = [];
    for (const row of Array.isArray(countRows) ? countRows : []) {
      const emojiId = String(row?.emoji_id || '').trim();
      if (!emojiId) {
        continue;
      }

      const firstSeen = String(firstSeenById.get(emojiId) || '').trim();
      const firstSeenAtMs = firstSeen ? Date.parse(`${firstSeen}T00:00:00Z`) : NaN;
      const latestAtMs = latestDate ? Date.parse(`${latestDate}T00:00:00Z`) : NaN;
      const observedDays = (
        Number.isFinite(firstSeenAtMs) &&
        Number.isFinite(latestAtMs) &&
        latestAtMs >= firstSeenAtMs
      )
        ? Math.max(1, Math.floor((latestAtMs - firstSeenAtMs) / 86400000) + 1)
        : 0;
      const totalCount = Math.max(0, Number(row?.count || 0));
      const averagePerDay = observedDays > 0
        ? Number((totalCount / observedDays).toFixed(4))
        : 0;

      rows.push({
        emoji_id: emojiId,
        emoji_name: String(row?.emoji_name || '').trim(),
        animated: String(row?.animated || '').trim(),
        first_seen: firstSeen,
        through_date: latestDate,
        observed_days: observedDays,
        count: totalCount,
        average_per_day: averagePerDay,
        image_path: String(row?.image_path || '').trim()
      });
    }

    return rows.sort((left, right) => {
      const averageDiff = Number(right?.average_per_day || 0) - Number(left?.average_per_day || 0);
      if (averageDiff !== 0) {
        return averageDiff;
      }
      const countDiff = Number(right?.count || 0) - Number(left?.count || 0);
      if (countDiff !== 0) {
        return countDiff;
      }
      return String(left?.emoji_name || '').localeCompare(String(right?.emoji_name || ''));
    });
  }

  static mergeCountsCsvRows(existingRows = [], nextRows = []) {
    const merged = new Map();

    for (const row of Array.isArray(existingRows) ? existingRows : []) {
      const emojiId = String(row?.emoji_id || '').trim();
      if (!emojiId) {
        continue;
      }
      merged.set(emojiId, {
        emoji_id: emojiId,
        emoji_name: String(row?.emoji_name || '').trim(),
        animated: String(row?.animated || '').trim(),
        count: Math.max(0, Number(row?.count || 0)),
        image_path: String(row?.image_path || '').trim()
      });
    }

    for (const row of Array.isArray(nextRows) ? nextRows : []) {
      const emojiId = String(row?.emoji_id || '').trim();
      if (!emojiId) {
        continue;
      }

      const previous = merged.get(emojiId) || {};
      merged.set(emojiId, {
        emoji_id: emojiId,
        emoji_name: String(row?.emoji_name || previous.emoji_name || '').trim(),
        animated: Boolean(row?.animated),
        count: Math.max(0, Number(row?.count || 0)),
        image_path: String(row?.image_path || previous.image_path || '').trim()
      });
    }

    return [...merged.values()].sort((a, b) => {
      const countDiff = Math.max(0, Number(b?.count || 0)) - Math.max(0, Number(a?.count || 0));
      if (countDiff !== 0) {
        return countDiff;
      }
      return String(a?.emoji_name || '').localeCompare(String(b?.emoji_name || ''));
    });
  }

  static mergeDailyCsvRows(existingRows = [], nextRows = []) {
    const merged = new Map();

    const readKey = (row = {}) =>
      `${String(row?.date || '').trim()}::${String(row?.emoji_id || '').trim()}`;

    for (const row of Array.isArray(existingRows) ? existingRows : []) {
      const key = readKey(row);
      if (key === '::') {
        continue;
      }
      merged.set(key, {
        date: String(row?.date || '').trim(),
        emoji_id: String(row?.emoji_id || '').trim(),
        emoji_name: String(row?.emoji_name || '').trim(),
        animated: String(row?.animated || '').trim(),
        count: Math.max(0, Number(row?.count || 0)),
        image_path: String(row?.image_path || '').trim()
      });
    }

    for (const row of Array.isArray(nextRows) ? nextRows : []) {
      const key = readKey(row);
      if (key === '::') {
        continue;
      }
      const previous = merged.get(key) || {};
      merged.set(key, {
        date: String(row?.date || previous.date || '').trim(),
        emoji_id: String(row?.emoji_id || previous.emoji_id || '').trim(),
        emoji_name: String(row?.emoji_name || previous.emoji_name || '').trim(),
        animated: Boolean(row?.animated),
        count: Math.max(0, Number(row?.count || 0)),
        image_path: String(row?.image_path || previous.image_path || '').trim()
      });
    }

    return [...merged.values()].sort((a, b) => {
      const dateCompare = String(a?.date || '').localeCompare(String(b?.date || ''));
      if (dateCompare !== 0) {
        return dateCompare;
      }
      return String(a?.emoji_name || '').localeCompare(String(b?.emoji_name || ''));
    });
  }

  static resolveOutputPaths(guildId) {
    const normalizedGuildId = String(guildId || 'unknown-guild').trim() || 'unknown-guild';
    const outputRootPath = path.join(process.cwd(), 'output', normalizedGuildId);
    return {
      outputRootPath,
      emojiOutputPath: path.join(outputRootPath, 'emoji'),
      countsCsvPath: path.join(outputRootPath, 'emoji_counts.csv'),
      byDateCsvPath: path.join(outputRootPath, 'emoji_by_date.csv'),
      frequencyCsvPath: path.join(outputRootPath, 'emoji_frequency.csv'),
      sortedByDateCsvPath: path.join(outputRootPath, 'emoji_sorted_by_date.csv'),
      sortedByDateAccumulativeCsvPath: path.join(outputRootPath, 'emoji_sorted_by_date_accumulative.csv')
    };
  }
}

module.exports = {
  DataHelper
};
