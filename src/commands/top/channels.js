const { Helper } = require('../../util/Helper');
const { TopHelper } = require('./_shared');

const slash = {
  group: 'top',
  groupDescription: 'Show top known scan stats',
  name: 'channels',
  description: 'Show top known channels/threads by activity',
  options: [
    {
      type: 'number',
      name: 'count',
      description: 'How many channels to show (1-100)',
      required: true
    }
  ],
  toParts: TopHelper.topSlashToParts('channels')
};

async function execute({ message, count, report, usingLiveSnapshot, onlyChannelId, discordMessageMaxChars }) {
  if (onlyChannelId) {
    await message.reply('Top channels are hidden while channel-only mode is active. Disable with `/scan set channel-only-clear`.');
    return;
  }

  const channels = TopHelper.readTopChannels(report)
    .filter((entry) => entry.label)
    .sort((a, b) => {
      if (b.messageCount !== a.messageCount) {
        return b.messageCount - a.messageCount;
      }
      return b.emojiCount - a.emojiCount;
    })
    .slice(0, count);

  if (!channels.length) {
    await message.reply('No known channel stats are available in the current report yet.');
    return;
  }

  const liveSuffix = usingLiveSnapshot ? ' [live snapshot]' : '';
  const lines = channels.map((entry, index) => (
    `${index + 1}. ${entry.label} - ${Helper.formatGroupedNumber(entry.messageCount)} msg - ${Helper.formatGroupedNumber(entry.emojiCount)} emoji`
  ));
  await TopHelper.replyWithChunkedLines(message, `Top channels (requested: ${count}, available: ${channels.length})${liveSuffix}`, lines, discordMessageMaxChars);
}

module.exports = {
  action: 'channels',
  slash,
  execute
};
