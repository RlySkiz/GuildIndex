const { command } = require('./_command');
const allowedRole = require('./set/allowed-role');
const channel = require('./set/channel');
const channelOnly = require('./set/channel-only');
const ignoreChannel = require('./set/ignore-channel');
const compact = require('./set/compact');
const rate = require('./set/rate');
const readPermissions = require('./set/read-permissions');

const handlers = [
  allowedRole,
  channel,
  channelOnly,
  ignoreChannel,
  compact,
  rate,
  readPermissions
];

const slash = handlers.flatMap((handler) => (
  Array.isArray(handler.slash) ? handler.slash : [handler.slash]
));

function findHandler(action) {
  return handlers.find((handler) => {
    if (Array.isArray(handler.actions)) {
      return handler.actions.includes(action);
    }
    return handler.action === action;
  }) || null;
}

module.exports = command({
  path: ['set'],
  slash,
  execute: async ({ message, parts, ctx }) => {
    const action = String(parts[2] || '').trim().toLowerCase();
    const handler = findHandler(action);
    if (!handler) {
      await message.reply(
        'Usage: `/scan set <allowed-role|channel|channel-only|compact|ignore-channel|update-rate|read-permissions>`'
      );
      return;
    }

    await handler.execute({ message, parts, ctx, action });
  }
});
