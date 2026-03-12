const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'scan/status' });

function createStatusMessageHandler(context = {}) {
  const {
    client,
    guildId,
    channelId,
    requestPacer,
    scanOptions,
    updateIntervalMs,
    onMessageRefChanged,
    executeWithRateLimitRetry,
    canUseExternalEmojisInChannel
  } = context;

  const shouldReplaceStatusMessageOnError = (error) => {
    const code = Number(error?.code || error?.rawError?.code || 0);
    return code === 10008 || code === 10003 || code === 50001 || code === 50013;
  };

  return {
    enabled: Boolean(channelId),
    channelId,
    channel: null,
    canUseExternalEmojis: false,
    messageId: null,
    messageUrl: null,
    lastSentAt: 0,
    lastContentSentAt: 0,
    lastHeartbeatSentAt: 0,
    minIntervalMs: Math.max(1000, Number(updateIntervalMs || 5000)),
    updateInFlight: false,
    pendingUpdate: null,
    setUpdateIntervalMs(nextMs) {
      this.minIntervalMs = Math.max(1000, Number(nextMs || this.minIntervalMs || 5000));
      return this.minIntervalMs;
    },
    getUpdateIntervalMs() {
      return this.minIntervalMs;
    },
    async init(initialPayload, persistedStatusMessage = null) {
      if (!this.enabled) return;

      const guild = await executeWithRateLimitRetry(
        () => client.guilds.fetch(guildId),
        requestPacer,
        scanOptions
      );

      const channel = await executeWithRateLimitRetry(
        () => guild.channels.fetch(channelId),
        requestPacer,
        scanOptions
      );

      if (!channel?.isTextBased?.()) {
        throw new Error(`Status channel ${channelId} is not text-based.`);
      }
      this.channel = channel;
      this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

      if (persistedStatusMessage?.messageId) {
        try {
          const existing = await executeWithRateLimitRetry(
            () => channel.messages.fetch(persistedStatusMessage.messageId),
            requestPacer,
            scanOptions
          );
          await executeWithRateLimitRetry(
            () => existing.edit(initialPayload),
            requestPacer,
            scanOptions
          );

          this.messageId = existing.id;
          this.messageUrl = existing.url;
          this.lastSentAt = Date.now();
          this.lastContentSentAt = this.lastSentAt;
          if (typeof onMessageRefChanged === 'function') {
            await onMessageRefChanged({
              channelId: this.channelId,
              messageId: this.messageId,
              messageUrl: this.messageUrl
            });
          }
          return;
        } catch (error) {
          if (!shouldReplaceStatusMessageOnError(error)) {
            throw new Error(`Failed to reuse persisted updater message: ${error.message}`);
          }
          logger.warn(`Persisted updater message is not reusable; creating a fresh one: ${error.message}`);
        }
      }

      const message = await executeWithRateLimitRetry(
        () => channel.send(initialPayload),
        requestPacer,
        scanOptions
      );

      this.messageId = message.id;
      this.messageUrl = message.url;
      this.lastSentAt = Date.now();
      this.lastContentSentAt = this.lastSentAt;
      if (typeof onMessageRefChanged === 'function') {
        await onMessageRefChanged({
          channelId: this.channelId,
          messageId: this.messageId,
          messageUrl: this.messageUrl
        });
      }
    },
    async update(payload, force = false, options = {}) {
      if (!this.enabled) return;

      const existingPending = this.pendingUpdate;
      const nextHeartbeat = Boolean(options?.heartbeat);
      this.pendingUpdate = {
        payload,
        force: Boolean(force || existingPending?.force),
        heartbeat: Boolean(existingPending?.heartbeat) && nextHeartbeat
      };
      if (!existingPending) {
        this.pendingUpdate.heartbeat = nextHeartbeat;
      }

      if (this.updateInFlight) {
        return;
      }

      this.updateInFlight = true;
      try {
        while (this.pendingUpdate) {
          const nextUpdate = this.pendingUpdate;
          this.pendingUpdate = null;

          const nextPayload = nextUpdate.payload;
          const nextForce = Boolean(nextUpdate.force);
          const nextHeartbeat = Boolean(nextUpdate.heartbeat);

          if (!this.messageId) {
            continue;
          }

          const now = Date.now();
          if (!nextForce && !nextHeartbeat && now - this.lastContentSentAt < this.minIntervalMs) {
            continue;
          }

          try {
            const channel = await executeWithRateLimitRetry(
              () => client.channels.fetch(channelId),
              requestPacer,
              scanOptions
            );
            if (!channel?.isTextBased?.()) {
              continue;
            }
            this.channel = channel;
            this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

            const message = await executeWithRateLimitRetry(
              () => channel.messages.fetch(this.messageId),
              requestPacer,
              scanOptions
            );
            await executeWithRateLimitRetry(
              () => message.edit(nextPayload),
              requestPacer,
              scanOptions
            );
            this.lastSentAt = Date.now();
            if (nextHeartbeat) {
              this.lastHeartbeatSentAt = this.lastSentAt;
            } else {
              this.lastContentSentAt = this.lastSentAt;
            }
          } catch (error) {
            if (error?.message === '__SCAN_CANCELLED__') {
              continue;
            }

            if (!shouldReplaceStatusMessageOnError(error)) {
              logger.warn(`Updater message edit failed (keeping same message id): ${error.message}`);
              continue;
            }

            logger.warn(`Updater message unavailable; attempting replacement: ${error.message}`);
            try {
              const channel = await executeWithRateLimitRetry(
                () => client.channels.fetch(channelId),
                requestPacer,
                scanOptions
              );
              if (!channel?.isTextBased?.()) {
                continue;
              }
              this.channel = channel;
              this.canUseExternalEmojis = canUseExternalEmojisInChannel(channel, client.user);

              const replacement = await executeWithRateLimitRetry(
                () => channel.send(nextPayload),
                requestPacer,
                scanOptions
              );

              this.messageId = replacement.id;
              this.messageUrl = replacement.url;
              this.lastSentAt = Date.now();
              if (nextHeartbeat) {
                this.lastHeartbeatSentAt = this.lastSentAt;
              } else {
                this.lastContentSentAt = this.lastSentAt;
              }

              if (typeof onMessageRefChanged === 'function') {
                await onMessageRefChanged({
                  channelId: this.channelId,
                  messageId: this.messageId,
                  messageUrl: this.messageUrl
                });
              }
            } catch (replacementError) {
              if (replacementError?.message === '__SCAN_CANCELLED__') {
                continue;
              }

              logger.warn(`Updater replacement send failed: ${replacementError.message}`);
            }
          }
        }
      } finally {
        this.updateInFlight = false;
      }
    }
  };
}

module.exports = {
  createStatusMessageHandler
};
