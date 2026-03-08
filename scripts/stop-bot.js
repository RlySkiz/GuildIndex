require('dotenv').config();
const fs = require('fs/promises');
const { resolveConfig } = require('../src/config');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

async function removePidFile(pidPath) {
  try {
    await fs.unlink(pidPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
}

async function main() {
  const config = resolveConfig();
  const pidPath = config.botPidPath;

  let rawPid;
  try {
    rawPid = (await fs.readFile(pidPath, 'utf8')).trim();
  } catch (error) {
    if (error?.code === 'ENOENT') {
      console.log(`No bot PID file found at ${pidPath}. Is the bot running?`);
      return;
    }
    throw error;
  }

  const pid = Number(rawPid);
  if (!Number.isInteger(pid) || pid <= 0) {
    await removePidFile(pidPath);
    throw new Error(`Invalid PID file contents: ${JSON.stringify(rawPid)}`);
  }

  if (!isProcessAlive(pid)) {
    console.log(`Bot process ${pid} is not running. Cleaning stale PID file.`);
    await removePidFile(pidPath);
    return;
  }

  process.kill(pid, 'SIGTERM');
  console.log(`Sent SIGTERM to bot process ${pid}. Waiting for graceful shutdown...`);

  const timeoutMs = Math.max(5_000, Number(config.stopTimeoutMs || 60_000));
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (!isProcessAlive(pid)) {
      await removePidFile(pidPath);
      console.log('Bot stopped gracefully.');
      return;
    }
    await sleep(500);
  }

  console.warn(`Graceful stop timed out after ${timeoutMs}ms. Sending SIGKILL to process ${pid}...`);
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    throw new Error(`Timed out waiting for process ${pid} and failed to SIGKILL: ${error.message}`);
  }

  const hardStopDeadline = Date.now() + 5_000;
  while (Date.now() < hardStopDeadline) {
    if (!isProcessAlive(pid)) {
      await removePidFile(pidPath);
      console.log('Bot force-stopped after graceful-timeout fallback.');
      return;
    }
    await sleep(200);
  }

  throw new Error(`Sent SIGKILL but process ${pid} is still alive.`);
}

main().catch((error) => {
  console.error(`Stop failed: ${error.message}`);
  process.exitCode = 1;
});
