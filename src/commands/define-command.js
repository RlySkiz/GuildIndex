function readOptionValue(interaction, option) {
  const name = option.name;
  switch (option.type) {
    case 'number':
      return interaction.options.getNumber(name, Boolean(option.required));
    case 'channel': {
      const channel = interaction.options.getChannel(name, Boolean(option.required));
      return channel ? String(channel.id) : null;
    }
    case 'role': {
      const role = interaction.options.getRole(name, Boolean(option.required));
      return role ? String(role.id) : null;
    }
    case 'boolean': {
      const value = interaction.options.getBoolean(name, Boolean(option.required));
      return value == null ? null : String(value);
    }
    case 'string':
    default:
      return interaction.options.getString(name, Boolean(option.required));
  }
}

function createDefaultToParts(path, slash) {
  return (interaction) => {
    const options = Array.isArray(slash?.options) ? slash.options : [];
    const mapped = options.map((option) => readOptionValue(interaction, option));
    return ['scan', ...path, ...mapped.filter((value) => value != null).map((value) => String(value))];
  };
}

function withSlashToParts(path, slashDefinition) {
  if (!slashDefinition) {
    return slashDefinition;
  }

  if (Array.isArray(slashDefinition)) {
    return slashDefinition.map((item) => {
      if (typeof item.toParts === 'function') {
        return item;
      }
      return {
        ...item,
        toParts: createDefaultToParts(path, item)
      };
    });
  }

  if (typeof slashDefinition.toParts === 'function') {
    return slashDefinition;
  }

  return {
    ...slashDefinition,
    toParts: createDefaultToParts(path, slashDefinition)
  };
}

function createPathMatcher(path) {
  const normalized = path.map((segment) => String(segment || '').toLowerCase());
  return ({ parts }) => normalized.every((segment, index) => (parts[index + 1] || '').toLowerCase() === segment);
}

function defineCommand(config) {
  const {
    path = [],
    slash,
    execute
  } = config || {};

  if (!Array.isArray(path) || !path.length) {
    throw new Error('defineCommand requires a non-empty path array.');
  }

  if (typeof execute !== 'function') {
    throw new Error('defineCommand requires an execute function.');
  }

  return {
    slash: withSlashToParts(path, slash),
    match: createPathMatcher(path),
    execute
  };
}

module.exports = {
  defineCommand
};
