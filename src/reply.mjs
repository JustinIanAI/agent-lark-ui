/**
 * Outbound replies to Feishu/Lark (CLI entrypoint and arg parser).
 *
 * Core payload construction and delivery live in `./reply-delivery.mjs` and
 * are re-exported here for full backward compatibility.
 */

import fs from 'node:fs';
import path from 'node:path';
import { headerTemplateForIntent } from './im-capability.mjs';
import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveReactionEmoji,
} from './config.mjs';
import { ackInboundMessages, createInboundInbox } from './inbound-inbox.mjs';
import { waitForDispatchedAck } from './inbound-ack.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import { createLogger } from './logger.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { createFeishuClient, loadSdk } from './sdk.mjs';
import {
  CARD_PAYLOAD_BYTE_LIMIT,
  FALLBACK_CARD_TITLE,
  MAX_MESSAGE_CHARS,
  MAX_REPLY_TITLE_LENGTH,
  REPLY_FOLD_MIN_BYTES,
  REPLY_HEADER_TEMPLATES,
  ReplyError,
  UsageError,
  buildCardContent,
  buildCardContentWithMeta,
  buildReplyPayloads,
  buildTextContent,
  chunkText,
  deliverReply,
  extractLeadingCardHeading,
  parseMarkdownSegments,
  scrubSecrets,
  validateHeaderTemplate,
  validateReplyTitle,
} from './reply-delivery.mjs';

export {
  CARD_PAYLOAD_BYTE_LIMIT,
  FALLBACK_CARD_TITLE,
  MAX_MESSAGE_CHARS,
  MAX_REPLY_TITLE_LENGTH,
  REPLY_FOLD_MIN_BYTES,
  REPLY_HEADER_TEMPLATES,
  ReplyError,
  UsageError,
  buildCardContent,
  buildCardContentWithMeta,
  buildReplyPayloads,
  buildTextContent,
  chunkText,
  deliverReply,
  extractLeadingCardHeading,
  parseMarkdownSegments,
};

export const REPLY_USAGE = `Usage: agent-lark-reply.mjs (--message-id <om_...> | --chat-id <oc_...>) (--text <string> | --text-file <path|->) [options]

Target (exactly one, optional with --dry-run):
  --message-id <om_...>   Reply to a Feishu message via im.message.reply
  --chat-id <oc_...>      Send to a chat via im.message.create

Content (exactly one):
  --text <string>         Inline reply text
  --text-file <path|->    Read reply text from a file, or "-" for stdin

Options:
  --format <text|card>    text (default) or a Card 2.0 interactive card (Markdown
                          with auto pipe-table rendering and --- horizontal rules)
  --title <string>        Card 2.0 header title (card format only; optional — a
                          leading #/##/### Markdown heading is auto-promoted)
  --template <color>      Card 2.0 header color (card format only; default blue;
                          may be used with an auto-promoted heading)
  --intent <success|info|warning|error>
                          Semantic Card 2.0 header intent mapped through the IM
                          capability profile (success→green, info→blue,
                          warning→orange, error→red). Wins over --template;
                          card format only, rejected with --no-header. Does
                          not set a title.
  --no-header             Card 2.0 without a header (card format only; rejects
                          --title/--template/--intent)
  --strict                Fail closed with MISSING_CARD_TITLE when a card has no
                          --title and no leading heading (card format only;
                          rejects --format text / --no-header). Default (without
                          --strict) derives a fallback header title and reports
                          an IMPLICIT_TITLE_FALLBACK warning so delivery is
                          never blocked.
  --env-file <path>       Override the .env file. Variables inside it (e.g.
                          AGENT_LARK_DEFAULT_TITLE, default '通知') feed the
                          fallback header title; a non-empty process
                          environment value still overrides the file.
  --no-reaction           Skip the working→done reaction transition
  --done-emoji <type|none> Override FEISHU_DONE_EMOJI for this reply ("none"/"off"/"false" skips the entire reaction transition)
  --ack-message-id <om_...>  Ack an inbound inbox record without sending (requires AGENT_LARK_INBOUND_INBOX_DIR). Mutually exclusive with --message-id, --chat-id, --text, --text-file and --dry-run.
  --lease-id <lease_id>   Lease id (1-128 chars) for the inbox record. Valid only with --message-id (auto-ack) or --ack-message-id; required to complete an in_flight record without waiting.
  --dry-run               Validate and print rendered payload JSON without Feishu
  --json                  Print a machine-readable delivery result. --json /
                          --dry-run --json results include a structured
                          warnings[] field — e.g. [{ code:
                          "IMPLICIT_TITLE_FALLBACK", message, suggestion }] —
                          populated when the fallback header title derivation
                          occurs (delivery still succeeds); empty otherwise.
  -h, --help              Show this help

Examples:
  node bin/agent-lark-reply.mjs --message-id om_xxx --text-file /tmp/reply.md --format card --json
  node bin/agent-lark-reply.mjs --chat-id oc_example --format card \
    --text-file examples/reply-card2-markdown.md --dry-run --json
  printf 'hello' | node bin/agent-lark-reply.mjs --chat-id oc_xxx --text-file -`;

const VALUE_FLAGS = new Set([
  '--message-id',
  '--chat-id',
  '--text',
  '--text-file',
  '--format',
  '--title',
  '--template',
  '--intent',
  '--env-file',
  '--done-emoji',
  '--ack-message-id',
  '--lease-id',
]);

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--json',
  '--no-reaction',
  '--no-header',
  '--strict',
  '--help',
  '-h',
]);

const LEASE_ID_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_LEASE_ID_LENGTH = 128;

function validateLeaseIdFlag(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_LEASE_ID_LENGTH ||
    value.trim() === '' ||
    LEASE_ID_CONTROL_RE.test(value)
  ) {
    throw new UsageError(
      `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
    );
  }
  return value;
}

function parseDoneEmojiFlag(value, { label = '--done-emoji' } = {}) {
  if (String(value ?? '').trim() === '') {
    throw new UsageError(`${label} must not be blank.`);
  }
  try {
    return resolveReactionEmoji(value, '', label);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (!id.startsWith(prefix)) {
    throw new UsageError(
      `${label} must start with "${prefix}" (got "${id}").`,
    );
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
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (
      name === '--help' ||
      name === '-h' ||
      name === '--dry-run' ||
      name === '--ack-message-id'
    ) {
      return false;
    }
    if (name === '--message-id' || name === '--chat-id') hasTarget = true;
  }
  return !hasTarget;
}

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseReplyArgs(argv, parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = {
    messageId: '',
    chatId: '',
    text: undefined,
    textFile: undefined,
    format: 'text',
    title: undefined,
    template: undefined,
    intent: undefined,
    noHeader: false,
    strict: false,
    envFile: undefined,
    noReaction: false,
    doneEmoji: undefined,
    ackMessageId: '',
    leaseId: undefined,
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
      else if (token === '--no-reaction') opts.noReaction = true;
      else if (token === '--no-header') opts.noHeader = true;
      else if (token === '--strict') opts.strict = true;
      else opts.help = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }

    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);

    if (BOOLEAN_FLAGS.has(flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }

    if (value === undefined) {
      index += 1;
      value = args[index];
      if (value === undefined || BOOLEAN_FLAGS.has(value) || VALUE_FLAGS.has(value.split('=')[0])) {
        if (flag === '--intent') {
          throw new UsageError(
            'INVALID_INTENT: --intent requires one of success, info, warning, error.',
          );
        }
        if (flag === '--lease-id') {
          throw new UsageError(
            `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
          );
        }
        throw new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') {
      if (flag === '--intent') {
        throw new UsageError(
          'INVALID_INTENT: --intent requires one of success, info, warning, error.',
        );
      }
      if (flag === '--lease-id') {
        throw new UsageError(
          `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
        );
      }
      throw new UsageError(`Empty value for ${flag}.`);
    }

    switch (flag) {
      case '--message-id':
        opts.messageId = value;
        break;
      case '--chat-id':
        opts.chatId = value;
        break;
      case '--text':
        opts.text = value;
        break;
      case '--text-file':
        opts.textFile = value;
        break;
      case '--format':
        opts.format = value.toLowerCase();
        break;
      case '--title':
        opts.title = value;
        break;
      case '--template':
        opts.template = value;
        break;
      case '--intent':
        opts.intent = value;
        break;
      case '--env-file':
        opts.envFile = value;
        break;
      case '--done-emoji':
        opts.doneEmoji = parseDoneEmojiFlag(value);
        break;
      case '--ack-message-id':
        opts.ackMessageId = value;
        break;
      case '--lease-id':
        opts.leaseId = validateLeaseIdFlag(value);
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  if (opts.help) return opts;

  if (opts.leaseId !== undefined && !opts.messageId && !opts.ackMessageId) {
    throw new UsageError(
      '--lease-id requires --message-id or --ack-message-id.',
    );
  }

  if (opts.ackMessageId) {
    if (opts.intent !== undefined) {
      throw new UsageError('--intent is only supported with --format card.');
    }
    if (opts.messageId || opts.chatId || opts.text !== undefined || opts.textFile !== undefined || opts.dryRun) {
      throw new UsageError(
        '--ack-message-id cannot be combined with --message-id, --chat-id, --text, --text-file or --dry-run.',
      );
    }
    assertTargetShape('message', opts.ackMessageId);
    return opts;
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
  if (opts.messageId && opts.chatId) {
    throw new UsageError('Use exactly one of --message-id or --chat-id.');
  }
  if (opts.messageId) assertTargetShape('message', opts.messageId);
  if (opts.chatId) assertTargetShape('chat', opts.chatId);

  if (opts.text === undefined && opts.textFile === undefined) {
    throw new UsageError('One of --text or --text-file is required.');
  }
  if (opts.text !== undefined && opts.textFile !== undefined) {
    throw new UsageError('Use exactly one of --text or --text-file.');
  }

  if (opts.format !== 'text' && opts.format !== 'card') {
    throw new UsageError('--format must be "text" or "card".');
  }

  if (opts.format === 'text') {
    if (opts.title !== undefined) {
      throw new UsageError('--title is only supported with --format card.');
    }
    if (opts.template !== undefined) {
      throw new UsageError('--template is only supported with --format card.');
    }
    if (opts.intent !== undefined) {
      throw new UsageError('--intent is only supported with --format card.');
    }
    if (opts.noHeader) {
      throw new UsageError('--no-header is only supported with --format card.');
    }
    if (opts.strict) {
      throw new UsageError('--strict is only supported with --format card.');
    }
  }

  if (opts.strict && opts.noHeader) {
    throw new UsageError('--strict cannot be combined with --no-header.');
  }

  if (opts.noHeader && opts.title !== undefined) {
    throw new UsageError('--no-header cannot be combined with --title.');
  }
  if (opts.noHeader && opts.template !== undefined) {
    throw new UsageError('--no-header cannot be combined with --template.');
  }
  if (opts.noHeader && opts.intent !== undefined) {
    throw new UsageError(
      '--no-header cannot be combined with --title, --template, or --intent.',
    );
  }

  if (opts.title !== undefined) {
    try {
      const normalized = validateReplyTitle(opts.title);
      if (normalized === undefined) {
        throw new UsageError('--title must not be blank.');
      }
      opts.title = normalized;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError(error.message.replace(/^title\b/, '--title'));
    }
  }

  if (opts.template !== undefined) {
    try {
      validateHeaderTemplate(opts.template);
    } catch (error) {
      throw new UsageError(
        error.message.replace(/^header_template\b/, '--template'),
      );
    }
  }

  if (opts.intent !== undefined) {
    try {
      headerTemplateForIntent(opts.intent);
    } catch (error) {
      throw new UsageError(`INVALID_INTENT: ${error.message}`);
    }
  }

  return opts;
}

async function readStream(stream) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new ReplyError('stdin is not available for --text-file -.');
  }
  let data = '';
  if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
  for await (const chunk of stream) data += chunk;
  return data;
}

/**
 * Resolve reply text from --text, --text-file, or stdin.
 */
export async function resolveReplyText(
  opts,
  { stdin = process.stdin, readFile = fs.promises.readFile } = {},
) {
  let text;
  try {
    if (opts.text !== undefined) {
      text = opts.text;
    } else if (opts.textFile === '-') {
      text = await readStream(stdin);
    } else {
      text = await readFile(path.resolve(opts.textFile), 'utf8');
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ReplyError(`Text file not found: ${opts.textFile}`);
    }
    if (error instanceof ReplyError) throw error;
    throw new ReplyError(`Cannot read reply text: ${error?.message ?? error}`);
  }

  if (String(text).trim() === '') {
    throw new ReplyError('Reply text is empty.');
  }
  return String(text);
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client for tests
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
    opts = parseReplyArgs(argv, { defaultChatId });
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
    if (error instanceof UsageError) {
      stderrWrite('Run with --help for usage.');
    }
    return 2;
  }

  if (opts.help) {
    stdout.write(`${REPLY_USAGE}\n`);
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
        stderrWrite(`agent-lark-reply: ${error.message}`);
        return 2;
      }
      throw error;
    }
  }

  if (opts.ackMessageId) {
    let config;
    try {
      config = loadConfig({
        env: io.env ?? process.env,
        envFile: opts.envFile,
        requireWebhook: false,
      });
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return 2;
    }
    if (!config.inboundInboxDir) {
      stderrWrite('agent-lark-reply: INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.');
      return 2;
    }
    try {
      const inbox = createInboundInbox({
        dir: config.inboundInboxDir,
        now: () => Date.now(),
        scrubber: (text) =>
          scrubConfiguredSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
      });
      const envelope = ackInboundMessages({
        inbox,
        messageIds: [opts.ackMessageId],
        ...(opts.leaseId !== undefined ? { leaseId: opts.leaseId } : {}),
      });
      stdout.write(`${JSON.stringify(envelope)}\n`);
      return envelope.ok ? 0 : 1;
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return 1;
    }
  }

  if (opts.dryRun) {
    try {
      const text = await resolveReplyText(opts, {
        stdin: io.stdin ?? process.stdin,
        readFile: io.readFile,
      });
      const payloads = buildReplyPayloads({
        text,
        format: opts.format,
        title: opts.title,
        headerTemplate: opts.template,
        intent: opts.intent,
        noHeader: opts.noHeader,
        strict: opts.strict,
        env: io.env ?? process.env,
        envFile: opts.envFile,
        packageRoot: io.packageRoot,
        maxChars: io.maxChars,
      });
      const target = opts.messageId
        ? { type: 'message', id: opts.messageId }
        : opts.chatId
          ? { type: 'chat', id: opts.chatId }
          : null;
      const result = {
        ok: true,
        dry_run: true,
        target,
        format: opts.format,
        chunks: payloads.length,
        warnings: payloads.warnings ?? [],
      };
      if (opts.format === 'card') result.card_schema = '2.0';
      result.payloads = payloads;
      for (const warning of result.warnings) {
        stderrWrite(`[warn] ${warning.code}: ${warning.message}`);
      }
      stdout.write(
        opts.json
          ? `${JSON.stringify(result)}\n`
          : `${JSON.stringify(result, null, 2)}\n`,
      );
      return 0;
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return error instanceof UsageError ? 2 : 1;
    }
  }

  let config;
  try {
    config = loadConfig({
      env: io.env ?? process.env,
      envFile: opts.envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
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
    const text = await resolveReplyText(opts, {
      stdin: io.stdin ?? process.stdin,
      readFile: io.readFile,
    });

    const sdk = io.sdk ?? (await loadSdk());
    const client = io.client ?? createFeishuClient(sdk, config);
    const target = opts.messageId
      ? { type: 'message', id: opts.messageId }
      : { type: 'chat', id: opts.chatId };

    const result = await deliverReply({
      client,
      target,
      text,
      format: opts.format,
      title: opts.title,
      headerTemplate: opts.template,
      intent: opts.intent,
      noHeader: opts.noHeader,
      strict: opts.strict,
      env: io.env ?? process.env,
      envFile: opts.envFile,
      packageRoot: io.packageRoot,
      maxChars: io.maxChars,
      logger,
      secrets: [config.appSecret],
    });
    for (const warning of result.warnings ?? []) {
      stderrWrite(`[warn] ${warning.code}: ${warning.message}`);
    }

    // Reaction lifecycle: only a live reply to a specific message replaces the
    // bridge's working reaction with the done reaction. Best-effort only —
    // `completeMessageReaction` never throws and never fails delivery.
    //
    // v1.1.0 Layer ② (REQ-V11-012 / AC-27/28): auto-ACK uses the shared
    // lease-aware bounded-wait helper. With --lease-id it commits immediately;
    // without a lease an in_flight record is polled read-only for the push
    // bridge `markDispatched` race, and recall during the wait returns terminal
    // `recalled` immediately. Failures are structured in `result.ack` plus a
    // visible INBOUND_ACK_FAILED warning instead of a silent log line.
    const reportAckFailure = (ackCode) => {
      logger.warn('inbound auto-ack failed (non-fatal): INBOUND_ACK_FAILED', {
        message_id: target.id,
        code: ackCode,
      });
      if (!opts.json) {
        stderrWrite(
          scrubSecrets(
            `agent-lark-reply: warning: INBOUND_ACK_FAILED: ${ackCode} (message_id=${target.id})`,
            [config.appSecret, config.appId, config.webhookUrl],
          ),
        );
      }
    };
    if (target.type === 'message' && config.inboundInboxDir) {
      const inboxClock = () => {
        if (typeof io.inboxNow === 'function') {
          try {
            const value = io.inboxNow();
            if (typeof value === 'number' && Number.isFinite(value)) return value;
          } catch {
            // fall through
          }
        }
        if (typeof io.now === 'function') {
          try {
            const value = io.now();
            if (typeof value === 'number' && Number.isFinite(value)) return value;
          } catch {
            // fall through
          }
        }
        return Date.now();
      };
      try {
        const inbox = createInboundInbox({
          dir: config.inboundInboxDir,
          now: inboxClock,
          scrubber: (text) =>
            scrubConfiguredSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
        });
        const ackSleep =
          typeof io.sleep === 'function'
            ? io.sleep
            : typeof io.waitSleep === 'function'
              ? io.waitSleep
              : undefined;
        const ackOutcome = await waitForDispatchedAck({
          inbox,
          messageId: target.id,
          ...(opts.leaseId !== undefined ? { leaseId: opts.leaseId } : {}),
          now: inboxClock,
          ...(ackSleep !== undefined ? { sleep: ackSleep } : {}),
        });
        if (ackOutcome.ok) {
          result.ack = {
            ok: true,
            message_id: target.id,
            status: ackOutcome.status,
          };
        } else {
          const ackCode =
            typeof ackOutcome.code === 'string'
              ? ackOutcome.code
              : 'INBOX_ACK_FAILED';
          result.ack = { ok: false, message_id: target.id, code: ackCode };
          const ackWarning = {
            code: 'INBOUND_ACK_FAILED',
            message_id: target.id,
            ack_code: ackCode,
          };
          result.warnings = [
            ...(Array.isArray(result.warnings) ? result.warnings : []),
            ackWarning,
          ];
          reportAckFailure(ackCode);
        }
      } catch (error) {
        const ackCode =
          typeof error?.code === 'string' && error.code.startsWith('INBOX_')
            ? error.code
            : 'INBOX_ACK_FAILED';
        result.ack = { ok: false, message_id: target.id, code: ackCode };
        const ackWarning = {
          code: 'INBOUND_ACK_FAILED',
          message_id: target.id,
          ack_code: ackCode,
        };
        result.warnings = [
          ...(Array.isArray(result.warnings) ? result.warnings : []),
          ackWarning,
        ];
        reportAckFailure(ackCode);
      }
    }

    if (target.type === 'message' && !opts.noReaction && opts.doneEmoji !== '') {
      const doneEmoji =
        opts.doneEmoji !== undefined
          ? opts.doneEmoji
          : (config.doneEmoji ?? DEFAULT_DONE_EMOJI);
      result.reaction = await completeMessageReaction(client, {
        messageId: target.id,
        workingEmoji: config.ackEmoji ?? DEFAULT_ACK_EMOJI,
        doneEmoji,
        logger,
      });
    }

    if (opts.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const ids = result.message_ids.length
        ? result.message_ids.join(', ')
        : '(none returned)';
      stdout.write(
        `Sent ${result.chunks} ${result.format} message(s) to ${target.type} ${target.id}. message_ids: ${ids}\n`,
      );
    }
    return 0;
  } catch (error) {
    stderrWrite(`agent-lark-reply: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  }
}
