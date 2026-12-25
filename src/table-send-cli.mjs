/**
 * Outbound table CLI: parse CLI arguments, read a `TableSpec` from file or
 * stdin, and send it as a Feishu/Lark Card 2.0 message.
 *
 * Reuses the bridge `.env` (`LARK_APP_ID` / `LARK_APP_SECRET` or `FEISHU_*`).
 */

import fs from 'node:fs';
import path from 'node:path';

import { UsageError, bootstrapSendCli, parseCliFlags, resolveAndValidateTarget, scrubSecrets } from './cli-helpers.mjs';
import { loadConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { MAX_UPLOAD_BYTES, inspectImageFile } from './media.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import { TABLE_MODES, normalizeTableSpec, renderTableCard, resolveTableLayoutMode } from './table-card.mjs';
import { sendTableCard } from './table-send.mjs';

export { UsageError };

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

const TABLE_BOOLEAN_FLAGS = {
  '--dry-run': 'dryRun',
  '--json': 'json',
  '--help': 'help',
  '-h': 'help',
};

const TABLE_VALUE_FLAGS = {
  '--table': 'table',
  '--chat-id': 'chatId',
  '--message-id': 'messageId',
  '--title': 'title',
  '--mode': { key: 'mode', transform: (value) => value.toLowerCase() },
  '--image': 'image',
  '--env-file': 'envFile',
};

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseTableSendArgs(argv = [], parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = parseCliFlags(argv, {
    defaults: {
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
    },
    booleanFlags: TABLE_BOOLEAN_FLAGS,
    valueFlags: TABLE_VALUE_FLAGS,
  });

  if (opts.help) return opts;

  if (!opts.table) throw new UsageError('--table <path|-> is required.');
  resolveAndValidateTarget(opts, { defaultChatId });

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
      : (error?.message ?? String(error));
    throw new UsageError(`Invalid TableSpec: ${detail}`);
  }
}

function applyModeOverride(spec, mode) {
  if (mode === 'auto') return spec;
  return { ...spec, mode };
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/env/sdk/client for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const boot = bootstrapSendCli(argv, io, {
    programName: 'agent-lark-table',
    usage: TABLE_SEND_USAGE,
    parseArgs: parseTableSendArgs,
    defaultChatOptions: { requiredFlags: ['--table'] },
  });
  if (!boot.ok) return boot.exitCode;
  const { opts, stdout, stderrWrite } = boot;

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
    stderrWrite(`agent-lark-table: ${scrubSecrets(error?.message ?? error, [config.appSecret])}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
