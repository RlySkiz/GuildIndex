function touchUpdatedAt(target = {}) {
  return {
    ...target,
    updatedAt: new Date().toISOString()
  };
}

function setSingleChannelModeChannelId(settings = {}, channelId) {
  const normalized = String(channelId || '').trim();
  if (!normalized) {
    if (!settings.singleChannelModeChannelId) {
      return { changed: false, channelId: null, reason: 'unchanged', settings };
    }
    return {
      changed: true,
      channelId: null,
      settings: touchUpdatedAt({
        ...settings,
        singleChannelModeChannelId: null
      })
    };
  }

  if (settings.singleChannelModeChannelId === normalized) {
    return { changed: false, channelId: normalized, reason: 'unchanged', settings };
  }

  return {
    changed: true,
    channelId: normalized,
    settings: touchUpdatedAt({
      ...settings,
      singleChannelModeChannelId: normalized
    })
  };
}

function setStatusChannelId(settings = {}, channelId) {
  const normalized = String(channelId || '').trim();
  if (!normalized) {
    return {
      changed: true,
      channelId: null,
      settings: touchUpdatedAt({
        ...settings,
        statusUpdaterChannelId: null
      })
    };
  }

  if (settings.statusUpdaterChannelId === normalized) {
    return { changed: false, channelId: normalized, reason: 'unchanged', settings };
  }

  return {
    changed: true,
    channelId: normalized,
    settings: touchUpdatedAt({
      ...settings,
      statusUpdaterChannelId: normalized,
      statusUpdaterMessageId: null,
      statusMessage: {
        ...(settings.statusMessage || {}),
        fullScanMessageId: null,
        singleChannelMessageId: null
      }
    })
  };
}

function setStatusMessage(settings = {}, statusMessage, options = {}) {
  const scope = options?.scope === 'single' ? 'single' : 'full';
  if (!statusMessage || typeof statusMessage !== 'object') {
    const nextSettings = scope === 'single'
      ? {
          ...settings,
          statusMessage: {
            ...(settings.statusMessage || {}),
            singleChannelMessageId: null
          }
        }
      : {
          ...settings,
          statusUpdaterMessageId: null,
          statusMessage: {
            ...(settings.statusMessage || {}),
            fullScanMessageId: null
          }
        };
    return {
      changed: true,
      statusMessage: null,
      settings: touchUpdatedAt(nextSettings)
    };
  }

  const channelId = statusMessage.channelId ? String(statusMessage.channelId).trim() : '';
  const messageId = statusMessage.messageId ? String(statusMessage.messageId).trim() : '';
  if (!channelId || !messageId) {
    return { changed: false, reason: 'invalid-status-message', settings };
  }

  const nextSettings = touchUpdatedAt({
    ...settings,
    statusUpdaterChannelId: channelId || settings.statusUpdaterChannelId || null,
    statusUpdaterMessageId: scope === 'full' ? messageId : settings.statusUpdaterMessageId || null,
    statusMessage: {
      ...(settings.statusMessage || {}),
      fullScanMessageId: scope === 'full'
        ? messageId
        : String(settings?.statusMessage?.fullScanMessageId || '').trim() || null,
      singleChannelMessageId: scope === 'single'
        ? messageId
        : String(settings?.statusMessage?.singleChannelMessageId || '').trim() || null
    }
  });

  return {
    changed: true,
    settings: nextSettings,
    statusMessage: {
      guildId: statusMessage.guildId ? String(statusMessage.guildId) : null,
      channelId,
      messageId,
      messageUrl: statusMessage.messageUrl ? String(statusMessage.messageUrl) : null,
      updatedAt: nextSettings.updatedAt
    }
  };
}

function setNullableIdField(settings = {}, fieldName, value, resultKey) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return {
      changed: true,
      [resultKey]: null,
      settings: touchUpdatedAt({
        ...settings,
        [fieldName]: null
      })
    };
  }

  if (settings[fieldName] === normalized) {
    return { changed: false, [resultKey]: normalized, reason: 'unchanged', settings };
  }

  return {
    changed: true,
    [resultKey]: normalized,
    settings: touchUpdatedAt({
      ...settings,
      [fieldName]: normalized
    })
  };
}

function setBooleanField(settings = {}, fieldName, value, resultKey) {
  const next = Boolean(value);
  if (Boolean(settings[fieldName]) === next) {
    return { changed: false, [resultKey]: next, reason: 'unchanged', settings };
  }

  return {
    changed: true,
    [resultKey]: next,
    settings: touchUpdatedAt({
      ...settings,
      [fieldName]: next
    })
  };
}

function setTopAmount(settings = {}, currentTopAmounts = {}, kind, value) {
  const key = String(kind || '').trim().toLowerCase();
  if (!['emoji', 'channel', 'reacts', 'member'].includes(key)) {
    return { changed: false, reason: 'invalid-kind', settings };
  }

  const nextValue = Math.floor(Number(value));
  if (!Number.isFinite(nextValue)) {
    return { changed: false, reason: 'invalid-value', settings };
  }

  const normalizedValue = Math.max(1, Math.min(100, nextValue));
  if (Number(currentTopAmounts[key]) === Number(normalizedValue)) {
    return { changed: false, reason: 'unchanged', kind: key, value: Number(normalizedValue), settings };
  }

  return {
    changed: true,
    kind: key,
    value: Number(normalizedValue),
    settings: touchUpdatedAt({
      ...settings,
      topAmounts: {
        ...currentTopAmounts,
        [key]: Number(normalizedValue)
      }
    })
  };
}

function appendIgnoredId(list = [], channelId) {
  const normalized = String(channelId || '').trim();
  if (!normalized) {
    return { changed: false, reason: 'invalid-id', list };
  }
  if (list.includes(normalized)) {
    return { changed: false, reason: 'already-exists', list };
  }
  return {
    changed: true,
    list: [...list, normalized]
  };
}

function removeIgnoredId(list = [], channelId) {
  const normalized = String(channelId || '').trim();
  const next = list.filter((id) => id !== normalized);
  if (next.length === list.length) {
    return { changed: false, reason: 'not-found', list };
  }
  return {
    changed: true,
    list: next
  };
}

module.exports = {
  touchUpdatedAt,
  setSingleChannelModeChannelId,
  setStatusChannelId,
  setStatusMessage,
  setNullableIdField,
  setBooleanField,
  setTopAmount,
  appendIgnoredId,
  removeIgnoredId
};
