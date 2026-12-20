#!/usr/bin/env node
/**
 * Long-running inbound bridge:
 *   Feishu/Lark im.message.receive_v1 -> configured webhook, plus
 *   card.action.trigger HITL decision callbacks on the same WSClient.
 */

import { loadConfig } from '../src/config.mjs';
import { createLogger } from '../src/logger.mjs';
import { startBridge } from '../src/bridge.mjs';
import { loadSdk } from '../src/sdk.mjs';
import {
  isSoleVersionFlag,
  readPackageVersion,
  writeVersion,
} from '../src/cli-meta.mjs';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(`agent-lark-bridge: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }

  const logger = createLogger({
    level: config.logLevel,
    // Belt-and-braces: neither the app secret nor the full webhook URL can
    // ever appear in a log line, even if a future caller passes them by mistake.
    secrets: [config.appSecret, config.webhookUrl],
  });

  let bridge;
  try {
    const sdk = await loadSdk();
    bridge = await startBridge({ config, logger, sdk });
  } catch (error) {
    logger.error('Feishu bridge failed to start', { error });
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; closing Feishu WebSocket`);
    try {
      bridge.wsClient.close();
    } catch (error) {
      logger.warn('Error while closing Feishu WebSocket', { error });
    }
    setTimeout(() => process.exit(0), 100).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (error) => {
    logger.error('Unhandled rejection in Feishu bridge', { error });
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception in Feishu bridge', { error });
    process.exitCode = 1;
  });

  logger.info('Feishu bridge is running; waiting for im.message.receive_v1 events');

  // If the SDK silently declined to connect (for example a malformed app id),
  // surface it instead of looking healthy forever.
  setTimeout(() => {
    try {
      const status = bridge.wsClient.getConnectionStatus?.();
      if (!status) return;
      if (status.state === 'idle' || status.state === 'failed') {
        logger.error(
          'Feishu WebSocket is not connected. Check LARK_APP_ID (or FEISHU_APP_ID), app release status, and long-connection event subscription.',
          { state: status.state },
        );
      } else {
        logger.info(`Feishu WebSocket state: ${status.state}`);
      }
    } catch {
      // Status inspection is advisory only.
    }
  }, 10_000).unref();
}

const argv = process.argv.slice(2);
if (isSoleVersionFlag(argv)) {
  writeVersion(process.stdout, readPackageVersion());
  process.exitCode = 0;
} else {
  await main();
}
