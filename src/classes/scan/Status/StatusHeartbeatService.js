function createStatusHeartbeatService(context = {}) {
  const persistRuntimeSnapshot = typeof context.persistRuntimeSnapshot === 'function'
    ? context.persistRuntimeSnapshot
    : async () => {};
  const shouldSkipHeartbeat = typeof context.shouldSkipHeartbeat === 'function'
    ? context.shouldSkipHeartbeat
    : () => false;

  let latestStatusPayload = null;
  let heartbeatInterval = null;
  let heartbeatInFlight = false;

  const touchStatusPayloadTimestamp = (payload = {}) => {
    const content = String(payload.content || '');
    const epoch = Math.floor(Date.now() / 1000);
    const nextStamp = `_Last updated: <t:${epoch}:F> | <t:${epoch}:R>_`;
    const lines = content
      .split('\n')
      .filter((line) => !/^_Last updated: .*_$/.test(String(line || '').trim()));

    const stamped = lines.length
      ? `${lines.join('\n')}\n${nextStamp}`
      : nextStamp;
    return {
      ...payload,
      content: stamped
    };
  };

  const updateStatus = async (statusReporter, payload, force = false) => {
    latestStatusPayload = payload;
    await persistRuntimeSnapshot({ force });
    await statusReporter.update(payload, force);
  };

  const setLatestPayload = (payload) => {
    latestStatusPayload = payload;
  };

  const startHeartbeat = (statusReporter) => {
    if (!statusReporter?.enabled) {
      return;
    }

    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }

    heartbeatInterval = setInterval(async () => {
      if (heartbeatInFlight || !latestStatusPayload || !statusReporter.messageId || shouldSkipHeartbeat()) {
        return;
      }

      heartbeatInFlight = true;
      try {
        const payload = touchStatusPayloadTimestamp(latestStatusPayload);
        latestStatusPayload = payload;
        await statusReporter.update(payload, false, { heartbeat: true });
      } catch {
      } finally {
        heartbeatInFlight = false;
      }
    }, 1000);
  };

  const stopHeartbeat = () => {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  };

  return {
    updateStatus,
    setLatestPayload,
    startHeartbeat,
    stopHeartbeat
  };
}

module.exports = {
  createStatusHeartbeatService
};
