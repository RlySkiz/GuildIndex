const appEmoji = require('./Emoji/ApplicationEmojiSyncService');
const emojiAsset = require('./Emoji/EmojiAssetService');
const emojiAssetResolution = require('./Emoji/EmojiAssetSizeResolutionService');
const emojiToken = require('./Emoji/EmojiTokenService');
const reaction = require('./Emoji/ReactionEmojiService');
const idleEmoji = require('./Emoji/IdleEmojiSyncMaintenanceService');

class Emoji {
  constructor() {
    Object.assign(this, appEmoji, emojiAsset, emojiAssetResolution, emojiToken, reaction, idleEmoji);
  }
}

const emoji = new Emoji();

module.exports = {
  Emoji,
  ...emoji
};
