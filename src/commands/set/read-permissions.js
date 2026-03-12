const { CommandHelper } = require('../_shared');
const { Helper } = require('../../util/Helper');

const setLogger = CommandHelper.scopedLogger('set');

const slash = {
  group: 'set',
  groupDescription: 'Set scan runtime options',
  name: 'read-permissions',
  description: 'Attempt to grant bot read permissions for a channel id',
  options: [
    {
      type: 'string',
      name: 'channel-id',
      description: 'Target channel ID from permission-skip log',
      required: true
    }
  ]
};

async function execute({ message, parts, ctx }) {
  const targetId = String(parts[3] || '').trim();
  if (!ctx.isValidSnowflake(targetId)) {
    await message.reply('Invalid channel id. Usage: `/scan set read-permissions channel-id:<channelID>`');
    return;
  }

  const guild = message.guild;
  if (!guild) {
    await message.reply('This command can only be used inside the configured guild.');
    return;
  }

  let botMember = guild.members?.me || null;
  if (!botMember) {
    try {
      botMember = await guild.members.fetchMe();
    } catch (error) {
      await message.reply(`Failed to resolve bot member: ${error.message}`);
      return;
    }
  }

  let channel = null;
  try {
    channel = await guild.channels.fetch(targetId);
  } catch {
    channel = null;
  }

  if (!channel) {
    await message.reply(`Channel ${targetId} was not found in this guild.`);
    return;
  }

  const beforeMissing = Helper.getMissingReadPermissions(channel, botMember);
  if (!beforeMissing.length) {
    await message.reply(`Bot already has read access in ${channel.id}.`);
    return;
  }

  try {
    await channel.permissionOverwrites.edit(botMember.id, {
      ViewChannel: true,
      ReadMessageHistory: true
    }, {
      reason: 'Requested via /scan set read-permissions'
    });
  } catch (error) {
    await message.reply(
      `Failed to set overwrite for ${channel.id}: ${error.message}. ` +
      'Grant the bot Manage Channels (or admin) and try again, or set ViewChannel + ReadMessageHistory manually.'
    );
    return;
  }

  let refreshedChannel = channel;
  try {
    refreshedChannel = await guild.channels.fetch(targetId);
  } catch {
  }

  const afterMissing = Helper.getMissingReadPermissions(refreshedChannel, botMember);
  if (!afterMissing.length) {
    setLogger.info(
      `read-permissions updated by ${message.author?.id || 'unknown'} ` +
      `(channel=${channel.id}, guild=${ctx.config.guildId})`
    );
    await message.reply(`Read permissions updated for ${channel.id}. It will be included next scan.`);
    return;
  }

  await message.reply(
    `Overwrite was updated for ${channel.id}, but bot still misses: ${afterMissing.join(', ')}. ` +
    'This usually means parent category denies are still blocking access.'
  );
}

module.exports = {
  action: 'read-permissions',
  slash,
  execute
};
