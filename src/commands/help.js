const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['help'],
  slash: {
    name: 'help',
    description: 'Show scan command usage'
  },
  execute: async ({ message }) => {
    await message.reply(
      'Usage: `/scan run`, `/scan stop`, `/scan set rate rps:<number>`, `/scan set update-rate seconds:<number>`, ' +
      '`/scan set compact enabled:<true|false>`, `/scan set top-amount target:<emoji|channel|reacts|member> count:<1-100>`, ' +
      '`/scan set top setting:<custom-emoji> enabled:<true|false>`, ' +
      '`/scan set update-channel channel:<channel>`, `/scan set allowed-role role:<role>`, ' +
      '`/scan set channel channel:<channel> ignored:<true|false>`, `/scan set channel-only channel:<channel>`, `/scan set channel-only-clear`, ' +
      '`/scan set top-ignore channel:<channel>`, `/scan set top-unignore channel:<channel>`, `/scan set read-permissions channel-id:<channelID>`, ' +
      '`/scan top emotes count:<1-100>`, `/scan top channels count:<1-100>`, `/scan top reacted count:<1-100>`, ' +
      '`/scan reset <database|emote|settings|channels|roles>`'
    );
  }
});
