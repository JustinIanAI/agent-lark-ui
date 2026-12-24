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

import { loadConfig } from './config.mjs';
import { sanitizeError } from './error-redact.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';

const MAX_MESSAGE_ID_LENGTH = 256;
const MAX_MESSAGE_LENGTH = 300;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_CHAR_RE_GLOBAL = /[\u0000-\u001f\u007f-\u009f]+/g;
const FEISHU_API_ERROR_CODE = 'FEISHU_API_ERROR';
const INVALID_MESSAGE_ID_CODE = 'INVALID_MESSAGE_ID';
const INVALID_MESSAGE_ID_MESSAGE =
  'message_id must be a non-empty string of at most 256 characters without control characters.';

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
 * Validate an outbound message id: non-empty string (trimmed non-empty),
 * at most 256 characters, no C0/C1 control characters. No `om_` regex: docs
 * use `om_...` as a convention and non-Feishu fixtures are allowed.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function validateOutboundMessageId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MESSAGE_ID_LENGTH &&
    value.trim() !== '' &&
    !CONTROL_CHAR_RE.test(value)
  );
}

function oneLine(text, limit = MAX_MESSAGE_LENGTH) {
  return String(text ?? '')
    .replace(CONTROL_CHAR_RE_GLOBAL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function normalizeSecrets(secrets) {
  if (!Array.isArray(secrets)) return [];
  return secrets.filter((value) => typeof value === 'string' && value.length > 0);
}

function sanitizedErrorMessage(error, secrets) {
  let raw = '';
  if (error && typeof error === 'object') {
    try {
      raw = sanitizeError(error, { secrets }).message ?? '';
    } catch {
      raw = '';
    }
    if (!raw) {
      try {
        raw = typeof error.message === 'string' ? error.message : '';
      } catch {
        raw = '';
      }
    }
  } else if (error !== undefined && error !== null) {
    raw = String(error);
  }
  const scrubbed = scrubConfiguredSecrets(raw, secrets);
  return oneLine(scrubbed) || 'Unknown error';
}

function safeResponseCode(response) {
  if (!response || typeof response !== 'object') return undefined;
  const code = response.code;
  return typeof code === 'number' && Number.isFinite(code) ? code : undefined;
}

/**
 * Recall one outbound bot message via `client.im.message.delete`.
 *
 * Never throws: missing/invalid input, missing SDK API, Feishu rejections and
 * thrown errors all return a flat sanitized result without any nested `error`
 * object or secret echo.
 *
 * @param {object} options
 * @param {object} options.client Feishu SDK client (or compatible mock)
 * @param {string} options.messageId message id to recall
 * @param {string[]} [options.secrets] configured secret values to scrub
 * @returns {Promise<{ok: true, message_id: string} | {ok: false, code: string, message: string}>}
 */
export async function recallOutboundMessage({ client, messageId, secrets = [] } = {}) {
  if (!validateOutboundMessageId(messageId)) {
    return { ok: false, code: INVALID_MESSAGE_ID_CODE, message: INVALID_MESSAGE_ID_MESSAGE };
  }
  const secretList = normalizeSecrets(secrets);
  const api = client && client.im && client.im.message ? client.im.message : null;
  if (!api || typeof api.delete !== 'function') {
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: 'Feishu API rejected the recall: im.message.delete is unavailable.',
    };
  }

  let response;
  try {
    response = await api.delete({ path: { message_id: messageId } });
  } catch (error) {
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: oneLine(
        `Feishu recall request failed: ${sanitizedErrorMessage(error, secretList)}`,
      ),
    };
  }

  const code = safeResponseCode(response);
  if (code !== undefined && code !== 0) {
    const rawMessage =
      response && typeof response === 'object' && typeof response.msg === 'string'
        ? response.msg
        : '';
    // Scrub configured secrets and Authorization/Bearer before any
    // truncation so a credential crossing the length boundary cannot leak as
    // a prefix, matching the thrown-error path and repo redaction rules.
    const sanitized = sanitizeError(
      { name: 'Error', message: rawMessage },
      { secrets: secretList },
    ).message ?? '';
    const detail = oneLine(
      scrubConfiguredSecrets(sanitized, secretList),
      200,
    );
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: oneLine(
        `Feishu API rejected the recall: code=${code} msg=${detail}`,
      ),
    };
  }

  return { ok: true, message_id: messageId };
}

function splitFlag(arg) {
  if (!arg.startsWith('--')) return { flag: arg, inlineValue: undefined, hasInline: false };
  const eq = arg.indexOf('=');
  if (eq === -1) return { flag: arg, inlineValue: undefined, hasInline: false };
  return { flag: arg.slice(0, eq), inlineValue: arg.slice(eq + 1), hasInline: true };
}

/**
 * Parse `agent-lark-ui recall` arguments.
 *
 * @param {string[]} argv
 * @returns {{options: object} | {error: string}}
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
      if (hasInline && inlineValue === '') return { error: `${flag} requires a value` };
      let value;
      if (hasInline) {
        value = inlineValue;
      } else {
        const next = tokens[index + 1];
        if (next === undefined || next === '' || next.startsWith('--')) {
          return { error: `${flag} requires a value` };
        }
        value = next;
        index += 1;
      }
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
  return [
    env.LARK_APP_SECRET,
    env.FEISHU_APP_SECRET,
    env.LARK_APP_ID,
    env.FEISHU_APP_ID,
  ].filter((value) => typeof value === 'string' && value.length > 0);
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
    stderrWrite(`agent-lark-ui recall: ${oneLine(error?.message ?? String(error))}`);
    return 2;
  }
  if (parsed.error) {
    stderrWrite(`agent-lark-ui recall: ${oneLine(parsed.error)}`);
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
    config = loadConfig({
      env,
      envFile: opts.envFile ?? io.envFile,
      cwd: io.cwd ?? process.cwd(),
      ...(io.packageRoot !== undefined ? { packageRoot: io.packageRoot } : {}),
      ...(io.existsSync !== undefined ? { existsSync: io.existsSync } : {}),
      ...(io.readFileSync !== undefined ? { readFileSync: io.readFileSync } : {}),
      requireWebhook: false,
    });
  } catch (error) {
    const message = scrubConfiguredSecrets(
      oneLine(error instanceof Error ? error.message : String(error)),
      envSecrets(env),
    );
    stderrWrite(`agent-lark-ui recall: ${message}`);
    return 2;
  }

  const secrets = [
    config.appSecret,
    config.appId,
    config.webhookUrl,
  ].filter((value) => typeof value === 'string' && value.length > 0);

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
      message: `Feishu recall request failed: ${sanitizedErrorMessage(error, secrets)}`,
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

  if (result.code === INVALID_MESSAGE_ID_CODE) {
    stderrWrite(
      `agent-lark-ui recall: ${INVALID_MESSAGE_ID_CODE}: ${scrubConfiguredSecrets(
        oneLine(result.message),
        secrets,
      )}`,
    );
    return 2;
  }

  const message = scrubConfiguredSecrets(
    oneLine(result.message ?? 'Feishu recall failed.'),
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
