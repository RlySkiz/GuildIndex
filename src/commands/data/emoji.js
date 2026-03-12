const { Helper } = require('../../util/Helper');
const { AssetHelper } = require('../../util/AssetHelper');
const { CommandHelper } = require('../_shared');
const { DataHelper } = require('./_shared');

const dataLogger = CommandHelper.scopedLogger('data');

const COUNTS_HEADERS = ['emoji_id', 'emoji_name', 'animated', 'count', 'image_path'];
const BY_DATE_HEADERS = ['date', 'emoji_id', 'emoji_name', 'animated', 'count', 'image_path'];
const FREQUENCY_HEADERS = [
  'emoji_id',
  'emoji_name',
  'animated',
  'first_seen',
  'through_date',
  'observed_days',
  'count',
  'average_per_day',
  'image_path'
];

const slash = {
  group: 'data',
  groupDescription: 'Generate export data from stored scan state',
  name: 'emoji',
  description: 'Export emoji CSV data and local guild emoji assets',
  toParts: () => ['scan', 'data', 'emoji']
};

async function updateProgressMessage(progressMessage, payload = {}) {
  if (!progressMessage || typeof progressMessage.edit !== 'function') {
    return;
  }

  try {
    await progressMessage.edit(DataHelper.formatExportProgress(payload));
  } catch {
  }
}

async function execute({ message, ctx }) {
  let progressMessage = null;
  let progressMessageId = null;
  const abortController = new AbortController();
  const shouldCancel = () => Boolean(
    ctx.isShuttingDown?.() ||
    abortController.signal.aborted
  );
  const taskLabel = 'emoji data export';

  try {
    ctx.setActiveLongTaskLabel?.(taskLabel);
    ctx.setActiveLongTaskCancel?.(() => {
      abortController.abort();
    });

    const taskPromise = (async () => {
    const flushResult = await ctx.flushActiveScanState?.();
    const guildEmojis = await CommandHelper.fetchGuildEmojiRoster(message, ctx);
    const {
      outputRootPath,
      emojiOutputPath,
      countsCsvPath,
      byDateCsvPath,
      frequencyCsvPath,
      sortedByDateCsvPath,
      sortedByDateAccumulativeCsvPath
    } = DataHelper.resolveOutputPaths(ctx.config.guildId);

    await Helper.ensureDirectory(emojiOutputPath);

    let expectedAssetRelativePathById = await DataHelper.buildExpectedAssetRelativePathById(guildEmojis, emojiOutputPath);

    progressMessage = await message.reply(DataHelper.formatExportProgress({
      percent: 0,
      phase: flushResult?.ok ? 'Flushing active scan state' : 'Preparing export',
      scannedMessages: 0,
      processedFiles: 0,
      totalFiles: 0,
      exportedEmojiAssets: 0,
      totalEmojiAssets: guildEmojis.length,
      outputBytes: await Helper.getFileSize(outputRootPath)
    }));
    progressMessageId = String(progressMessage?.id || '').trim() || null;

    const usageResult = await CommandHelper.scanGuildEmojiUsage(ctx.config.messagesRootPath, guildEmojis, {
      collectDaily: true,
      shouldCancel,
      onProgress: async ({ processedFiles, totalFiles, scannedMessages }) => {
        const ratio = totalFiles > 0 ? processedFiles / totalFiles : 1;
        await updateProgressMessage(progressMessage, {
          percent: Math.floor(ratio * 80),
          phase: 'Scanning stored messages',
          scannedMessages,
          processedFiles,
          totalFiles,
          exportedEmojiAssets: 0,
          totalEmojiAssets: guildEmojis.length,
          outputBytes: await Helper.getFileSize(outputRootPath)
        });
      }
    });

    const sortedEntries = CommandHelper.sortUsageEntriesDescending(usageResult.entries);
    const nextCountsRows = DataHelper.buildCountsCsvRows(sortedEntries, expectedAssetRelativePathById);
    const nextByDateRows = DataHelper.buildDailyCsvRows(usageResult.dailyRows, expectedAssetRelativePathById);
    const existingCountsRows = await DataHelper.readCsvRows(countsCsvPath, COUNTS_HEADERS);
    const existingByDateRows = await DataHelper.readCsvRows(byDateCsvPath, BY_DATE_HEADERS);
    const countsRows = DataHelper.mergeCountsCsvRows(existingCountsRows, nextCountsRows);
    const byDateRows = DataHelper.mergeDailyCsvRows(existingByDateRows, nextByDateRows);
    const frequencyRows = DataHelper.buildEmojiFrequencyRows(byDateRows, countsRows);
    const sortedByDateMatrix = DataHelper.buildEmojiSortedByDateRows(byDateRows, countsRows);
    const sortedByDateAccumulativeMatrix = DataHelper.buildEmojiSortedByDateRows(byDateRows, countsRows, {
      accumulative: true
    });

    await updateProgressMessage(progressMessage, {
      percent: 84,
      phase: 'Writing CSV exports',
      scannedMessages: usageResult.scannedMessages,
      processedFiles: usageResult.processedFiles,
      totalFiles: usageResult.totalFiles,
      exportedEmojiAssets: 0,
      totalEmojiAssets: guildEmojis.length,
      outputBytes: await Helper.getFileSize(outputRootPath)
    });

    await DataHelper.writeCsv(countsCsvPath, COUNTS_HEADERS, countsRows);
    await DataHelper.writeCsv(byDateCsvPath, BY_DATE_HEADERS, byDateRows);
    await DataHelper.writeCsv(frequencyCsvPath, FREQUENCY_HEADERS, frequencyRows);
    await DataHelper.writeCsv(
      sortedByDateCsvPath,
      sortedByDateMatrix.headers,
      sortedByDateMatrix.rows
    );
    await DataHelper.writeCsv(
      sortedByDateAccumulativeCsvPath,
      sortedByDateAccumulativeMatrix.headers,
      sortedByDateAccumulativeMatrix.rows
    );

    const {
      existingCount: existingEmojiAssetCount,
      missingGuildEmojis
    } = await DataHelper.partitionExistingEmojiAssets(guildEmojis, emojiOutputPath);

    let exportedEmojiAssets = existingEmojiAssetCount;
    await updateProgressMessage(progressMessage, {
      percent: 85,
      phase: 'Downloading guild emoji assets',
      scannedMessages: usageResult.scannedMessages,
      processedFiles: usageResult.processedFiles,
      totalFiles: usageResult.totalFiles,
      exportedEmojiAssets,
      totalEmojiAssets: guildEmojis.length,
      outputBytes: await Helper.getFileSize(outputRootPath)
    });

    await DataHelper.processItemsWithConcurrency(
      missingGuildEmojis,
      async (emoji) => {
        if (shouldCancel()) {
          throw new Error('__COMMAND_CANCELLED__');
        }
        await AssetHelper.downloadDiscordEmojiAsset(emoji, emojiOutputPath, {
          signal: abortController.signal
        });
        exportedEmojiAssets += 1;
        const assetRatio = guildEmojis.length > 0 ? exportedEmojiAssets / guildEmojis.length : 1;
        await updateProgressMessage(progressMessage, {
          percent: 85 + Math.floor(assetRatio * 15),
          phase: 'Downloading guild emoji assets',
          scannedMessages: usageResult.scannedMessages,
          processedFiles: usageResult.processedFiles,
          totalFiles: usageResult.totalFiles,
          exportedEmojiAssets,
          totalEmojiAssets: guildEmojis.length,
          outputBytes: await Helper.getFileSize(outputRootPath)
        });
      },
      { concurrency: DataHelper.ASSET_DOWNLOAD_CONCURRENCY }
    );

    expectedAssetRelativePathById = await DataHelper.buildExpectedAssetRelativePathById(guildEmojis, emojiOutputPath);
    await DataHelper.writeCsv(
      countsCsvPath,
      COUNTS_HEADERS,
      DataHelper.mergeCountsCsvRows(existingCountsRows, DataHelper.buildCountsCsvRows(sortedEntries, expectedAssetRelativePathById))
    );
    await DataHelper.writeCsv(
      byDateCsvPath,
      BY_DATE_HEADERS,
      DataHelper.mergeDailyCsvRows(existingByDateRows, DataHelper.buildDailyCsvRows(usageResult.dailyRows, expectedAssetRelativePathById))
    );
    await DataHelper.writeCsv(
      frequencyCsvPath,
      FREQUENCY_HEADERS,
      DataHelper.buildEmojiFrequencyRows(
        DataHelper.mergeDailyCsvRows(existingByDateRows, DataHelper.buildDailyCsvRows(usageResult.dailyRows, expectedAssetRelativePathById)),
        DataHelper.mergeCountsCsvRows(existingCountsRows, DataHelper.buildCountsCsvRows(sortedEntries, expectedAssetRelativePathById))
      )
    );

    await updateProgressMessage(progressMessage, {
      percent: 100,
      phase: 'Export complete',
      scannedMessages: usageResult.scannedMessages,
      processedFiles: usageResult.processedFiles,
      totalFiles: usageResult.totalFiles,
      exportedEmojiAssets,
      totalEmojiAssets: guildEmojis.length,
      outputBytes: await Helper.getFileSize(outputRootPath)
    });

    dataLogger.info(
      `emoji export completed by ${message.author?.id || 'unknown'} ` +
      `(guild=${ctx.config.guildId}, scannedMessages=${usageResult.scannedMessages}, guildEmojis=${guildEmojis.length}, output=${outputRootPath})`
    );

    if (progressMessage && typeof progressMessage.delete === 'function') {
      try {
        await progressMessage.delete();
        progressMessageId = null;
      } catch {
      }
    }

    await message.reply(
      'Emoji data export complete.\n' +
      `- Stored messages processed: ${Helper.formatGroupedNumber(usageResult.scannedMessages)}\n` +
      `- Guild emoji exported: ${Helper.formatGroupedNumber(guildEmojis.length)}\n` +
      `- Output size: ${Helper.formatBytes(await Helper.getFileSize(outputRootPath))}`
    );
    })();

    ctx.setActiveLongTaskPromise?.(taskPromise);
    await taskPromise;
  } catch (error) {
    if (error?.message === '__COMMAND_CANCELLED__' || error?.name === 'AbortError') {
      dataLogger.info(
        `emoji export cancelled by shutdown/user interruption ` +
        `(guild=${ctx.config.guildId})`
      );
      if (progressMessageId && progressMessage && typeof progressMessage.edit === 'function') {
        try {
          await progressMessage.edit('Emoji data export cancelled.');
          return;
        } catch {
        }
      }
      return;
    }
    dataLogger.error(`emoji export failed: ${error?.message || error}`);
    if (progressMessageId && progressMessage && typeof progressMessage.edit === 'function') {
      try {
        await progressMessage.edit(`Emoji data export failed: ${error.message}`);
        return;
      } catch {
      }
    }

    await message.reply(`Emoji data export failed: ${error.message}`);
  } finally {
    ctx.clearActiveLongTask?.();
  }
}

module.exports = {
  action: 'emoji',
  slash,
  execute
};
