require('dotenv').config();
const path = require('path');
const { resolveConfig } = require('../src/config');
const { runGuildScan } = require('../src/scan/scanner');

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(2)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  if (value < 1024 * 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(value / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

async function main() {
  const config = resolveConfig();

  if (!config.token) {
    throw new Error('Missing bot token. Set DISCORD_BOT_TOKEN in your .env file.');
  }

  if (!config.guildId) {
    throw new Error('Missing guild id. Set DISCORD_GUILD_ID in your .env file.');
  }

  const output = await runGuildScan(config);
  const summary = output.summary;

  console.log('Scan completed.');
  console.log(`Guild: ${output.guild.name} (${output.guild.id})`);
  console.log(`Channels: ${summary.channelCount}`);
  console.log(`Threads: ${summary.threadCount}`);
  console.log(`Total messages: ${summary.totalMessages}`);
  console.log(`Estimated size: ${formatBytes(summary.totalEstimatedBytes)} (${summary.totalEstimatedBytes} bytes)`);
  console.log(`Errors captured: ${summary.totalErrors + output.errors.length}`);
  console.log(`429 retries: ${output.metadata.rateLimitHandling.retryCount}`);
  console.log(`Rate limit events: ${output.metadata.rateLimitHandling.eventCount}`);
  console.log(`Live captured messages: ${output.metadata.liveCapture.enqueuedMessages}`);
  console.log(`Live applied in convergence: ${output.metadata.liveCapture.appliedMessages}`);
  console.log(`Live queue iterations: ${output.metadata.liveCapture.queueIterations}`);
  console.log(`Attachments: ${output.metadata.artifactStats.attachmentCount} (${formatBytes(output.metadata.artifactStats.attachmentBytes)})`);
  console.log(`GIFs: ${output.metadata.artifactStats.gifCount} (${formatBytes(output.metadata.artifactStats.gifBytes)})`);
  console.log(`Emojis: ${output.metadata.artifactStats.emojiCount} (${formatBytes(output.metadata.artifactStats.emojiBytes)})`);
  console.log(`Cancelled: ${output.metadata.cancelled ? 'yes' : 'no'}`);
  console.log(`State file: ${output.metadata.persistence.statePath}`);
  console.log(`Messages root: ${output.metadata.persistence.messagesRootPath}`);
  if (output.metadata.statusReporting?.messageUrl) {
    console.log(`Status message: ${output.metadata.statusReporting.messageUrl}`);
  }
  console.log(`Output: ${path.resolve(config.outputPath)}`);
}

main().catch((error) => {
  console.error('Scan failed:', error.message);
  process.exitCode = 1;
});
