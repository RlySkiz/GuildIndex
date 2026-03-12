const { command } = require('./_command');
const emoji = require('./data/emoji');

const handlers = [emoji];
const slash = handlers.flatMap((handler) => (
  Array.isArray(handler.slash) ? handler.slash : [handler.slash]
));

function findHandler(mode) {
  return handlers.find((handler) => handler.action === mode) || null;
}

module.exports = command({
  path: ['data'],
  slash,
  execute: async ({ message, parts, ctx }) => {
    const mode = String(parts[2] || '').trim().toLowerCase();
    const handler = findHandler(mode);
    if (!handler) {
      await message.reply('Usage: `/scan data emoji`');
      return;
    }

    await handler.execute({ message, parts, ctx });
  }
});
