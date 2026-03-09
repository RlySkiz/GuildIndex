const { DebugLogger } = require('../../../util/DebugLogger');

async function createScanExecutionContext(config = {}, deps = {}) {
  const {
    Client,
    GatewayIntentBits,
    PersistentScanStore
  } = deps;

  const ownsClient = !config.client;
  const client = config.client || new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent
    ]
  });

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const globalErrors = [];
  const scanLogger = new DebugLogger({
    scope: 'scan',
    enabled: true,
    debugEnabled: Boolean(config.debugLogging)
  });
  const rateLimitEvents = [];

  const store = await PersistentScanStore.create({
    statePath: config.statePath,
    checkpointsPath: config.checkpointsPath,
    emojiSyncPath: config.emojiSyncPath,
    messagesRootPath: config.messagesRootPath,
    flushEvery: config.messagesFlushEvery,
    appVersion: config.appVersion,
    snapshotIntervalMs: config.checkpointSnapshotIntervalMs,
    maxSnapshots: config.checkpointSnapshotKeep,
    snapshotDir: config.snapshotPath,
    enableSnapshots: true
  });
  store.markRunStarted();
  await store.saveStateQueued();

  let cancellationRequested = false;
  let cancelled = false;
  const externalCancelCheck = typeof config.shouldCancel === 'function' ? config.shouldCancel : () => false;
  const shouldCancelScan = () => cancellationRequested || externalCancelCheck();

  const handleSignal = async (signal) => {
    cancellationRequested = true;
    cancelled = true;
    globalErrors.push(`Cancellation signal received: ${signal}`);
    store.markInterrupted();
    await store.saveStateQueued();
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  const getCancellationRequested = () => cancellationRequested;
  const getCancelled = () => cancelled;
  const markCancellationRequested = () => {
    cancellationRequested = true;
    cancelled = true;
  };

  const removeSignalListeners = () => {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
  };

  return {
    ownsClient,
    client,
    startedAtMs,
    startedAt,
    globalErrors,
    scanLogger,
    rateLimitEvents,
    store,
    shouldCancelScan,
    getCancellationRequested,
    getCancelled,
    markCancellationRequested,
    removeSignalListeners
  };
}

module.exports = {
  createScanExecutionContext
};
