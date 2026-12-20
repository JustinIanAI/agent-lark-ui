/**
 * Outbound table CLI: render a three-tier adaptive `TableSpec` as a Feishu/Lark
 * Card 2.0 and send it to a chat (or reply to a message).
 *
 * Reuses the bridge `.env` (`LARK_APP_ID` / `LARK_APP_SECRET` or `FEISHU_*`).
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  ConfigError,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
  resolveEnvFilePath,
} from './config.mjs';
import { createLogger } from './logger.mjs';
import {
  MAX_UPLOAD_BYTES,
  MediaError,
  inspectImageFile,
  uploadImage,
} from './media.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import {
  TABLE_MODES,
  normalizeTableSpec,
  renderTableCard,
  resolveTableLayoutMode,
} from './table-card.mjs';

export const TABLE_SEND_USAGE = `Usage: agent-lark-table.mjs --table <path|-> [options]

Required:
  --table <path|->          TableSpec JSON file, or "-" for stdin

Target (one of, required unless --dry-run):
  --chat-id <oc_...>        Send to a chat via im.message.create
  --message-id <om_...>     Reply to a message via im.message.reply

Options:
  --title <string>          Card 2.0 header title (defaults to TableSpec.title)
  --mode <mode>             auto (default) | native_table | kv_cards | wide_fallback
  --image <path>            Local PNG/JPEG/GIF/WebP/BMP uploaded and embedded as
                            wide_image for wide_fallback tables
  --env-file <path>         Override the agent-lark-ui .env file
  --dry-run                 Validate and print the Card 2.0 JSON without calling Feishu
  --json                    Machine-readable result
  -h, --help                Show this help

Examples:
  node bin/agent-lark-table.mjs --table examples/table-native-metrics.json --dry-run --json
  node bin/agent-lark-table.mjs --table examples/table-wide-matrix.json --image ./matrix.png --chat-id oc_xxx --json
  node bin/agent-lark-table.mjs --table examples/table-long-comparison.json --message-id om_xxx --mode kv_cards --json`;

const VALUE_FLAGS = new Set([
  '--table',
  '--chat-id',
  '--message-id',
  '--title',
  '--mode',
  '--image',
  '--env-file',
]);
const BOOLEAN_FLAGS = new Set(['--dry-run', '--json', '--help', '-h']);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export class TableSendError extends Error {
  /**
   * @param {string} message
   * @param {{code?: string, cause?: unknown}} [options]
   */
  constructor(message, { code = 'TABLE_SEND_ERROR', cause } = {}) {
    super(message);
    this.name = 'TableSendError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (!id.startsWith(prefix)) {
    throw new UsageError(`${label} must start with "${prefix}" (got "${id}").`);
  }
}

function argFlagName(token) {
  if (typeof token !== 'string') return '';
  if (token.startsWith('--') && token.includes('=')) {
    return token.slice(0, token.indexOf('='));
  }
  return token;
}

function prescanEnvFileArg(argv = []) {
  let envFile;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--env-file') {
      const value = argv[index + 1];
      if (typeof value === 'string' && value !== '' && !value.startsWith('--')) {
        envFile = value;
      }
      index += 1;
    } else if (typeof token === 'string' && token.startsWith('--env-file=')) {
      const value = token.slice('--env-file='.length);
      if (value !== '') envFile = value;
    }
  }
  return envFile;
}

function shouldResolveDefaultChatId(argv = []) {
  let hasTable = false;
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (name === '--help' || name === '-h' || name === '--dry-run') return false;
    if (name === '--table') hasTable = true;
    if (name === '--message-id' || name === '--chat-id') hasTarget = true;
  }
  return hasTable && !hasTarget;
}

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseTableSendArgs(argv = [], parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = {
    table: '',
    chatId: '',
    messageId: '',
    title: undefined,
    mode: 'auto',
    image: '',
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
      if (token === '--json') opts.json = true;
      else if (token === '--dry-run') opts.dryRun = true;
      else opts.help = true;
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
      if (
        value === undefined ||
        BOOLEAN_FLAGS.has(value) ||
        VALUE_FLAGS.has(value.split('=')[0])
      ) {
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') throw new UsageError(`Empty value for ${flag}.`);

    switch (flag) {
      case '--table':
        opts.table = value;
        break;
      case '--chat-id':
        opts.chatId = value;
        break;
      case '--message-id':
        opts.messageId = value;
        break;
      case '--title':
        opts.title = value;
        break;
      case '--mode':
        opts.mode = value.toLowerCase();
        break;
      case '--image':
        opts.image = value;
        break;
      case '--env-file':
        opts.envFile = value;
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (opts.help) return opts;

  if (!opts.table) throw new UsageError('--table <path|-> is required.');
  if (opts.messageId && opts.chatId) {
    throw new UsageError('Use exactly one of --message-id or --chat-id.');
  }
  if (!opts.dryRun && !opts.messageId && !opts.chatId && defaultChatId) {
    if (!isValidChatId(defaultChatId)) {
      throw new UsageError(
        'FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)',
      );
    }
    opts.chatId = defaultChatId;
  }
  if (!opts.dryRun && !opts.messageId && !opts.chatId) {
    throw new UsageError('One of --message-id or --chat-id is required.');
  }
  if (opts.messageId) assertTargetShape('message', opts.messageId);
  if (opts.chatId) assertTargetShape('chat', opts.chatId);

  if (!TABLE_MODES.includes(opts.mode)) {
    throw new UsageError(`--mode must be one of ${TABLE_MODES.join(', ')}.`);
  }

  return opts;
}

async function readTableFile(file, stdin) {
  if (file === '-') {
    if (typeof stdin?.setEncoding === 'function') stdin.setEncoding('utf8');
    if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
      throw new Error('stdin is not available for --table -.');
    }
    const chunks = [];
    for await (const chunk of stdin) chunks.push(String(chunk));
    return chunks.join('');
  }
  return fs.readFileSync(path.resolve(file), 'utf8');
}

async function readTable(options, io) {
  let raw;
  try {
    raw = await readTableFile(options.table, io.stdin ?? process.stdin);
  } catch (error) {
    throw new UsageError(
      error?.code === 'ENOENT'
        ? `Table file not found: ${options.table}`
        : `Cannot read table: ${error?.message ?? error}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`Table file is not valid JSON: ${error?.message ?? error}`);
  }
  try {
    return normalizeTableSpec(parsed);
  } catch (error) {
    const detail = Array.isArray(error?.errors)
      ? error.errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')
      : error?.message ?? String(error);
    throw new UsageError(`Invalid TableSpec: ${detail}`);
  }
}

function scrubSecrets(message, secrets) {
  let value = String(message);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[redacted]');
    }
  }
  return value;
}

function applyModeOverride(spec, mode) {
  if (mode === 'auto') return spec;
  return { ...spec, mode };
}

/**
 * Render and send one TableSpec as a Card 2.0 to a chat or as a reply.
 *
 * @param {object} params
 * @param {object} params.client Feishu SDK client
 * @param {{type: 'chat'|'message', id: string}} params.target
 * @param {object} params.table TableSpec (raw or normalized)
 * @param {string} [params.title]
 * @param {string} [params.subtitle]
 * @param {string} [params.headerTemplate]
 * @param {string} [params.imagePath] uploaded for wide_fallback tables only
 * @param {number} [params.maxBytes]
 * @param {'message'|'avatar'} [params.imageType]
 * @param {object} [params.logger]
 * @param {string[]} [params.secrets]
 */
export async function sendTableCard({
  client,
  target,
  table,
  title,
  subtitle,
  headerTemplate,
  imagePath,
  maxBytes = MAX_UPLOAD_BYTES,
  imageType = 'message',
  logger,
  secrets = [],
} = {}) {
  if (
    !target ||
    !['chat', 'message'].includes(target.type) ||
    typeof target.id !== 'string' ||
    target.id === '' ||
    !target.id.startsWith(target.type === 'message' ? 'om_' : 'oc_')
  ) {
    throw new TableSendError('Invalid table send target.', {
      code: 'INVALID_TARGET',
    });
  }
  const sender =
    target.type === 'message'
      ? client?.im?.message?.reply
      : client?.im?.message?.create;
  if (typeof sender !== 'function') {
    throw new TableSendError('Feishu SDK client is not available.', {
      code: 'CLIENT_UNAVAILABLE',
    });
  }

  let spec;
  try {
    spec = normalizeTableSpec(table);
  } catch (error) {
    throw new TableSendError(
      `Invalid table spec: ${error?.message ?? error}`,
      { code: 'INVALID_TABLE', cause: error },
    );
  }

  const layoutMode = resolveTableLayoutMode(spec);
  let uploaded;
  if (imagePath && layoutMode === 'wide_fallback') {
    if (typeof client?.im?.image?.create !== 'function') {
      throw new TableSendError('Feishu SDK client is not available.', {
        code: 'CLIENT_UNAVAILABLE',
      });
    }
    try {
      uploaded = await uploadImage({
        client,
        filePath: imagePath,
        imageType,
        maxBytes,
      });
    } catch (error) {
      const raw = scrubSecrets(error?.message ?? String(error), secrets);
      const message = /^Failed to upload image/i.test(raw)
        ? raw
        : `Failed to upload image: ${raw}`;
      throw new TableSendError(message, {
        code: error instanceof MediaError ? error.code : 'UPLOAD_FAILED',
        cause: error,
      });
    }
    spec = {
      ...spec,
      wide_image: {
        img_key: uploaded.image_key,
        ...(spec.wide_image?.alt ? { alt: spec.wide_image.alt } : {}),
      },
    };
  }

  let card;
  try {
    card = renderTableCard(spec, {
      title,
      subtitle,
      header_template: headerTemplate,
    });
  } catch (error) {
    throw new TableSendError(`Cannot render table card: ${error?.message ?? error}`, {
      code: 'RENDER_FAILED',
      cause: error,
    });
  }
  const content = JSON.stringify(card);

  let response;
  try {
    if (target.type === 'message') {
      response = await client.im.message.reply({
        path: { message_id: target.id },
        data: { msg_type: 'interactive', content },
      });
    } else {
      response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.id, msg_type: 'interactive', content },
      });
    }
  } catch (error) {
    throw new TableSendError(
      `Failed to send table card: ${scrubSecrets(error?.message ?? error, secrets)}`,
      { code: 'SEND_FAILED', cause: error },
    );
  }

  if (!response || (typeof response.code === 'number' && response.code !== 0)) {
    const code = response?.code ?? 'unknown';
    const msg = scrubSecrets(response?.msg ?? 'unknown error', secrets);
    throw new TableSendError(
      `Feishu API rejected the table card: code=${code} msg=${msg}`,
      { code: 'FEISHU_API_ERROR' },
    );
  }

  const result = {
    ok: true,
    mode: layoutMode,
    target: { type: target.type, id: target.id },
    msg_type: 'interactive',
    card_schema: '2.0',
    message_id: response?.data?.message_id ?? null,
  };
  if (uploaded) {
    result.image_key = uploaded.image_key;
    result.bytes = uploaded.bytes;
    result.ext = uploaded.ext;
  } else if (imagePath) {
    result.image_ignored = true;
  }

  logger?.debug?.('Sent Feishu table card', {
    mode: layoutMode,
    target_type: target.type,
    target_id: target.id,
    message_id: result.message_id,
    image_key: result.image_key,
  });
  return result;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/env/sdk/client for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  let opts;
  try {
    let defaultChatId = '';
    if (shouldResolveDefaultChatId(argv)) {
      defaultChatId = resolveDefaultChatId({
        env: io.env ?? process.env,
        envFile: prescanEnvFileArg(argv),
        cwd: io.cwd,
        packageRoot: io.packageRoot,
        existsSync: io.existsSync,
        readFileSync: io.readFileSync,
      }).chat_id;
    }
    opts = parseTableSendArgs(argv, { defaultChatId });
  } catch (error) {
    stderrWrite(`agent-lark-table: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return 2;
  }

  if (opts.help) {
    stdout.write(`${TABLE_SEND_USAGE}\n`);
    return 0;
  }

  if (opts.dryRun && opts.envFile !== undefined) {
    try {
      resolveEnvFilePath({
        explicitPath: opts.envFile,
        env: io.env ?? process.env,
        cwd: io.cwd,
        packageRoot: io.packageRoot,
        existsSync: io.existsSync,
      });
    } catch (error) {
      if (error instanceof ConfigError) {
        stderrWrite(`agent-lark-table: ${error.message}`);
        return 2;
      }
      throw error;
    }
  }

  let spec;
  try {
    spec = await readTable(opts, io);
  } catch (error) {
    stderrWrite(`agent-lark-table: ${error.message}`);
    return 2;
  }
  spec = applyModeOverride(spec, opts.mode);

  const target = opts.messageId
    ? { type: 'message', id: opts.messageId }
    : opts.chatId
      ? { type: 'chat', id: opts.chatId }
      : null;

  let imageInfo;
  if (opts.image) {
    try {
      imageInfo = inspectImageFile(opts.image, {
        maxBytes: io.maxBytes ?? MAX_UPLOAD_BYTES,
      });
    } catch (error) {
      stderrWrite(`agent-lark-table: ${error.message}`);
      return 2;
    }
  }

  if (opts.dryRun) {
    const resolvedMode = resolveTableLayoutMode(spec);
    let cardSpec = spec;
    if (opts.image && resolvedMode === 'wide_fallback') {
      cardSpec = {
        ...spec,
        wide_image: {
          img_key: 'img_dry_run_placeholder',
          ...(spec.wide_image?.alt ? { alt: spec.wide_image.alt } : {}),
        },
      };
    }
    const card = renderTableCard(cardSpec, { title: opts.title });
    const result = {
      ok: true,
      dry_run: true,
      mode: resolvedMode,
      requested_mode: opts.mode,
      table: {
        title: spec.title ?? null,
        columns: spec.columns.length,
        rows: spec.rows.length,
      },
      target,
      card_schema: '2.0',
      card,
      message: {
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    };
    if (imageInfo) result.image = imageInfo;

    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(
        `agent-lark-table: [dry-run] ${resolvedMode} (${spec.columns.length} cols × ${spec.rows.length} rows)${target ? ` -> ${target.type} ${target.id}` : ''}\n`,
      );
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return 0;
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: opts.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-table: ${error.message}`);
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
    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const result = await sendTableCard({
      client,
      target,
      table: spec,
      title: opts.title,
      imagePath: opts.image || undefined,
      maxBytes: io.maxBytes ?? config.mediaUploadMaxBytes ?? MAX_UPLOAD_BYTES,
      logger,
      secrets: [config.appSecret],
    });

    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(
        `Sent ${result.mode} table card to ${target.type} ${target.id} (message_id: ${result.message_id ?? '(none)'})${result.image_key ? `, image_key: ${result.image_key}` : ''}\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(
      `agent-lark-table: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`,
    );
    return error instanceof UsageError ? 2 : 1;
  }
}
