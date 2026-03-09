const fs = require('fs/promises');
const path = require('path');
const { DebugLogger } = require('../../../util/DebugLogger');

const logger = new DebugLogger({ scope: 'bot/process' });

function createLifecycleService(context = {}) {
  const {
    pidPath,
    client,
    flushLiveBuffer,
    stopIntervals,
    getActiveScanPromise,
    requestCancelScan,
    setIsShuttingDown,
    removeAfterDestroy = null
  } = context;

  let shutdownPromise = null;

  const writePidFile = async () => {
    await fs.mkdir(path.dirname(pidPath), { recursive: true });
    await fs.writeFile(pidPath, `${process.pid}\n`, 'utf8');
  };

  const removePidFile = async () => {
    try {
      await fs.unlink(pidPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn(`Failed to remove PID file (${pidPath}): ${error.message}`);
      }
    }
  };

  const gracefulShutdown = async (signal) => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    setIsShuttingDown(true);
    shutdownPromise = (async () => {
      logger.info(`Received ${signal}; starting graceful shutdown...`);

      try {
        if (getActiveScanPromise()) {
          requestCancelScan();
          logger.info('Waiting for active scan to stop gracefully...');
          try {
            await Promise.race([
              getActiveScanPromise(),
              new Promise((resolve) => setTimeout(resolve, 60_000))
            ]);
            logger.info('Active scan stop sequence completed.');
          } catch {
          }
        }

        await flushLiveBuffer();
        stopIntervals();
      } finally {
        try {
          await client.destroy();
        } catch {
        }
        if (typeof removeAfterDestroy === 'function') {
          await removeAfterDestroy();
        }
        await removePidFile();
      }
    })();

    return shutdownPromise;
  };

  return {
    writePidFile,
    removePidFile,
    gracefulShutdown
  };
}

module.exports = {
  createLifecycleService
};
