const { defineCommand } = require('./define-command');

function scheduleDelete(messageRef, delayMs) {
  if (!messageRef || typeof messageRef.delete !== 'function') {
    return;
  }

  const waitMs = Math.max(250, Number(delayMs || 0));
  setTimeout(() => {
    void messageRef.delete().catch(() => {
    });
  }, waitMs);
}

async function replyAndDelete(message, content, delayMs) {
  const sent = await message.reply(content);
  scheduleDelete(sent, delayMs);
  return sent;
}

module.exports = defineCommand({
  path: ['stop'],
  slash: {
    name: 'stop',
    description: 'Request graceful stop of active scan'
  },
  execute: async ({ message, ctx }) => {
    if (!ctx.getActiveScanPromise()) {
      await replyAndDelete(message, 'No active scan is running.', 5_000);
      return;
    }

    const requesterMention = `<@${message.author.id}>`;
    const result = typeof ctx.requestScanStop === 'function'
      ? ctx.requestScanStop(message.author.id)
      : { accepted: false, alreadyRequested: Boolean(ctx.isCancelRequested?.()) };

    if (result.alreadyRequested) {
      await replyAndDelete(message, `${requesterMention} stop was already requested. Please wait for the final "Scan stopped" confirmation.`, 5_000);
      return;
    }

    if (!result.accepted) {
      await replyAndDelete(message, 'No active scan is running.', 5_000);
      return;
    }

    await replyAndDelete(message, `${requesterMention} stop requested. Please wait; I will mention you again once the scan is fully stopped.`, 5_000);
  }
});
