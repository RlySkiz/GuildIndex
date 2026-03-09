const commandModules = require('../../../commands');
const { SlashCommandBuilder } = require('discord.js');
const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/command' });

function getSlashDefinitions() {
  return commandModules
    .flatMap((command) => {
      if (!command?.slash) {
        return [];
      }
      return Array.isArray(command.slash) ? command.slash : [command.slash];
    })
    .filter((definition) => definition && definition.name && definition.description);
}

function applySlashOption(subcommandBuilder, optionDefinition) {
  const {
    type,
    name,
    description,
    required = false,
    choices = []
  } = optionDefinition;

  const normalizeChoice = (choice) => {
    if (Array.isArray(choice) && choice.length >= 2) {
      return {
        name: String(choice[0]),
        value: choice[1]
      };
    }

    if (choice && typeof choice === 'object' && 'name' in choice && 'value' in choice) {
      return {
        name: String(choice.name),
        value: choice.value
      };
    }

    return null;
  };

  const applyChoices = (opt) => {
    for (const choice of choices) {
      const normalized = normalizeChoice(choice);
      if (!normalized) {
        continue;
      }
      opt.addChoices(normalized);
    }
  };

  if (type === 'number') {
    return subcommandBuilder.addNumberOption((opt) => {
      opt.setName(name).setDescription(description).setRequired(required);
      applyChoices(opt);
      return opt;
    });
  }

  if (type === 'channel') {
    return subcommandBuilder.addChannelOption((opt) => opt.setName(name).setDescription(description).setRequired(required));
  }

  if (type === 'role') {
    return subcommandBuilder.addRoleOption((opt) => opt.setName(name).setDescription(description).setRequired(required));
  }

  if (type === 'boolean') {
    return subcommandBuilder.addBooleanOption((opt) => opt.setName(name).setDescription(description).setRequired(required));
  }

  if (type === 'string') {
    return subcommandBuilder.addStringOption((opt) => {
      opt.setName(name).setDescription(description).setRequired(required);
      applyChoices(opt);
      return opt;
    });
  }

  return subcommandBuilder;
}

function addSlashSubcommand(subcommandBuilder, definition) {
  subcommandBuilder.setName(definition.name).setDescription(definition.description);
  const options = Array.isArray(definition.options) ? definition.options : [];
  for (const option of options) {
    applySlashOption(subcommandBuilder, option);
  }
  return subcommandBuilder;
}

function buildScanSlashCommand() {
  const slashDefinitions = getSlashDefinitions();
  const rootDefinitions = slashDefinitions.filter((definition) => !definition.group);
  const groupedDefinitions = slashDefinitions.filter((definition) => definition.group);

  const commandBuilder = new SlashCommandBuilder()
    .setName('scan')
    .setDescription('Control server scan operations');

  for (const definition of rootDefinitions) {
    commandBuilder.addSubcommand((sub) => addSlashSubcommand(sub, definition));
  }

  const byGroup = new Map();
  for (const definition of groupedDefinitions) {
    if (!byGroup.has(definition.group)) {
      byGroup.set(definition.group, {
        name: definition.group,
        description: definition.groupDescription || `${definition.group} options`,
        subcommands: []
      });
    }
    byGroup.get(definition.group).subcommands.push(definition);
  }

  for (const groupDefinition of byGroup.values()) {
    commandBuilder.addSubcommandGroup((group) => {
      group.setName(groupDefinition.name).setDescription(groupDefinition.description);
      for (const subcommandDefinition of groupDefinition.subcommands) {
        group.addSubcommand((sub) => addSlashSubcommand(sub, subcommandDefinition));
      }
      return group;
    });
  }

  return commandBuilder;
}

function buildPartsFromInteraction(interaction) {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (!subcommand) {
    return null;
  }

  const slashDefinitions = getSlashDefinitions();
  for (const definition of slashDefinitions) {
    const groupMatches = (definition.group || null) === (group || null);
    const commandMatches = definition.name === subcommand;
    if (!groupMatches || !commandMatches) {
      continue;
    }

    if (typeof definition.toParts === 'function') {
      return definition.toParts(interaction);
    }

    return group
      ? ['scan', group, subcommand]
      : ['scan', subcommand];
  }

  return null;
}

function createInteractionMessageAdapter(interaction) {
  return {
    author: interaction.user,
    member: interaction.member,
    guild: interaction.guild,
    guildId: interaction.guildId,
    channel: interaction.channel,
    channelId: interaction.channelId,
    reply: async (content) => {
      const payload = typeof content === 'string' ? { content } : content;
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply(payload);
          return interaction.fetchReply();
        }

        if (!interaction.replied && interaction.deferred) {
          const edited = await interaction.editReply(payload);
          if (edited && typeof edited === 'object' && 'id' in edited) {
            return edited;
          }
          return interaction.fetchReply();
        }

        const sent = await interaction.followUp(payload);
        if (sent && typeof sent === 'object' && 'id' in sent) {
          return sent;
        }

        return interaction.fetchReply();
      } catch (error) {
        const code = Number(error?.code || error?.rawError?.code || 0);
        if (code === 10062 || code === 40060) {
          const fallbackChannel = interaction.channel;
          if (fallbackChannel?.isTextBased?.()) {
            const fallbackContent = typeof payload?.content === 'string'
              ? payload.content
              : 'Command processed, but the interaction response expired.';
            return fallbackChannel.send(fallbackContent);
          }
          return null;
        }
        throw error;
      }
    }
  };
}

async function executeMatchedCommand({ parts, messageLike, deps }) {
  for (const command of commandModules) {
    if (!command.match({ parts })) {
      continue;
    }

    await command.execute({
      message: messageLike,
      parts,
      ctx: deps
    });
    return true;
  }

  return false;
}

async function registerSlashCommands(client, guildId) {
  if (!client.application) {
    return;
  }

  const command = buildScanSlashCommand().toJSON();
  const existing = await client.application.commands.fetch({ guildId });
  const current = existing.find((item) => item.name === 'scan');

  if (current) {
    await client.application.commands.edit(current.id, command, guildId);
    return;
  }

  await client.application.commands.create(command, guildId);
}

function registerCommandHandler(deps) {
  const {
    client,
    config,
    controlStore,
    isShuttingDown,
    isAdmin,
    hasAllowedRole
  } = deps;

  client.once('clientReady', async () => {
    try {
      await registerSlashCommands(client, config.guildId);
      logger.info(`Slash commands registered for guild ${config.guildId}. Use /scan.`);
    } catch (error) {
      logger.error(`Failed to register slash commands: ${error.message}`);
    }
  });

  client.on('interactionCreate', async (interaction) => {
    try {
      if (isShuttingDown()) {
        return;
      }

      if (!interaction.isChatInputCommand() || interaction.commandName !== 'scan') {
        return;
      }

      if (!interaction.guildId || interaction.guildId !== config.guildId) {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: 'This command is only available in the configured guild.', ephemeral: true });
        }
        return;
      }

      const allowedRoleId = controlStore.getAllowedRoleId();
      const isAuthorized = isAdmin(interaction.member) || hasAllowedRole(interaction.member, allowedRoleId);
      if (!isAuthorized) {
        const scope = allowedRoleId
          ? `Administrator or role ${allowedRoleId}`
          : 'Administrator';
        await interaction.reply({ content: `You need ${scope} permission to use scan control commands.`, ephemeral: true });
        return;
      }

      const parts = buildPartsFromInteraction(interaction);
      if (!parts) {
        await interaction.reply({ content: 'Invalid command payload.', ephemeral: true });
        return;
      }

      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply();
      }

      const messageLike = createInteractionMessageAdapter(interaction);
      await executeMatchedCommand({
        parts,
        messageLike,
        deps
      });
    } catch (error) {
      logger.error(`Interaction handling failed: ${error.message}`);
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({ content: `Command failed: ${error.message}`, ephemeral: true });
        } else {
          await interaction.followUp({ content: `Command failed: ${error.message}` });
        }
      } catch {
      }
    }
  });
}

module.exports = {
  registerCommandHandler
};
