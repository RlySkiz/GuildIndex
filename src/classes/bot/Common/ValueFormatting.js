const { PermissionsBitField } = require('discord.js');
const { Helper } = require('../../../util/Helper');

function isAdmin(member) {
  const perms = member?.permissions;
  return Boolean(perms?.has(PermissionsBitField.Flags.Administrator));
}

function hasAllowedRole(member, allowedRoleId) {
  const normalizedRoleId = String(allowedRoleId || '').trim();
  if (!normalizedRoleId) {
    return false;
  }

  return Boolean(member?.roles?.cache?.has(normalizedRoleId));
}

function createIdleLiveRecord(message) {
  const channelId = String(message.channelId || '').trim();
  const parentId = String(message.channel?.parentId || '').trim() || null;
  const messageId = String(message.id || '').trim() || null;
  return {
    id: messageId,
    lastMessageIds: messageId ? [messageId] : [],
    channelId,
    parentId,
    totalNewMessages: 1
  };
}

module.exports = {
  isAdmin,
  hasAllowedRole,
  createIdleLiveRecord,
  isValidSnowflake: Helper.isValidSnowflake,
  parseCustomEmojiToken: Helper.parseCustomEmojiToken,
  formatBytes: Helper.formatBytes,
  formatElapsedDuration: Helper.formatElapsedDuration,
  formatDurationAllowZero: Helper.formatDurationAllowZero,
  snowflakeToBigInt: Helper.snowflakeToBigInt,
  snowflakeToTimestampMs: Helper.snowflakeToTimestampMs,
  sortMessagesDescBySnowflake: Helper.sortMessagesDescBySnowflake,
  formatDiscordFullTime: Helper.formatDiscordFullTime,
  isMessageContainerChannel: Helper.isMessageContainerChannel,
  shouldCheckDepth: Helper.shouldCheckDepth
};
