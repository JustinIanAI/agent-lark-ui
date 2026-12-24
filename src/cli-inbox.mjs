/**
 * Unified CLI `agent-lark-ui inbox pull|ack` (Wave 3 Slice 1, REQ-W3-022).
 *
 * Local durable inbox consumer surface: read-only peek (default), whole-group
 * claim, and idempotent lease-fenced ACK. Uses the shared
 * `src/inbox-consumer.mjs` module so CLI and MCP semantics stay identical.
 */

import { loadConfig } from './config.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';
import {
  createConfiguredInbox,
  peekInboundQueue,
  claimInboundQueue,
  ackInboundQueue,
  INBOX_CONSUMER_JSON_LIMIT_DEFAULT,
  INBOX_CONSUMER_PEER_LIMIT_MAX,
  INBOX_CONSUMER_CLAIM_LIMIT_MAX,
} from './inbox-consumer.mjs';

const USAGE = [
  'Usage: agent-lark-ui inbox <pull|ack> [options]',
  'Pull subcommand:',
  '  agent-lark-ui inbox pull [--chat-id <id>] [--peek | --claim]',
  '                           [--limit <n>] [--json] [--env-file <path>]',
  'Ack subcommand:',
  '  agent-lark-ui inbox ack --message-id <id> [--message-id <id>...]',
  '                          [--message-ids <id,id,...>]',
  '                          [--lease-id <lease_id>]',
  '                          [--json] [--env-file <path>]',
  '',
].join('\n');

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function oneLine(text, limit = 300) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, limit);
}

function invalid(message) {
  return { error: message };
}

function parseValueToken(flag, value, argv, index) {
  if (value !== undefined) return { value, nextIndex: index };
  const next = argv[index + 1];
  if (next === undefined || next === '' || next.startsWith('--')) {
    return { error: `${flag} requires a value` };
  }
  return { value: next, nextIndex: index + 1 };
}

function splitFlag(arg) {
  if (!arg.startsWith('--')) return { flag: arg, inlineValue: undefined, hasInline: false };
  const eq = arg.indexOf('=');
  if (eq === -1) return { flag: arg, inlineValue: undefined, hasInline: false };
  return { flag: arg.slice(0, eq), inlineValue: arg.slice(eq + 1), hasInline: true };
}

function validateMessageId(id) {
  if (
    typeof id !== 'string' ||
    id.length < 1 ||
    id.length > 256 ||
    id.trim() === '' ||
    CONTROL_RE.test(id)
  ) {
    return false;
  }
  return true;
}

function validateLeaseId(id) {
  if (
    typeof id !== 'string' ||
    id.length < 1 ||
    id.length > 128 ||
    id.trim() === '' ||
    CONTROL_RE.test(id)
  ) {
    return false;
  }
  return true;
}

function validateChatId(id) {
  return typeof id === 'string' && SAFE_CHAT_ID_RE.test(id);
}

function parsePullArgs(argv) {
  const options = {
    mode: null,
    chatId: undefined,
    limit: undefined,
    json: false,
    envFile: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return { options };
    }
    if (arg === '--peek' || arg === '--claim') {
      const mode = arg === '--peek' ? 'peek' : 'claim';
      if (options.mode !== null && options.mode !== mode) {
        return invalid('--peek and --claim are mutually exclusive');
      }
      options.mode = mode;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const { flag, inlineValue, hasInline } = splitFlag(arg);
    if (flag === '--chat-id' || flag === '--limit' || flag === '--env-file') {
      if (hasInline && inlineValue === '') return invalid(`${flag} requires a value`);
      const parsed = parseValueToken(flag, hasInline ? inlineValue : undefined, argv, index);
      if (parsed.error) return invalid(parsed.error);
      index = parsed.nextIndex;
      const value = parsed.value;
      if (flag === '--chat-id') {
        if (options.chatId !== undefined) return invalid('duplicate --chat-id');
        if (!validateChatId(value)) return invalid('invalid --chat-id value');
        options.chatId = value;
      } else if (flag === '--env-file') {
        if (options.envFile !== undefined) return invalid('duplicate --env-file');
        options.envFile = value;
      } else {
        if (options.limit !== undefined) return invalid('duplicate --limit');
        if (!/^\d+$/.test(value)) return invalid('--limit must be an integer');
        options.limit = Number(value);
      }
      continue;
    }
    if (arg.startsWith('-')) return invalid(`unknown option: ${arg}`);
    return invalid(`unexpected argument: ${arg}`);
  }
  const mode = options.mode ?? 'peek';
  if (options.limit !== undefined) {
    const max = mode === 'peek' ? INBOX_CONSUMER_PEER_LIMIT_MAX : INBOX_CONSUMER_CLAIM_LIMIT_MAX;
    if (options.limit < 1 || options.limit > max) {
      return invalid(`--limit for ${mode} must be between 1 and ${max}`);
    }
  }
  return { options: { ...options, mode } };
}

function parseAckArgs(argv) {
  const options = {
    messageIds: [],
    leaseId: undefined,
    json: false,
    envFile: undefined,
    help: false,
  };
  const seen = new Set();
  const addId = (id) => {
    if (!validateMessageId(id)) return false;
    if (!seen.has(id)) {
      seen.add(id);
      options.messageIds.push(id);
    }
    return true;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return { options };
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    const { flag, inlineValue, hasInline } = splitFlag(arg);
    if (flag === '--message-id' || flag === '--message-ids' || flag === '--lease-id' || flag === '--env-file') {
      if (hasInline && inlineValue === '') return invalid(`${flag} requires a value`);
      const parsed = parseValueToken(flag, hasInline ? inlineValue : undefined, argv, index);
      if (parsed.error) return invalid(parsed.error);
      index = parsed.nextIndex;
      const value = parsed.value;
      if (flag === '--message-id') {
        if (!addId(value)) return invalid('invalid --message-id value');
      } else if (flag === '--message-ids') {
        const parts = value.split(',');
        for (const part of parts) {
          if (part === '' || !addId(part)) return invalid('invalid --message-ids value');
        }
      } else if (flag === '--lease-id') {
        if (options.leaseId !== undefined) return invalid('duplicate --lease-id');
        if (!validateLeaseId(value)) return invalid('invalid --lease-id value');
        options.leaseId = value;
      } else {
        if (options.envFile !== undefined) return invalid('duplicate --env-file');
        options.envFile = value;
      }
      continue;
    }
    if (arg.startsWith('-')) return invalid(`unknown option: ${arg}`);
    return invalid(`unexpected argument: ${arg}`);
  }
  if (options.messageIds.length === 0) return invalid('at least one message id is required');
  if (options.messageIds.length > 500) return invalid('at most 500 message ids are allowed');
  return { options };
}

function scrubErrorMessage(error, scrubber) {
  const raw = error?.message ?? String(error ?? 'unknown error');
  const scrubbed = typeof scrubber === 'function' ? scrubber(raw) : raw;
  return oneLine(scrubbed);
}

async function resolveConfig(io, envFile) {
  const loader = typeof io.loadConfig === 'function' ? io.loadConfig : loadConfig;
  const options = {
    env: io.env ?? process.env,
    envFile,
    cwd: io.cwd ?? process.cwd(),
    requireWebhook: false,
    requireCredentials: false,
  };
  if (io.packageRoot !== undefined) options.packageRoot = io.packageRoot;
  if (io.existsSync !== undefined) options.existsSync = io.existsSync;
  if (io.readFileSync !== undefined) options.readFileSync = io.readFileSync;
  return loader(options);
}

function buildScrubber(io, config) {
  if (typeof io.scrubber === 'function') return io.scrubber;
  const secrets = [config?.webhookUrl, config?.appSecret, config?.appId].filter(
    (value) => typeof value === 'string' && value !== '',
  );
  return (text) => scrubConfiguredSecrets(String(text), secrets);
}

/**
 * Run `agent-lark-ui inbox ...`.
 *
 * @param {string[]} [argv]
 * @param {object} [io]
 * @returns {Promise<number>} exit code
 */
export async function runInboxCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const args = Array.isArray(argv) ? [...argv] : [];
  const fail = (message, code = 2) => {
    stderr.write(`agent-lark-ui inbox: ${oneLine(message)}\n`);
    return code;
  };

  // Leading global flags (unified CLI prepends `--env-file <path>`).
  let leadingEnvFile;
  let index = 0;
  let subcommand;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      stdout.write(USAGE);
      return 0;
    }
    if (arg === '--env-file' || arg.startsWith('--env-file=')) {
      const { flag, inlineValue, hasInline } = splitFlag(arg);
      if (hasInline && inlineValue === '') return fail(`${flag} requires a value`);
      const parsed = parseValueToken(flag, hasInline ? inlineValue : undefined, args, index);
      if (parsed.error) return fail(parsed.error);
      index = parsed.nextIndex;
      if (leadingEnvFile !== undefined) return fail('duplicate --env-file');
      leadingEnvFile = parsed.value;
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) return fail(`unknown option: ${arg}`);
    subcommand = arg;
    index += 1;
    break;
  }
  if (subcommand === undefined) return fail('missing subcommand (expected pull or ack)');
  const rest = args.slice(index);
  if (subcommand === 'help') {
    stdout.write(USAGE);
    return 0;
  }
  const isPull = subcommand === 'pull';
  const isAck = subcommand === 'ack';
  if (!isPull && !isAck) return fail(`unknown subcommand: ${subcommand}`);

  const parsed = isPull ? parsePullArgs(rest) : parseAckArgs(rest);
  if (parsed.error) return fail(parsed.error);
  const options = parsed.options;
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }
  if (leadingEnvFile !== undefined && options.envFile !== undefined) {
    return fail('duplicate --env-file');
  }
  const envFile = options.envFile ?? leadingEnvFile ?? io.envFile;

  let config;
  try {
    config = await resolveConfig(io, envFile);
  } catch (error) {
    return fail(scrubErrorMessage(error, io.scrubber));
  }
  const scrubber = buildScrubber(io, config);

  let inbox;
  try {
    const factory = typeof io.createInbox === 'function' ? io.createInbox : createConfiguredInbox;
    const nowFn =
      typeof io.now === 'function'
        ? io.now
        : typeof io.now === 'number'
          ? () => io.now
          : () => Date.now();
    inbox = factory(config, { now: nowFn, scrubber, ensure: false });
  } catch (error) {
    return fail(scrubErrorMessage(error, scrubber), 2);
  }

  try {
    if (isPull && options.mode === 'peek') {
      const result = peekInboundQueue({
        inbox,
        chatId: options.chatId,
        limit: options.limit ?? INBOX_CONSUMER_JSON_LIMIT_DEFAULT,
      });
      if (options.json) {
        const payload = {
          ok: true,
          mode: 'peek',
          batches: result.batches,
          total_batches: result.total_batches,
          truncated: result.truncated,
        };
        stdout.write(`${JSON.stringify(payload)}\n`);
      } else {
        const lines = [
          `peek: ${result.total_batches} batch(es), showing ${result.batches.length}, truncated=${result.truncated}`,
        ];
        for (const batch of result.batches) {
          lines.push(
            `- ${batch.chat_id} ${batch.batch_id} ${batch.state} (${batch.message_count}): ${batch.message_ids.join(',')}`,
          );
        }
        stdout.write(scrubber(`${lines.join('\n')}\n`));
      }
      return 0;
    }
    if (isPull && options.mode === 'claim') {
      const nowMs = typeof io.now === 'function'
        ? io.now()
        : typeof io.now === 'number'
          ? io.now
          : Date.now();
      const result = claimInboundQueue({
        inbox,
        chatId: options.chatId,
        limit: options.limit ?? 1,
        at: nowMs,
      });
      if (options.json) {
        const payload = {
          ok: true,
          mode: 'claim',
          batches: result.batches,
          claimed_count: result.claimed_count,
        };
        stdout.write(`${JSON.stringify(payload)}\n`);
      } else {
        const lines = [`claimed: ${result.claimed_count} batch(es)`];
        for (const batch of result.batches) {
          lines.push(
            `- ${batch.chat_id} ${batch.batch_id} lease=${batch.lease_id} lease_expires_at=${batch.lease_expires_at}: ${batch.records.map((record) => record.message_id).join(',')}`,
          );
        }
        stdout.write(scrubber(`${lines.join('\n')}\n`));
      }
      return 0;
    }
    // ack
    const nowMs = typeof io.now === 'function'
      ? io.now()
      : typeof io.now === 'number'
        ? io.now
        : Date.now();
    const envelope = ackInboundQueue({
      inbox,
      messageIds: options.messageIds,
      leaseId: options.leaseId,
      at: nowMs,
    });
    if (options.json) {
      const payload = {
        ok: envelope.ok,
        mode: 'ack',
        acked: envelope.acked,
        already_acked: envelope.already_acked,
        received: envelope.received,
        in_flight: envelope.in_flight,
        dead_letter: envelope.dead_letter,
        unknown: envelope.unknown,
        errors: envelope.errors,
      };
      stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      const lines = [
        `ack: ok=${envelope.ok} acked=${envelope.acked.length} already_acked=${envelope.already_acked.length} received=${envelope.received.length} in_flight=${envelope.in_flight.length} dead_letter=${envelope.dead_letter.length} unknown=${envelope.unknown.length} errors=${envelope.errors.length}`,
      ];
      for (const bucket of ['acked', 'already_acked', 'received', 'in_flight', 'dead_letter', 'unknown']) {
        lines.push(`- ${bucket}: ${envelope[bucket].join(',')}`);
      }
      lines.push(
        `- errors: ${envelope.errors.map((entry) => `${entry.message_id}:${entry.code}`).join(',')}`,
      );
      stdout.write(scrubber(`${lines.join('\n')}\n`));
    }
    return envelope.ok === true ? 0 : 1;
  } catch (error) {
    const code = error?.code === 'INBOX_INVALID_ARGUMENT' ? 2 : 1;
    return fail(scrubErrorMessage(error, scrubber), code);
  }
}
