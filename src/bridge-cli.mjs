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
import {
  collectConfigSecrets,
  consumeEnvFileFlag,
  parseWrapperMetaFlags,
  writeUsageError,
} from './cli-helpers.mjs';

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
      if (envFlag.error) return writeUsageError(stderr, 'agent-lark-bridge', envFlag.error);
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

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}; closing Feishu WebSocket`);
    try {
      bridge.wsClient.close();
    } catch (error) {
      logger.warn('Error while closing Feishu WebSocket', { error: redactError(error) });
    }
    const timer = schedule(() => exit(0), 100);
    if (timer && typeof timer.unref === 'function') timer.unref();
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
  const advisory = schedule(() => {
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
