#!/usr/bin/env node
/**
 * Send one `agent_hitl_v1` DecisionRequest as a Feishu/Lark Card 2.0 message.
 *
 *   node bin/agent-lark-send.mjs --chat-id oc_xxx --request decision.json
 *   node bin/agent-lark-send.mjs --request decision.json --dry-run --json
 *
 * The delivered request is persisted into HitlRequestStore so the
 * `card.action.trigger` callback can match it by request_id. Pass `--store`
 * to keep previews out of production state.
 */

import fs from 'node:fs';
import path from 'node:path';

import { PACKAGE_ROOT, loadConfig } from './config.mjs';
import { renderDecisionCard } from './hitl-card.mjs';
import { assertValidDecisionRequest } from './hitl-protocol.mjs';
import { HitlRequestStore } from './hitl-store.mjs';
import { createLogger } from './logger.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';

export const DEFAULT_STORE_PATH = path.join(
  PACKAGE_ROOT,
  '.runtime',
  'hitl-requests.json',
);

export const DECISION_SEND_USAGE = `Usage: agent-lark-send.mjs --request <path|-> [options]

Required:
  --request <path|->       DecisionRequest JSON file, or "-" for stdin

Send target:
  --chat-id <oc_...>       Feishu chat to send the card to (required unless --dry-run)

Options:
  --store <path>           HitlRequestStore file (default .runtime/hitl-requests.json)
  --env-file <path>        Override the agent-lark-ui .env file
  --dry-run                Print the Card 2.0 JSON without calling Feishu
  --json                   Machine-readable result
  -h, --help               Show this help

Examples:
  node bin/agent-lark-send.mjs --chat-id oc_xxx --request /tmp/decision.json --json
  node bin/agent-lark-send.mjs --request /tmp/decision.json --dry-run --json`;

const VALUE_FLAGS = new Set(['--request', '--chat-id', '--store', '--env-file']);
const BOOLEAN_FLAGS = new Set(['--dry-run', '--json', '--help', '-h']);
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{3,}$/;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export function parseDecisionSendArgs(argv = []) {
  const options = {
    request: undefined,
    chatId: undefined,
    store: DEFAULT_STORE_PATH,
    envFile: undefined,
    dryRun: false,
    json: false,
    help: false,
  };
  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }
    if (BOOLEAN_FLAGS.has(token)) {
      if (token === '--dry-run') options.dryRun = true;
      else if (token === '--json') options.json = true;
      else options.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }
    const equals = token.indexOf('=');
    const flag = equals === -1 ? token : token.slice(0, equals);
    let value = equals === -1 ? undefined : token.slice(equals + 1);
    if (BOOLEAN_FLAGS.has(flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }
    if (value === undefined) {
      index += 1;
      value = args[index];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') throw new UsageError(`Empty value for ${flag}.`);

    switch (flag) {
      case '--request':
        options.request = value;
        break;
      case '--chat-id':
        options.chatId = value;
        break;
      case '--store':
        options.store = value;
        break;
      case '--env-file':
        options.envFile = value;
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (options.help) return options;
  if (!options.request) throw new UsageError('--request <path|-> is required.');
  if (!options.dryRun) {
    if (!options.chatId) throw new UsageError('--chat-id <oc_...> is required to send.');
    if (!CHAT_ID_RE.test(options.chatId)) {
      throw new UsageError('--chat-id must start with "oc_".');
    }
  }
  return options;
}

async function readRequestFile(file, stdin) {
  if (file === '-') {
    if (typeof stdin?.setEncoding === 'function') stdin.setEncoding('utf8');
    if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
      throw new Error('stdin is not available for --request -.');
    }
    const chunks = [];
    for await (const chunk of stdin) chunks.push(String(chunk));
    return chunks.join('');
  }
  return fs.readFileSync(path.resolve(file), 'utf8');
}

async function readRequest(options, io) {
  let raw;
  try {
    raw = await readRequestFile(options.request, io.stdin ?? process.stdin);
  } catch (error) {
    throw new UsageError(
      error?.code === 'ENOENT'
        ? `Request file not found: ${options.request}`
        : `Cannot read request: ${error?.message ?? error}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`Request file is not valid JSON: ${error?.message ?? error}`);
  }
  try {
    return assertValidDecisionRequest(parsed);
  } catch (error) {
    const detail = Array.isArray(error?.errors)
      ? error.errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')
      : error?.message ?? String(error);
    throw new UsageError(`Invalid DecisionRequest: ${detail}`);
  }
}

function scrubSecrets(message, secrets) {
  let text = String(message);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  return text;
}

/**
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {object} params.request normalized DecisionRequest
 * @param {string} params.chatId
 * @param {string} params.storePath
 * @param {() => string} [params.now]
 */
export async function sendDecisionRequest({
  client,
  request,
  chatId,
  storePath,
  now = () => new Date().toISOString(),
}) {
  const card = renderDecisionCard(request);
  const response = await client.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });
  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    return {
      ok: false,
      error: {
        code: 'FEISHU_API_ERROR',
        message: `Feishu API rejected the card: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      },
    };
  }
  const messageId = response?.data?.message_id;
  if (typeof messageId !== 'string' || messageId === '') {
    return {
      ok: false,
      error: {
        code: 'NO_MESSAGE_ID',
        message: 'Feishu accepted the request but returned no message_id.',
      },
    };
  }
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(request, {
    message_id: messageId,
    chat_id: chatId,
    created_at: now(),
  });
  return {
    ok: true,
    request_id: request.request_id,
    message_id: messageId,
    card_schema: '2.0',
  };
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client/clock for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let options;
  try {
    options = parseDecisionSendArgs(argv);
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return 2;
  }
  if (options.help) {
    stdout.write(`${DECISION_SEND_USAGE}\n`);
    return 0;
  }

  let request;
  try {
    request = await readRequest(options, io);
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    return 2;
  }

  const card = renderDecisionCard(request);
  if (options.dryRun) {
    const result = {
      ok: true,
      dry_run: true,
      request_id: request.request_id,
      card_schema: '2.0',
      card,
    };
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `agent-lark-send: [dry-run] ${request.request_id} -> ${request.kind} Card 2.0\n`,
      );
      stdout.write(`${JSON.stringify(card, null, 2)}\n`);
    }
    return 0;
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: options.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    return 2;
  }

  const logger = createLogger({
    level: config.logLevel,
    secrets: [config.appSecret],
    sink: {
      debug: stderrWrite,
      info: stderrWrite,
      warn: stderrWrite,
      error: stderrWrite,
    },
  });

  try {
    const now = io.now ?? (() => new Date().toISOString());
    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const result = await sendDecisionRequest({
      client,
      request,
      chatId: options.chatId,
      storePath: path.resolve(options.store),
      now,
    });

    if (!result.ok) {
      stderrWrite(
        `agent-lark-send: ${scrubSecrets(result.error.message, [config.appSecret])}`,
      );
      return 1;
    }

    logger.info('Sent agent_hitl_v1 decision card', {
      request_id: result.request_id,
      message_id: result.message_id,
      chat_id: options.chatId,
      store: path.resolve(options.store),
    });
    if (options.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stdout.write(
        `Sent decision card ${result.request_id} to ${options.chatId} (message_id: ${result.message_id}, card_schema: 2.0)\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(
      `agent-lark-send: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return 1;
  }
}
