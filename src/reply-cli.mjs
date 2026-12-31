/**
 * Outbound reply CLI: parse CLI arguments, resolve text from flags/file/stdin,
 * handle standalone inbound ACK, and deliver replies via `src/reply.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  UsageError,
  assertTargetShape,
  bootstrapSendCli,
  createInboxClock,
  createLiveFeishuContext,
  parseCliFlags,
  parseDoneEmojiFlag,
  resolveAckSleep,
  resolveAndValidateTarget,
  scrubSecrets,
} from './cli-helpers.mjs';
import { DEFAULT_ACK_EMOJI, DEFAULT_DONE_EMOJI, loadConfig } from './config.mjs';
import { headerTemplateForIntent } from './im-capability.mjs';
import { waitForDispatchedAck } from './inbound-ack.mjs';
import { ackInboundMessages, createInboundInbox } from './inbound-inbox.mjs';
import { MAX_LEASE_ID_LENGTH, validateLeaseId } from './internal/inbound-validation.mjs';
import { completeMessageReaction } from './reactions.mjs';
import { ReplyError, buildReplyPayloads, deliverReply, validateHeaderTemplate, validateReplyTitle } from './reply.mjs';

export { UsageError };

export const REPLY_USAGE = `Usage: agent-lark-reply.mjs (--message-id <om_...> | --chat-id <oc_...>) (--text <string> | --text-file <path|->) [options]

Target (exactly one, optional with --dry-run):
  --message-id <om_...>   Reply to a Feishu message via im.message.reply
  --chat-id <oc_...>      Send to a chat via im.message.create

Content (exactly one):
  --text <string>         Short single-line inline reply text (sent verbatim;
                          for multi-line messages prefer --text-file <path> or
                          stdin "-" to avoid literal "\\n" escapes)
  --text-file <path|->    Read reply text from a file, or "-" for stdin
                          (preferred for multi-line / Markdown replies)

Options:
  --format <text|card>    text (default) or a Card 2.0 interactive card (Markdown
                          with auto pipe-table rendering and --- horizontal rules;
                          standard GFM pipe tables require ASCII "|" header,
                          delimiter and data rows, while fullwidth-bar
                          pseudo-tables emit FULLWIDTH_PIPE_PSEUDO_TABLE warnings)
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
  # Prefer --text-file or stdin ("-") for multi-line messages:
  node bin/agent-lark-reply.mjs --message-id om_xxx --text-file /tmp/reply.md --format card --json
  node bin/agent-lark-reply.mjs --chat-id oc_example --format card \\
    --text-file examples/reply-card2-markdown.md --dry-run --json
  printf '# Summary\\n\\n- item 1\\n- item 2\\n' | node bin/agent-lark-reply.mjs --chat-id oc_xxx --text-file - --format card`;

const REPLY_DEFAULT_CHAT_SKIP_FLAGS = new Set(['--help', '-h', '--dry-run', '--ack-message-id']);

const invalidIntentError = () =>
  new UsageError('INVALID_INTENT: --intent requires one of success, info, warning, error.');

const invalidLeaseIdError = () =>
  new UsageError(
    `INVALID_LEASE_ID: --lease-id must be a non-empty string of at most ${MAX_LEASE_ID_LENGTH} characters without control characters.`,
  );

function validateLeaseIdFlag(value) {
  if (!validateLeaseId(value)) {
    throw invalidLeaseIdError();
  }
  return value;
}

const REPLY_BOOLEAN_FLAGS = {
  '--dry-run': 'dryRun',
  '--json': 'json',
  '--no-reaction': 'noReaction',
  '--no-header': 'noHeader',
  '--strict': 'strict',
  '--help': 'help',
  '-h': 'help',
};

const REPLY_VALUE_FLAGS = {
  '--message-id': 'messageId',
  '--chat-id': 'chatId',
  '--text': 'text',
  '--text-file': 'textFile',
  '--format': { key: 'format', transform: (value) => value.toLowerCase() },
  '--title': 'title',
  '--template': 'template',
  '--intent': { key: 'intent', missingError: invalidIntentError, emptyError: invalidIntentError },
  '--env-file': 'envFile',
  '--done-emoji': { key: 'doneEmoji', transform: parseDoneEmojiFlag },
  '--ack-message-id': 'ackMessageId',
  '--lease-id': {
    key: 'leaseId',
    transform: validateLeaseIdFlag,
    missingError: invalidLeaseIdError,
    emptyError: invalidLeaseIdError,
  },
};

/**
 * Parse CLI arguments and validate required combinations.
 *
 * @param {string[]} argv
 * @param {{ defaultChatId?: string }} [parserOptions]
 */
export function parseReplyArgs(argv, parserOptions = {}) {
  const { defaultChatId } = parserOptions ?? {};
  const opts = parseCliFlags(argv, {
    defaults: {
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
    },
    booleanFlags: REPLY_BOOLEAN_FLAGS,
    valueFlags: REPLY_VALUE_FLAGS,
  });

  if (opts.help) return opts;

  if (opts.leaseId !== undefined && !opts.messageId && !opts.ackMessageId) {
    throw new UsageError('--lease-id requires --message-id or --ack-message-id.');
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

  resolveAndValidateTarget(opts, { defaultChatId });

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
    throw new UsageError('--no-header cannot be combined with --title, --template, or --intent.');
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
      throw new UsageError(error.message.replace(/^header_template\b/, '--template'));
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
export async function resolveReplyText(opts, { stdin = process.stdin, readFile = fs.promises.readFile } = {}) {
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

const LITERAL_ESCAPED_NEWLINE_WARNING = Object.freeze({
  code: 'LITERAL_ESCAPED_NEWLINE',
  message: 'Inline --text contains literal "\\n" escape sequence(s), which are sent verbatim without unescaping.',
  suggestion:
    'For multi-line replies, pass --text-file <path> or pipe via stdin (--text-file -) instead of inline --text.',
});

/**
 * Detect literal escaped newline sequences (`\n` / `\r\n`) passed via inline
 * `--text` without mutating or unescaping `text`.
 *
 * Only triggers when `opts.text !== undefined` (never for `--text-file` or
 * stdin `-`). Excludes escaped backslashes where an even number of
 * backslashes precedes `n` (e.g. `\\n`, `\\r\\n`).
 *
 * @param {{ text?: string }} opts
 * @param {string} text
 * @returns {{ code: string, message: string, suggestion: string } | null}
 */
export function detectInlineLiteralEscapedNewline(opts, text) {
  if (!opts || opts.text === undefined || typeof text !== 'string' || !text.includes('\\')) {
    return null;
  }
  let backslashes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === 'n' && backslashes % 2 === 1) {
      return { ...LITERAL_ESCAPED_NEWLINE_WARNING };
    }
    backslashes = 0;
  }
  return null;
}

/**
 * CLI entry point. Returns the process exit code.
 *
 * @param {string[]} argv
 * @param {object} [io] injectable streams/sdk/client for tests
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const boot = bootstrapSendCli(argv, io, {
    programName: 'agent-lark-reply',
    usage: REPLY_USAGE,
    parseArgs: parseReplyArgs,
    defaultChatOptions: { skipFlags: REPLY_DEFAULT_CHAT_SKIP_FLAGS },
  });
  if (!boot.ok) return boot.exitCode;
  const { opts, stdout, stderrWrite } = boot;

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
        scrubber: (text) => scrubSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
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
      const inlineNewlineWarning = detectInlineLiteralEscapedNewline(opts, text);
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
      const warnings = [
        ...(Array.isArray(payloads.warnings) ? payloads.warnings : []),
        ...(inlineNewlineWarning ? [inlineNewlineWarning] : []),
      ];
      const result = {
        ok: true,
        dry_run: true,
        target,
        format: opts.format,
        chunks: payloads.length,
        warnings,
      };
      if (opts.format === 'card') result.card_schema = '2.0';
      result.payloads = payloads;
      for (const warning of result.warnings) {
        stderrWrite(`[warn] ${warning.code}: ${warning.message}`);
      }
      stdout.write(opts.json ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
      return 0;
    } catch (error) {
      stderrWrite(`agent-lark-reply: ${error.message}`);
      return error instanceof UsageError ? 2 : 1;
    }
  }

  const live = createLiveFeishuContext(io, {
    programName: 'agent-lark-reply',
    envFile: opts.envFile,
    stderrWrite,
  });
  if (!live.ok) return live.exitCode;
  const { config, logger, resolveClient } = live;

  try {
    const text = await resolveReplyText(opts, {
      stdin: io.stdin ?? process.stdin,
      readFile: io.readFile,
    });
    const inlineNewlineWarning = detectInlineLiteralEscapedNewline(opts, text);

    const client = await resolveClient();
    const target = opts.messageId ? { type: 'message', id: opts.messageId } : { type: 'chat', id: opts.chatId };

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
    if (inlineNewlineWarning) {
      result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), inlineNewlineWarning];
    }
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
          scrubSecrets(`agent-lark-reply: warning: INBOUND_ACK_FAILED: ${ackCode} (message_id=${target.id})`, [
            config.appSecret,
            config.appId,
            config.webhookUrl,
          ]),
        );
      }
    };
    if (target.type === 'message' && config.inboundInboxDir) {
      const inboxClock = createInboxClock(io);
      try {
        const inbox = createInboundInbox({
          dir: config.inboundInboxDir,
          now: inboxClock,
          scrubber: (text) => scrubSecrets(text, [config.webhookUrl, config.appSecret, config.appId]),
        });
        const ackSleep = resolveAckSleep(io);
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
          const ackCode = typeof ackOutcome.code === 'string' ? ackOutcome.code : 'INBOX_ACK_FAILED';
          result.ack = { ok: false, message_id: target.id, code: ackCode };
          const ackWarning = {
            code: 'INBOUND_ACK_FAILED',
            message_id: target.id,
            ack_code: ackCode,
          };
          result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), ackWarning];
          reportAckFailure(ackCode);
        }
      } catch (error) {
        const ackCode =
          typeof error?.code === 'string' && error.code.startsWith('INBOX_') ? error.code : 'INBOX_ACK_FAILED';
        result.ack = { ok: false, message_id: target.id, code: ackCode };
        const ackWarning = {
          code: 'INBOUND_ACK_FAILED',
          message_id: target.id,
          ack_code: ackCode,
        };
        result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), ackWarning];
        reportAckFailure(ackCode);
      }
    }

    if (target.type === 'message' && !opts.noReaction && opts.doneEmoji !== '') {
      const doneEmoji = opts.doneEmoji !== undefined ? opts.doneEmoji : (config.doneEmoji ?? DEFAULT_DONE_EMOJI);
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
      const ids = result.message_ids.length ? result.message_ids.join(', ') : '(none returned)';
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
