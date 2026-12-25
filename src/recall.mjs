/**
 * Outbound message recall (`agent-lark-ui recall`) — v1.1.0 INB-001
 * (REQ-V11-004, AC-08/AC-09).
 *
 * Calls the official `im.message.delete` API exactly once per invocation.
 * Failures are fail-closed and returned as one flat sanitized result
 * (`{ ok: false, code: 'FEISHU_API_ERROR', message }`); raw SDK errors, stacks
 * and configured secrets never reach stdout, stderr or callers. This module
 * never edits messages and never touches the HITL request store.
 */

import { collectConfigSecrets, loadCliConfig, oneLine, parseValueToken, splitFlag } from './cli-helpers.mjs';
import {
  FEISHU_API_ERROR_CODE,
  INVALID_MESSAGE_ID_CODE,
  INVALID_MESSAGE_ID_MESSAGE,
  MAX_MESSAGE_LENGTH,
  recallOutboundMessage,
  sanitizedRecallErrorMessage,
  validateOutboundMessageId,
} from './recall-delivery.mjs';
import { scrubConfiguredSecrets } from './secret-scrub.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';

export { recallOutboundMessage, validateOutboundMessageId };

export const RECALL_USAGE = `Usage: agent-lark-ui recall --message-id <om_...> [options]

Recall one of the bot's outbound Feishu/Lark messages (im.message.delete).

Options:
  --message-id <om_...>   Message id to recall (required; 1-256 chars, no
                          control characters)
  --json                  Print one compact JSON result
  --env-file <path>       Override the agent-lark-ui .env file
  -h, --help              Show this help and exit

Examples:
  agent-lark-ui recall --message-id om_example_msg_001 --json
  AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-ui recall --message-id om_example_msg_001
`;

/**
 * Parse `agent-lark-ui recall` arguments.
 *
 * @param {string[]} [argv]
 * @returns {{ options?: any, error?: string }}
 */
export function parseRecallArgs(argv = []) {
  const options = {
    messageId: undefined,
    json: false,
    envFile: undefined,
    help: false,
  };
  const tokens = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < tokens.length; index += 1) {
    const arg = tokens[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return { options };
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const { flag, inlineValue, hasInline } = splitFlag(arg);
    if (flag === '--message-id' || flag === '--env-file') {
      const parsed = parseValueToken(flag, hasInline ? inlineValue : undefined, tokens, index);
      if ('error' in parsed) return { error: parsed.error };
      const value = parsed.value;
      index = parsed.nextIndex;
      if (flag === '--message-id') {
        if (options.messageId !== undefined) return { error: 'duplicate --message-id' };
        if (!validateOutboundMessageId(value)) {
          return { error: `${INVALID_MESSAGE_ID_CODE}: ${INVALID_MESSAGE_ID_MESSAGE}` };
        }
        options.messageId = value;
      } else {
        if (options.envFile !== undefined) return { error: 'duplicate --env-file' };
        options.envFile = value;
      }
      continue;
    }
    if (arg.startsWith('-')) return { error: `unknown option: ${arg}` };
    return { error: `unexpected argument: ${arg}` };
  }
  if (options.messageId === undefined) {
    return { error: `${INVALID_MESSAGE_ID_CODE}: --message-id is required.` };
  }
  return { options };
}

function envSecrets(env) {
  if (!env || typeof env !== 'object') return [];
  return [env.LARK_APP_SECRET, env.FEISHU_APP_SECRET, env.LARK_APP_ID, env.FEISHU_APP_ID].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
}

/**
 * Run `agent-lark-ui recall`.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams, env and client for tests
 * @returns {Promise<number>} exit code (0 success, 1 Feishu rejection, 2 usage/config)
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let parsed;
  try {
    parsed = parseRecallArgs(argv);
  } catch (error) {
    stderrWrite(
      `agent-lark-ui recall: ${oneLine(error?.message ?? String(error), MAX_MESSAGE_LENGTH, { collapseWhitespace: true })}`,
    );
    return 2;
  }
  if ('error' in parsed) {
    stderrWrite(`agent-lark-ui recall: ${oneLine(parsed.error, MAX_MESSAGE_LENGTH, { collapseWhitespace: true })}`);
    return 2;
  }
  const opts = parsed.options;
  if (opts.help) {
    stdout.write(`${RECALL_USAGE}\n`);
    return 0;
  }

  const env = io.env ?? process.env;
  let config;
  try {
    config = loadCliConfig(io, {
      env,
      envFile: opts.envFile ?? io.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    const message = scrubConfiguredSecrets(
      oneLine(error instanceof Error ? error.message : String(error), MAX_MESSAGE_LENGTH, {
        collapseWhitespace: true,
      }),
      envSecrets(env),
    );
    stderrWrite(`agent-lark-ui recall: ${message}`);
    return 2;
  }

  const secrets = collectConfigSecrets(config);

  /** @type {{ok: true, message_id: string} | {ok: false, code: string, message: string}} */
  let result;
  try {
    let client = io.client;
    if (!client) {
      const sdk = io.sdk ?? (await loadSdk());
      const factory = typeof io.createFeishuClient === 'function' ? io.createFeishuClient : createFeishuClient;
      client = factory(sdk, config);
    }
    result = await recallOutboundMessage({
      client,
      messageId: opts.messageId,
      secrets,
    });
  } catch (error) {
    result = {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: `Feishu recall request failed: ${sanitizedRecallErrorMessage(error, secrets)}`,
    };
  }

  if (result.ok) {
    if (opts.json) {
      stdout.write(`${JSON.stringify({ ok: true, message_id: result.message_id })}\n`);
    } else {
      stdout.write(`recalled: ${result.message_id}\n`);
    }
    return 0;
  }

  const failedResult = /** @type {{ ok: false, code: string, message: string }} */ (result);
  if (failedResult.code === INVALID_MESSAGE_ID_CODE) {
    stderrWrite(
      `agent-lark-ui recall: ${INVALID_MESSAGE_ID_CODE}: ${scrubConfiguredSecrets(
        oneLine(failedResult.message, MAX_MESSAGE_LENGTH, { collapseWhitespace: true }),
        secrets,
      )}`,
    );
    return 2;
  }

  const message = scrubConfiguredSecrets(
    oneLine(failedResult.message ?? 'Feishu recall failed.', MAX_MESSAGE_LENGTH, {
      collapseWhitespace: true,
    }),
    secrets,
  );
  if (opts.json) {
    stdout.write(
      `${JSON.stringify({
        ok: false,
        code: FEISHU_API_ERROR_CODE,
        message_id: opts.messageId,
        message,
      })}\n`,
    );
  } else {
    stderrWrite(`agent-lark-ui recall: ${FEISHU_API_ERROR_CODE}: ${message}`);
  }
  return 1;
}
