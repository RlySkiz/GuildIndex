function attachRestRateLimitListener(context = {}) {
  const {
    client,
    requestPacer,
    recordRateLimitEvent
  } = context;

  if (!client?.rest?.on) {
    return () => {};
  }

  const handler = (rateLimitInfo) => {
    requestPacer.stats.eventCount += 1;
    if (typeof requestPacer.markRateLimit === 'function') {
      requestPacer.markRateLimit();
    }
    const timeoutMs = Number(rateLimitInfo?.timeToReset || 0);
    if (timeoutMs > 0) {
      const nextAt = Date.now() + timeoutMs + requestPacer.retryBufferMs;
      if (nextAt > requestPacer.nextAllowedAt) {
        requestPacer.nextAllowedAt = nextAt;
      }
    }

    recordRateLimitEvent({
      at: new Date().toISOString(),
      timeoutMs,
      global: Boolean(rateLimitInfo?.global),
      limit: Number(rateLimitInfo?.limit || 0),
      method: rateLimitInfo?.method || null,
      route: rateLimitInfo?.route || null,
      message: 'Discord REST rateLimited event'
    }, 'rest');
  };

  client.rest.on('rateLimited', handler);
  return () => {
    client.rest.off?.('rateLimited', handler);
  };
}

async function teardownScanRuntime(context = {}) {
  const {
    historyBackfill,
    stopStatusHeartbeat,
    config,
    removeSignalListeners,
    store,
    client,
    onMessageCreate,
    onMessageDelete,
    onChannelCreate,
    onChannelDelete,
    onThreadCreate,
    onThreadDelete,
    ownsClient,
    detachRateLimitListener
  } = context;

  historyBackfill?.stopStatusLoop?.();
  stopStatusHeartbeat?.();

  if (typeof config?.onRequestPacerReady === 'function') {
    config.onRequestPacerReady(null);
  }
  if (typeof config?.onStatusReporterReady === 'function') {
    config.onStatusReporterReady(null);
  }

  removeSignalListeners?.();
  detachRateLimitListener?.();

  await store?.close?.({ skipStateSave: true });
  client?.off?.('messageCreate', onMessageCreate);
  client?.off?.('messageDelete', onMessageDelete);
  client?.off?.('channelCreate', onChannelCreate);
  client?.off?.('channelDelete', onChannelDelete);
  client?.off?.('threadCreate', onThreadCreate);
  client?.off?.('threadDelete', onThreadDelete);
  if (ownsClient) {
    client?.destroy?.();
  }
}

module.exports = {
  attachRestRateLimitListener,
  teardownScanRuntime
};
