const { CommandHelper } = require('../_shared');

const setLogger = CommandHelper.scopedLogger('set');

const slash = {
  group: 'set',
  groupDescription: 'Set scan runtime options',
  name: 'allowed-role',
  description: 'Set role allowed to use scan commands with admins',
  options: [
    {
      type: 'role',
      name: 'role',
      description: 'Allowed role',
      required: true
    }
  ]
};

async function execute({ message, parts, ctx }) {
  const rawRoleArg = (parts[3] || '').trim();

  if (!rawRoleArg) {
    await message.reply('Invalid role id. Usage: `/scan set allowed-role <roleID>`');
    return;
  }

  if (rawRoleArg.toLowerCase() === 'clear' || rawRoleArg.toLowerCase() === 'none') {
    await message.reply('Use `/scan reset roles` to clear the allowed role.');
    return;
  }

  const targetRoleId = rawRoleArg;
  if (!ctx.isValidSnowflake(targetRoleId)) {
    await message.reply('Invalid role id. Usage: `/scan set allowed-role <roleID>`');
    return;
  }

  const guild = message.guild;
  if (!guild) {
    await message.reply('This command can only be used inside the guild.');
    return;
  }

  let targetRole;
  try {
    targetRole = await guild.roles.fetch(targetRoleId);
  } catch {
    targetRole = null;
  }

  if (!targetRole) {
    await message.reply('Role not found in this guild.');
    return;
  }

  const result = await ctx.controlStore.setAllowedRoleId(targetRoleId);
  if (!result.changed && result.reason === 'unchanged') {
    await message.reply(`Allowed role is already set to ${targetRoleId}.`);
    return;
  }

  setLogger.info(
    `allowed-role set by ${message.author?.id || 'unknown'} ` +
    `(role=${targetRoleId}, guild=${ctx.config.guildId})`
  );

  await message.reply(`Allowed role set to ${targetRoleId}. Admins and this role can now use scan commands.`);
}

module.exports = {
  action: 'allowed-role',
  slash,
  execute
};
