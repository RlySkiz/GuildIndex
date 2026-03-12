const { CommandHelper } = require('../_shared');

const setLogger = CommandHelper.scopedLogger('set');

const slash = [
  {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'ignore-channel',
    description: 'Set channel blacklist state',
    options: [
      {
        type: 'channel',
        name: 'channel',
        description: 'Target channel or thread',
        required: true
      },
      {
        type: 'boolean',
        name: 'ignored',
        description: 'True to ignore channel, false to include it',
        required: true
      }
    ]
  }
];

async function execute({ message, parts, ctx }) {
  const targetId = String(parts[3] || '').trim();
  const boolToken = String(parts[4] || '').trim().toLowerCase();

  if (!ctx.isValidSnowflake(targetId)) {
    await message.reply('Invalid channel id. Usage: `/scan set ignore-channel channel:<channel> ignored:<true|false>`');
    return;
  }

  if (boolToken !== 'true' && boolToken !== 'false') {
    await message.reply('Invalid boolean value. Usage: `/scan set ignore-channel channel:<channel> ignored:<true|false>`');
    return;
  }
  const nextIgnored = boolToken === 'true';

  if (nextIgnored) {
    const result = await ctx.controlStore.addIgnoredChannelId(targetId);
    ctx.activeIgnoredIds.add(targetId);
    if (result.changed) {
      setLogger.info(
        `ignore-channel set by ${message.author?.id || 'unknown'} ` +
        `(channel=${targetId}, ignored=true, guild=${ctx.config.guildId})`
      );
      await message.reply(`Channel ${targetId} is now set to ignored.`);
    } else {
      await message.reply(`Channel ${targetId} was already ignored.`);
    }
    return;
  }

  const result = await ctx.controlStore.removeIgnoredChannelId(targetId);
  ctx.activeIgnoredIds.delete(targetId);
  if (result.changed) {
    setLogger.info(
      `ignore-channel set by ${message.author?.id || 'unknown'} ` +
      `(channel=${targetId}, ignored=false, guild=${ctx.config.guildId})`
    );
    await message.reply(`Channel ${targetId} is now set to not ignored and will resume from checkpoint cursor.`);
  } else {
    await message.reply(`Channel ${targetId} was already not ignored.`);
  }
}

module.exports = {
  action: 'ignore-channel',
  slash,
  execute
};
