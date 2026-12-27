/**
 * CLI entry logic for `agent-lark-bridge` and `agent-lark-ui bridge`.
 *
 * Keeps the long-running inbound bridge startup, signal handling and shutdown
 * behavior in one place; `bin/agent-lark-bridge.mjs` is a thin delegate.
 */

import { loadConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { sanitizeError } from './error-redact.mjs';
import { startBridge } from './bridge.mjs';
import { loadSdk } from './sdk.mjs';
import { collectConfigSecrets, consumeEnvFileFlag, parseWrapperMetaFlags, writeUsageError } from './cli-helpers.mjs';

function usageText() {
  return [
    'Usage: agent-lark-bridge [--env-file <path>] [--local-hitl] [--version|-v] [--help|-h]',
    '',
    'Long-running inbound bridge for agent-lark-ui: forwards Feishu/Lark',
    'im.message.receive_v1 events to AGENT_WEBHOOK_URL and handles HITL card',
    'callbacks on the same WebSocket connection.',
    '',
    'Options:',
    '  --env-file <path>   Load configuration from this env file',
    '  --local-hitl        Commit card actions locally without AGENT_WEBHOOK_URL',
    '  --version, -v       Print the package version and exit',
    '  --help, -h          Print this help and exit',
    '',
    'Environment is resolved in order: --env-file, AGENT_ENV_FILE,',
    'FEISHU_ENV_FILE, FEISHU_BRIDGE_ENV_FILE, <cwd>/.env, <package>/.env.',
    'Process environment values win over file values.',
    '',
  ].join('\n');
}

/**
 * @param {string[]} argv
 * @param {object} [io] injectable streams, env, cwd and bridge dependencies
 * @returns {Promise<number>} exit code
 */
export async function runBridgeCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const signalTarget = io.signalTarget ?? process;
  const schedule = io.setTimeout ?? setTimeout;
  const cancelTimer = io.clearTimeout ?? clearTimeout;
  const shutdownTimeoutMs =
    io.shutdownTimeoutMs !== undefined &&
    Number.isFinite(Number(io.shutdownTimeoutMs)) &&
    Number(io.shutdownTimeoutMs) >= 0
      ? Number(io.shutdownTimeoutMs)
      : 5_000;
  const exit = io.exit ?? ((code) => process.exit(code));
  const loadConfigFn = io.loadConfig ?? loadConfig;
  const createLoggerFn = io.createLogger ?? createLogger;
  const startBridgeFn = io.startBridge ?? startBridge;
  const loadSdkFn = io.loadSdk ?? loadSdk;

  const metaCode = parseWrapperMetaFlags(argv, { stdout, usageText });
  if (metaCode !== null) return metaCode;

  let envFile;
  let localHitl = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--local-hitl') {
      localHitl = true;
      continue;
    }
    const envFlag = consumeEnvFileFlag(argv, index, envFile);
    if (envFlag) {
      if ('error' in envFlag) return writeUsageError(stderr, 'agent-lark-bridge', envFlag.error);
      envFile = envFlag.envFile;
      index = envFlag.nextIndex;
      continue;
    }
    if (arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h') {
      return writeUsageError(stderr, 'agent-lark-bridge', `${arg} must be used alone`);
    }
    if (arg.startsWith('-')) {
      return writeUsageError(stderr, 'agent-lark-bridge', `Unknown option: ${arg}`);
    }
    return writeUsageError(stderr, 'agent-lark-bridge', `Unknown argument: ${arg}`);
  }

  let config;
  try {
    config = loadConfigFn({
      env,
      envFile,
      cwd,
      requireWebhook: true,
      localHitl,
      ...(io.packageRoot ? { packageRoot: io.packageRoot } : {}),
    });
  } catch (error) {
    stderr.write(`agent-lark-bridge: ${error.message}\n`);
    return 2;
  }

  const bridgeSecrets = collectConfigSecrets(config);
  const redactError = (error) => sanitizeError(error, { secrets: bridgeSecrets });
  const logger = createLoggerFn({
    level: config.logLevel,
    // Belt-and-braces: neither the app secret nor the full webhook URL can
    // ever appear in a log line, even if a future caller passes them by mistake.
    secrets: bridgeSecrets,
  });

  let bridge;
  try {
    const sdk = io.sdk ?? (await loadSdkFn());
    bridge = await startBridgeFn({ config, logger, sdk });
  } catch (error) {
    logger.error('Feishu bridge failed to start', { error: redactError(error) });
    return 1;
  }

  const safeClearTimer = (timer) => {
    if (timer === null || timer === undefined) return;
    try {
      cancelTimer(timer);
    } catch {
      // Ignore injected test timer handles that cannot be cleared.
    }
  };

  let advisory = null;
  let shutdownTimer = null;
  let shuttingDown = false;
  let exited = false;

  const finishExit = (code) => {
    if (exited) return;
    exited = true;
    safeClearTimer(shutdownTimer);
    shutdownTimer = null;
    exit(code);
  };

  const runBoundedShutdown = (drainPromise) => {
    shutdownTimer = schedule(() => {
      shutdownTimer = null;
      logger.warn('Feishu bridge CLI shutdown timed out; forcing exit', {
        timeout_ms: shutdownTimeoutMs,
      });
      finishExit(0);
    }, shutdownTimeoutMs);

    drainPromise
      .catch((error) => {
        logger.warn('Error during Feishu bridge shutdown', { error: redactError(error) });
      })
      .finally(() => {
        finishExit(0);
      });
  };

  const shutdown = (signal) => {
    if (shuttingDown) {
      logger.warn(`Received second ${signal}; forcing immediate exit`);
      finishExit(signal === 'SIGINT' ? 130 : 143);
      return;
    }
    shuttingDown = true;
    safeClearTimer(advisory);
    advisory = null;
    logger.info(`Received ${signal}; shutting down Feishu bridge`);

    if (typeof bridge.shutdown === 'function') {
      try {
        const result = bridge.shutdown({ timeoutMs: shutdownTimeoutMs });
        if (result && typeof result.then === 'function') {
          runBoundedShutdown(result);
        } else {
          finishExit(0);
        }
      } catch (error) {
        logger.warn('Error during Feishu bridge shutdown', { error: redactError(error) });
        finishExit(0);
      }
      return;
    }

    if (typeof bridge.stopBackgroundTimers === 'function') {
      try {
        bridge.stopBackgroundTimers();
      } catch (error) {
        logger.warn('Error while stopping bridge background timers', { error: redactError(error) });
      }
    }
    try {
      bridge.wsClient?.close?.();
    } catch (error) {
      logger.warn('Error while closing Feishu WebSocket', { error: redactError(error) });
    }

    const activeHooks = [
      { name: 'cardActionHandler.waitForIdle', fn: bridge.cardActionHandler?.waitForIdle },
      { name: 'handler.flush', fn: bridge.handler?.flush },
      { name: 'outboxScheduler.waitForIdle', fn: bridge.outboxScheduler?.waitForIdle },
    ].filter((hook) => typeof hook.fn === 'function');
    const hasAuditWait = typeof bridge.auditLog?.waitForIdle === 'function';

    if (activeHooks.length === 0 && !hasAuditWait) {
      finishExit(0);
      return;
    }

    const fallbackDrain = (async () => {
      if (activeHooks.length > 0) {
        await Promise.allSettled(
          activeHooks.map(async ({ name, fn }) => {
            try {
              await fn();
            } catch (error) {
              logger.warn(`Error while draining ${name} during bridge shutdown`, { error: redactError(error) });
            }
          }),
        );
      }
      if (hasAuditWait) {
        try {
          await bridge.auditLog.waitForIdle();
        } catch (error) {
          logger.warn('Error while flushing audit log during bridge shutdown', { error: redactError(error) });
        }
      }
    })();

    runBoundedShutdown(fallbackDrain);
  };

  signalTarget.on('SIGINT', () => shutdown('SIGINT'));
  signalTarget.on('SIGTERM', () => shutdown('SIGTERM'));
  signalTarget.on('unhandledRejection', (error) => {
    logger.error('Unhandled rejection in Feishu bridge', { error: redactError(error) });
  });
  signalTarget.on('uncaughtException', (error) => {
    logger.error('Uncaught exception in Feishu bridge', { error: redactError(error) });
    signalTarget.exitCode = 1;
  });

  logger.info('Feishu bridge is running; waiting for im.message.receive_v1 events');

  // If the SDK silently declined to connect (for example a malformed app id),
  // surface it instead of looking healthy forever.
  advisory = schedule(() => {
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
  }, 10_000);
  if (advisory && typeof advisory.unref === 'function') advisory.unref();

  return 0;
}
