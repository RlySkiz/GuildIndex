const { command } = require('./_command');

module.exports = command({
  path: ['help'],
  slash: {
    name: 'help',
    description: 'Show scan command usage'
  },
  execute: async ({ message }) => {
    await message.reply(
      'Usage: `/scan run`, `/scan stop`, `/scan set update-rate seconds:<number>`, ' +
      '`/scan set compact enabled:<true|false>`, ' +
      '`/scan set channel channel:<channel>`, `/scan set allowed-role role:<role>`, ' +
      '`/scan set ignore-channel channel:<channel> ignored:<true|false>`, `/scan set channel-only channel:<channel>`, `/scan set channel-only-clear`, ' +
      '`/scan set read-permissions channel-id:<channelID>`, ' +
      '`/scan top emotes count:<1-100>`, `/scan top channels count:<1-100>`, `/scan top reacted count:<1-100>`, `/scan top least_used_emoji count:<1-100> days:<1-3650>`, `/scan top amount target:<emoji|channel|reacts|member> count:<1-100>`, `/scan top custom-emoji enabled:<true|false>`, `/scan top ignore channel:<channel>`, `/scan top unignore channel:<channel>`, ' +
      '`/scan data emoji`, ' +
      '`/scan reset <database|emote|settings|channels|roles>`'
    );
  }
});
