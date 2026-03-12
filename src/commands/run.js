const { command } = require('./_command');

module.exports = command({
  path: ['run'],
  slash: {
    name: 'run',
    description: 'Start a full server scan'
  },
  execute: async ({ message, ctx }) => {
    await ctx.startScan(message);
  }
});
