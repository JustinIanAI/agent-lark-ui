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

import { BLOCKS_SCHEMA } from './blocks.mjs';
import { PACKAGE_ROOT, loadConfig } from './config.mjs';
import { renderDecisionCard } from './hitl-card.mjs';
import { assertValidDecisionRequest } from './hitl-protocol.mjs';
import { HitlRequestStore } from './hitl-store.mjs';
import { createLogger } from './logger.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { getTemplate, listTemplates } from './templates/index.mjs';

export const DEFAULT_STORE_PATH = path.join(
  PACKAGE_ROOT,
  '.runtime',
  'hitl-requests.json',
);

export const DECISION_SEND_USAGE = `Usage: agent-lark-send.mjs --request <path|-> [options]

Required:
  --request <path|->       DecisionRequest JSON file, or "-" for stdin
                           (not required with --schema or --blocks-schema)

Send target:
  --chat-id <oc_...>       Feishu chat to send the card to (required unless --dry-run)

Template options:
  --template <name>        Compile input JSON with a registered template (e.g. pr-review)
  --schema                 With --template: print the template's self-describing
                           JSON Schema + minimal example JSON and exit 0
  --blocks-schema          Print the safe semantic blocks catalog JSON Schema
                           and exit 0

Options:
  --store <path>           HitlRequestStore file (default .runtime/hitl-requests.json)
  --env-file <path>        Override the agent-lark-ui .env file
  --dry-run                Print the Card 2.0 JSON without calling Feishu
  --json                   Machine-readable result
  -h, --help               Show this help

Examples:
  node bin/agent-lark-send.mjs --chat-id oc_xxx --request /tmp/decision.json --json
  node bin/agent-lark-send.mjs --request /tmp/decision.json --dry-run --json
  node bin/agent-lark-send.mjs --template pr-review --schema
  node bin/agent-lark-send.mjs --blocks-schema
  node bin/agent-lark-send.mjs --template pr-review --request examples/pr-review-request.json --dry-run --json`;

const VALUE_FLAGS = new Set([
  '--request',
  '--chat-id',
  '--store',
  '--env-file',
  '--template',
]);
const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--help',
  '-h',
  '--schema',
  '--blocks-schema',
]);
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
    template: undefined,
    dryRun: false,
    json: false,
    help: false,
    schema: false,
    blocksSchema: false,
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
      else if (token === '--schema') options.schema = true;
      else if (token === '--blocks-schema') options.blocksSchema = true;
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
      case '--template':
        options.template = value;
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (options.help) return options;
  if (options.blocksSchema) return options;
  if (options.schema) {
    if (!options.template) {
      throw new UsageError('--schema requires --template <name>.');
    }
    return options;
  }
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

async function readJsonRequest(options, io) {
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
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`Request file is not valid JSON: ${error?.message ?? error}`);
  }
}

function normalizeOrThrow(parsed) {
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
  card: prebuiltCard = null,
  now = () => new Date().toISOString(),
}) {
  const card = prebuiltCard ?? renderDecisionCard(request);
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
function unknownTemplateResult(template) {
  return {
    ok: false,
    code: 'UNKNOWN_TEMPLATE',
    template,
    available_templates: listTemplates(),
  };
}

function compileThrowResult(template, error) {
  const firstLine = (value, fallback) => {
    const text =
      typeof value === 'string' && value.trim() !== '' ? value : fallback;
    return text.split('\n')[0];
  };
  const entries =
    Array.isArray(error?.errors) && error.errors.length > 0
      ? error.errors.map((entry) => ({
          field: typeof entry?.path === 'string' ? entry.path : '$',
          code:
            typeof entry?.code === 'string' && entry.code.length > 0
              ? entry.code
              : 'COMPILE_ERROR',
          why: firstLine(entry?.message, 'template compilation failed'),
          hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
        }))
      : [
          {
            field: '$',
            code: 'TEMPLATE_COMPILE_ERROR',
            why: firstLine(error?.message, 'template compilation failed'),
            hint: 'Fix template input or template output to satisfy the safe semantic blocks contract.',
          },
        ];
  return {
    ok: false,
    code: 'TEMPLATE_COMPILE_ERROR',
    template,
    missing: [],
    errors: entries,
  };
}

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

  if (options.blocksSchema) {
    stdout.write(`${JSON.stringify(BLOCKS_SCHEMA, null, 2)}\n`);
    return 0;
  }

  if (options.schema) {
    const template = getTemplate(options.template);
    if (!template) {
      stdout.write(`${JSON.stringify(unknownTemplateResult(options.template))}\n`);
      return 2;
    }
    if (typeof template.getSchema !== 'function') {
      stderrWrite(
        `agent-lark-send: template "${options.template}" does not provide getSchema().`,
      );
      return 2;
    }
    try {
      stdout.write(`${JSON.stringify(template.getSchema(), null, 2)}\n`);
      return 0;
    } catch (error) {
      const failure = compileThrowResult(options.template, error);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" schema generation failed (${failure.code}).`,
      );
      return 2;
    }
  }

  let selectedTemplate = null;
  if (options.template !== undefined) {
    selectedTemplate = getTemplate(options.template);
    if (!selectedTemplate) {
      stdout.write(`${JSON.stringify(unknownTemplateResult(options.template))}\n`);
      return 2;
    }
  }

  let parsed;
  try {
    parsed = await readJsonRequest(options, io);
  } catch (error) {
    stderrWrite(`agent-lark-send: ${error.message}`);
    return 2;
  }

  let request;
  let compiled = null;
  if (options.template !== undefined) {
    const template = selectedTemplate;
    try {
      compiled = template.compile(parsed);
    } catch (error) {
      const failure = compileThrowResult(options.template, error);
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (!compiled || typeof compiled !== 'object' || Array.isArray(compiled)) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template compile() must return a result object',
            hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (compiled.ok === false) {
      stdout.write(`${JSON.stringify(compiled)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" validation failed (${compiled?.code ?? 'INVALID_TEMPLATE_INPUT'}).`,
      );
      return 2;
    }
    if (compiled.ok !== true) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template compile() result must include ok: true or ok: false',
            hint: 'Return { ok: true, request, card, blocks } or a structured { ok: false, code, template, missing } object.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    if (!compiled.request || !compiled.card) {
      const failure = {
        ok: false,
        code: 'TEMPLATE_COMPILE_ERROR',
        template: options.template,
        missing: [],
        errors: [
          {
            field: '$',
            code: 'INVALID_TEMPLATE_RESULT',
            why: 'template did not return a request and card',
            hint: 'Successful template compiles must include request and card objects.',
          },
        ],
      };
      stdout.write(`${JSON.stringify(failure)}\n`);
      stderrWrite(
        `agent-lark-send: template "${options.template}" compilation failed (${failure.code}).`,
      );
      return 2;
    }
    request = compiled.request;
  } else {
    try {
      request = normalizeOrThrow(parsed);
    } catch (error) {
      stderrWrite(`agent-lark-send: ${error.message}`);
      return 2;
    }
  }

  const card = compiled?.card ?? renderDecisionCard(request);
  if (options.dryRun) {
    const result = {
      ok: true,
      dry_run: true,
      request_id: request.request_id,
      card_schema: '2.0',
    };
    if (compiled) {
      result.template = options.template;
      result.blocks = compiled.blocks;
    }
    result.card = card;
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
      card: compiled?.card ?? null,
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
