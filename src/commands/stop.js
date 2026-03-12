const { command } = require('./_command');
const { CommandHelper } = require('./_shared');

module.exports = command({
  path: ['stop'],
  slash: {
    name: 'stop',
    description: 'Request graceful stop of active scan'
  },
  execute: async ({ message, ctx }) => {
    if (!ctx.getActiveScanPromise()) {
      await CommandHelper.replyAndDelete(message, 'No active scan is running.', 5_000);
      return;
    }

    const requesterMention = `<@${message.author.id}>`;
    const result = typeof ctx.requestScanStop === 'function'
      ? ctx.requestScanStop(message.author.id)
      : { accepted: false, alreadyRequested: Boolean(ctx.isCancelRequested?.()) };

    if (result.alreadyRequested) {
      await CommandHelper.replyAndDelete(message, `${requesterMention} stop was already requested. Please wait for the final "Scan stopped" confirmation.`, 5_000);
      return;
    }

    if (!result.accepted) {
      await CommandHelper.replyAndDelete(message, 'No active scan is running.', 5_000);
      return;
    }

    await CommandHelper.replyAndDelete(message, `${requesterMention} stop requested. Please wait; I will mention you again once the scan is fully stopped.`, 5_000);
  }
});
