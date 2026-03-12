const { Helper } = require('../../util/Helper');
const { TopHelper } = require('./_shared');

const slash = {
  group: 'top',
  groupDescription: 'Show top known scan stats',
  name: 'reacted',
  description: 'Show top known reacted messages',
  options: [
    {
      type: 'number',
      name: 'count',
      description: 'How many reacted messages to show (1-100)',
      required: true
    }
  ],
  toParts: TopHelper.topSlashToParts('reacted')
};

async function execute({ message, count, report, usingLiveSnapshot, onlyChannelId, discordMessageMaxChars }) {
  const reacted = TopHelper.readTopReacted(report)
    .filter((entry) => {
      if (!entry.label || !Number.isFinite(entry.reactionCount) || entry.reactionCount <= 0) {
        return false;
      }
      if (!onlyChannelId) {
        return true;
      }
      return entry.channelId === onlyChannelId || entry.parentId === onlyChannelId;
    })
    .sort((a, b) => b.reactionCount - a.reactionCount)
    .slice(0, count);

  if (!reacted.length) {
    await message.reply('No known reacted-message stats are available in the current report yet.');
    return;
  }

  const liveSuffix = usingLiveSnapshot ? ' [live snapshot]' : '';
  const lines = reacted.map((entry, index) => `${index + 1}. ${entry.label} - ${Helper.formatGroupedNumber(entry.reactionCount)} reactions`);
  await TopHelper.replyWithChunkedLines(message, `Top reacted messages (requested: ${count}, available: ${reacted.length})${liveSuffix}`, lines, discordMessageMaxChars);
}

module.exports = {
  action: 'reacted',
  slash,
  execute
};
