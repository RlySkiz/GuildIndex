const fs = require('fs/promises');
const { DebugLogger } = require('../../../util/DebugLogger');
const { Helper } = require('../../../util/Helper');

const logger = new DebugLogger({ scope: 'bot/process' });

function createLifecycleService(context = {}) {
  const {
    processMarkerPath,
    client,
    flushLiveBuffer,
    stopIntervals,
    awaitIdleWorkDrain = null,
    getActiveScanPromise,
    getActiveLongTaskPromise = null,
    getActiveLongTaskLabel = null,
    requestCancelLongTask = null,
    requestCancelScan,
    setIsShuttingDown,
    removeAfterDestroy = null
  } = context;

  let shutdownPromise = null;

  const isProcessAlive = (pid) => {
    const normalizedPid = Math.floor(Number(pid || 0));
    if (!Number.isFinite(normalizedPid) || normalizedPid <= 0) {
      return false;
    }

    try {
      process.kill(normalizedPid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };

  const writeProcessMarker = async () => {
    await Helper.ensureParentDirectory(processMarkerPath);
    try {
      const previousRaw = await fs.readFile(processMarkerPath, 'utf8');
      const previousPid = Math.floor(Number(String(previousRaw || '').trim()));
      if (Number.isFinite(previousPid) && previousPid > 0 && previousPid !== process.pid) {
        if (isProcessAlive(previousPid)) {
          throw new Error(
            `Refusing to overwrite live process marker (${processMarkerPath} -> ${previousPid}). ` +
            'Another bot process may still be running.'
          );
        }
        logger.warn(`Replacing stale process marker for non-running pid ${previousPid}.`);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        if (String(error?.message || '').includes('Refusing to overwrite live process marker')) {
          throw error;
        }
        logger.warn(`Failed to inspect existing process marker (${processMarkerPath}): ${error.message}`);
      }
    }
    await fs.writeFile(processMarkerPath, `${process.pid}\n`, 'utf8');
  };

  const removeProcessMarker = async () => {
    try {
      await fs.unlink(processMarkerPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn(`Failed to remove process marker (${processMarkerPath}): ${error.message}`);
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
        logger.info('Stopping idle intervals...');
        stopIntervals();
        if (typeof awaitIdleWorkDrain === 'function') {
          logger.info('Waiting briefly for in-flight idle work to drain...');
          await awaitIdleWorkDrain(1_500);
          logger.info('Idle work drain step completed.');
        }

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

        if (typeof getActiveLongTaskPromise === 'function' && getActiveLongTaskPromise()) {
          const taskLabel = typeof getActiveLongTaskLabel === 'function'
            ? (getActiveLongTaskLabel() || 'long-running command task')
            : 'long-running command task';
          if (typeof requestCancelLongTask === 'function') {
            logger.info(`Cancelling active ${taskLabel}...`);
            requestCancelLongTask();
          }
          logger.info(`Waiting briefly for ${taskLabel} to stop...`);
          try {
            await Promise.race([
              getActiveLongTaskPromise(),
              new Promise((resolve) => setTimeout(resolve, 5_000))
            ]);
            logger.info(`${taskLabel} stop step completed.`);
          } catch {
          }
        }

        logger.info('Flushing buffered live backlog...');
        await flushLiveBuffer();
        logger.info('Live backlog flush completed.');
      } finally {
        try {
          logger.info('Destroying Discord client...');
          await client.destroy();
          logger.info('Discord client destroyed.');
        } catch {
        }
        if (typeof removeAfterDestroy === 'function') {
          logger.info('Running post-destroy cleanup hook...');
          await removeAfterDestroy();
          logger.info('Post-destroy cleanup hook completed.');
        }
        logger.info('Removing process marker...');
        await removeProcessMarker();
        logger.info('Shutdown complete.');
      }
    })();

    return shutdownPromise;
  };

  return {
    writeProcessMarker,
    removeProcessMarker,
    gracefulShutdown
  };
}

module.exports = {
  createLifecycleService
};
