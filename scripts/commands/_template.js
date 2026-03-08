const { defineCommand } = require('./define-command');

// Also add your new command module to scripts/commands/index.js, or it will not be loaded.

module.exports = defineCommand({
  path: ['set', 'example'],
  slash: {
    group: 'set',
    groupDescription: 'Set scan runtime options',
    name: 'example',
    description: 'Example command',
    options: [
      {
        type: 'string',
        name: 'value',
        description: 'Example value',
        required: true
      }
    ]
  },
  execute: async ({ message, parts }) => {
    const value = String(parts[3] || '').trim();
    if (!value) {
      await message.reply('Missing value. Usage: `/scan set example value:<text>`');
      return;
    }

    await message.reply(`Example received: ${value}`);
  }
});
