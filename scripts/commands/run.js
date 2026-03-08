const { defineCommand } = require('./define-command');

module.exports = defineCommand({
  path: ['run'],
  slash: {
    name: 'run',
    description: 'Start a full server scan'
  },
  execute: async ({ message, ctx }) => {
    await ctx.startScan(message);
  }
});
