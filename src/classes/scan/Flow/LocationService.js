const { ChannelType } = require('discord.js');
const { Helper } = require('../../../util/Helper');

function sortLocationsByResumeOldestFirst(items = [], store) {
  return [...items].sort((a, b) => {
    const aCp = store.getCheckpoint(a.id);
    const bCp = store.getCheckpoint(b.id);
    const aIncomplete = Boolean(aCp && !aCp.completed && aCp.resumeBeforeId);
    const bIncomplete = Boolean(bCp && !bCp.completed && bCp.resumeBeforeId);

    if (aIncomplete !== bIncomplete) {
      return aIncomplete ? -1 : 1;
    }

    const aTs = aCp?.resumeBeforeId ? Helper.snowflakeToTimestampMs(aCp.resumeBeforeId) : Number.MAX_SAFE_INTEGER;
    const bTs = bCp?.resumeBeforeId ? Helper.snowflakeToTimestampMs(bCp.resumeBeforeId) : Number.MAX_SAFE_INTEGER;
    if (aTs !== bTs) {
      return aTs - bTs;
    }

    return (a.name || '').localeCompare(b.name || '');
  });
}

function isThreadCapableParent(channel) {
  return [
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildForum,
    ChannelType.GuildMedia
  ].includes(channel.type);
}

function isThreadOnlyParentChannel(channel) {
  return [
    ChannelType.GuildForum,
    ChannelType.GuildMedia
  ].includes(channel?.type);
}

function isMessageContainerChannel(channel) {
  if (!channel) return false;
  if (channel.isThread?.()) return false;
  return channel.isTextBased?.() && channel.type !== ChannelType.GuildForum && channel.type !== ChannelType.GuildMedia;
}

function isScannableParentChannel(channel) {
  if (!channel || channel.isThread?.()) {
    return false;
  }
  return isMessageContainerChannel(channel) || isThreadCapableParent(channel);
}

function toChannelDescriptor(channel) {
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    parentId: channel.parentId || null
  };
}

module.exports = {
  sortLocationsByResumeOldestFirst,
  isThreadCapableParent,
  isThreadOnlyParentChannel,
  isMessageContainerChannel,
  isScannableParentChannel,
  toChannelDescriptor
};
