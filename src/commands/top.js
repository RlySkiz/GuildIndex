const { command } = require('./_command');
const emotes = require('./top/emotes');
const channels = require('./top/channels');
const reacted = require('./top/reacted');
const amount = require('./top/amount');
const customEmoji = require('./top/custom-emoji');
const ignore = require('./top/ignore');
const unignore = require('./top/unignore');
const leastUsedEmoji = require('./top/least-used-emoji');
const { TopHelper } = require('./top/_shared');

const handlers = [emotes, channels, reacted, amount, customEmoji, ignore, unignore, leastUsedEmoji];
const slash = handlers.flatMap((handler) => (
  Array.isArray(handler.slash) ? handler.slash : [handler.slash]
));

function findHandler(mode) {
  return handlers.find((handler) => {
    if (handler.action === mode) {
      return true;
    }
    return Array.isArray(handler.aliases) && handler.aliases.includes(mode);
  }) || null;
}

module.exports = command({
  path: ['top'],
  slash,
  execute: async ({ message, parts, ctx }) => {
    const mode = String(parts[2] || '').trim().toLowerCase();
    const handler = findHandler(mode);
    const onlyChannelId = String(
      ctx.getActiveSingleChannelModeChannelId?.() ||
      ctx.getActiveOnlyChannelId?.() ||
      ctx.controlStore?.getSingleChannelModeChannelId?.() ||
      ctx.controlStore?.getOnlyChannelId?.() ||
      ''
    ).trim() || null;

    if (!handler) {
      await message.reply('Usage: `/scan top <emotes|channels|reacted> count:<1-100>` or `/scan top least_used_emoji count:<1-100> days:<1-3650>` or `/scan top amount target:<emoji|channel|reacts|member> count:<1-100>` or `/scan top custom-emoji enabled:<true|false>` or `/scan top <ignore|unignore> channel:<channel>`');
      return;
    }

    if (handler.requiresReport === false) {
      await handler.execute({ message, parts, ctx, onlyChannelId });
      return;
    }

    const count = TopHelper.normalizeCount(parts);
    if (!count) {
      await message.reply('Invalid count. Usage: `/scan top <emotes|channels|reacted> count:<1-100>`');
      return;
    }

    if (typeof handler.preRefresh === 'function') {
      await handler.preRefresh({ message, count, ctx });
    }

    let report;
    let usingLiveSnapshot = false;
    const isScanRunning = Boolean(ctx.getActiveScanPromise?.());

    try {
      report = await TopHelper.readTopSnapshotReport(ctx.config.outputPath, handler.action, ctx.config.guildId);
      usingLiveSnapshot = isScanRunning && Boolean(report);
      if (!report) {
        report = await TopHelper.readScanReport(ctx.config.outputPath);
        usingLiveSnapshot = false;
      }
    } catch (error) {
      await message.reply(`No scan report available yet at ${ctx.config.outputPath}. Run /scan run first. (${error.message})`);
      return;
    }

    await handler.execute({
      message,
      count,
      ctx,
      report,
      usingLiveSnapshot,
      onlyChannelId,
      discordMessageMaxChars: Number(ctx.config?.discordMessageMaxChars || 0) || undefined
    });
  }
});
