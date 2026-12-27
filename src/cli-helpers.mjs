/**
 * Shared internal CLI helpers for argument/flag parsing, `--env-file` handling,
 * target validation, `--done-emoji` validation, wrapper meta flags, single-line
 * sanitization, config/secret loading, and secret scrubbing across CLI
 * entrypoints (`table-send-cli.mjs`, `image-send-cli.mjs`, `reply-cli.mjs`,
 * `decision-send-cli.mjs`, `bridge-cli.mjs`, `mcp-cli.mjs`, `cli-inbox.mjs`,
 * `recall.mjs`).
 * Internal module only (not exported via `package.json`).
 */

import fs from 'node:fs';
import path from 'node:path';

import { resolveFeishuClient } from './channels/feishu-runtime.mjs';
import { isSoleVersionFlag, readPackageVersion, writeVersion } from './cli-meta.mjs';
import {
  ConfigError,
  isValidChatId,
  loadConfig,
  resolveDefaultChatId,
  resolveEnvFilePath,
  resolveReactionEmoji,
} from './config.mjs';
import { UsageError } from './internal/errors.mjs';
import { oneLine } from './internal/utils.mjs';
import { createLogger } from './logger.mjs';
import { scrubConfiguredSecrets } from './security/redact.mjs';

const DEFAULT_SKIP_FLAGS = new Set(['--help', '-h', '--dry-run']);
const DEFAULT_TARGET_FLAGS = new Set(['--message-id', '--chat-id']);

export { UsageError, oneLine };

/**
 * Extract the flag name from a CLI token (stripping any `=value` suffix on
 * `--long=value` tokens).
 *
 * @param {unknown} token
 * @returns {string}
 */
export function argFlagName(token) {
  if (typeof token !== 'string') return '';
  if (token.startsWith('--') && token.includes('=')) {
    return token.slice(0, token.indexOf('='));
  }
  return token;
}

/**
 * Pre-scan argv for `--env-file <path>` or `--env-file=<path>` before full
 * argument parsing so default chat / store resolution can read the requested
 * env file.
 *
 * @param {string[]} [argv]
 * @returns {string | undefined}
 */
export function prescanEnvFileArg(argv = []) {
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

/**
 * Decide whether a CLI invocation should resolve the default chat ID from
 * environment / `.env` configuration.
 *
 * @param {string[]} [argv]
 * @param {{
 *   skipFlags?: Iterable<string>,
 *   requiredFlags?: Iterable<string> | null,
 *   targetFlags?: Iterable<string>,
 * }} [options]
 * @returns {boolean}
 */
export function shouldResolveDefaultChatId(
  argv = [],
  { skipFlags = DEFAULT_SKIP_FLAGS, requiredFlags = null, targetFlags = DEFAULT_TARGET_FLAGS } = {},
) {
  const skipSet = skipFlags instanceof Set ? skipFlags : new Set(skipFlags);
  const targetSet = targetFlags instanceof Set ? targetFlags : new Set(targetFlags);
  const reqSet = requiredFlags == null ? null : requiredFlags instanceof Set ? requiredFlags : new Set(requiredFlags);

  let hasRequired = reqSet === null;
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (skipSet.has(name)) return false;
    if (reqSet !== null && reqSet.has(name)) hasRequired = true;
    if (targetSet.has(name)) hasTarget = true;
  }
  return hasRequired && !hasTarget;
}

/**
 * Assert that a Feishu target ID has the expected prefix (`om_` for messages,
 * `oc_` for chats).
 *
 * @param {'message' | 'chat'} type
 * @param {string} id
 */
export function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (typeof id !== 'string' || !id.startsWith(prefix)) {
    throw new UsageError(`${label} must start with "${prefix}" (got "${id}").`);
  }
}

/**
 * Scrub configured secrets (and percent-encoded variants) from CLI output or
 * error messages.
 *
 * @param {unknown} message
 * @param {string[] | string} [secrets]
 * @returns {string}
 */
export function scrubSecrets(message, secrets = []) {
  return scrubConfiguredSecrets(message, secrets);
}

/**
 * Split a long CLI flag (`--flag=value`) into its flag name and inline value.
 *
 * @param {unknown} arg
 * @returns {{ flag: unknown, inlineValue: string | undefined, hasInline: boolean }}
 */
export function splitFlag(arg) {
  if (typeof arg !== 'string' || !arg.startsWith('--')) {
    return { flag: arg, inlineValue: undefined, hasInline: false };
  }
  const eq = arg.indexOf('=');
  if (eq === -1) return { flag: arg, inlineValue: undefined, hasInline: false };
  return { flag: arg.slice(0, eq), inlineValue: arg.slice(eq + 1), hasInline: true };
}

/**
 * Parse a required flag value either from an inline `=value` token or the next
 * argv token, rejecting empty values and flag-like (`--*`) next tokens.
 *
 * @param {string} flag
 * @param {string | undefined} value
 * @param {string[]} argv
 * @param {number} index
 * @returns {{ value: string, nextIndex: number } | { error: string }}
 */
export function parseValueToken(flag, value, argv, index) {
  if (value !== undefined) {
    if (value === '') return { error: `${flag} requires a value` };
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next === '' || next.startsWith('--')) {
    return { error: `${flag} requires a value` };
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Consume `--env-file <path>` or `--env-file=<path>` at `argv[index]`,
 * rejecting duplicates and empty/missing/flag-like values.
 *
 * @param {string[]} argv
 * @param {number} index
 * @param {string | undefined} currentEnvFile
 * @returns {null | { envFile: string, nextIndex: number } | { error: string }}
 */
export function consumeEnvFileFlag(argv, index, currentEnvFile) {
  const arg = argv[index];
  if (arg !== '--env-file' && (typeof arg !== 'string' || !arg.startsWith('--env-file='))) {
    return null;
  }
  if (currentEnvFile !== undefined) return { error: 'duplicate --env-file' };
  if (arg === '--env-file') {
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      return { error: '--env-file requires a value' };
    }
    return { envFile: value, nextIndex: index + 1 };
  }
  const value = arg.slice('--env-file='.length);
  if (value === '') return { error: '--env-file requires a value' };
  return { envFile: value, nextIndex: index };
}

/**
 * Validate and normalize `--done-emoji` flag values via `resolveReactionEmoji`,
 * wrapping validation errors in `UsageError`.
 *
 * @param {unknown} value
 * @param {{ label?: string }} [options]
 * @returns {string}
 */
export function parseDoneEmojiFlag(value, { label = '--done-emoji' } = {}) {
  if (String(value ?? '').trim() === '') {
    throw new UsageError(`${label} must not be blank.`);
  }
  try {
    return resolveReactionEmoji(value, '', label);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

/**
 * Write a standardized wrapper CLI usage error to stderr and return exit code 2.
 *
 * @param {{ write: (chunk: string) => unknown }} stderr
 * @param {string} programName
 * @param {string} message
 * @returns {number}
 */
export function writeUsageError(stderr, programName, message) {
  stderr.write(`${programName}: ${message}\nRun with --help for usage.\n`);
  return 2;
}

/**
 * Handle sole `--version`/`-v` and `--help`/`-h` meta flags for daemon wrapper
 * CLIs, returning `0` when handled or `null` otherwise.
 *
 * @param {string[]} argv
 * @param {{ stdout?: { write: (chunk: string) => unknown }, usageText?: string | (() => string) }} [options]
 * @returns {0 | null}
 */
export function parseWrapperMetaFlags(argv, { stdout = undefined, usageText = undefined } = {}) {
  if (isSoleVersionFlag(argv)) {
    writeVersion(stdout, readPackageVersion());
    return 0;
  }
  if (Array.isArray(argv) && argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    stdout.write(typeof usageText === 'function' ? usageText() : String(usageText ?? ''));
    return 0;
  }
  return null;
}

/**
 * Load CLI configuration while forwarding injectable I/O options (`env`, `cwd`,
 * `packageRoot`, `existsSync`, `readFileSync`, `loadConfig`) and overrides.
 *
 * @param {object} [io]
 * @param {object} [overrides]
 * @returns {any}
 */
export function loadCliConfig(io = {}, overrides = {}) {
  const loader = typeof io.loadConfig === 'function' ? io.loadConfig : loadConfig;
  return loader({
    env: io.env ?? process.env,
    cwd: io.cwd ?? process.cwd(),
    ...(io.packageRoot !== undefined ? { packageRoot: io.packageRoot } : {}),
    ...(io.existsSync !== undefined ? { existsSync: io.existsSync } : {}),
    ...(io.readFileSync !== undefined ? { readFileSync: io.readFileSync } : {}),
    ...overrides,
  });
}

/**
 * Collect non-empty secret strings from a loaded config object for redaction.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @returns {string[]}
 */
export function collectConfigSecrets(config) {
  if (!config || typeof config !== 'object') return [];
  return [config.appSecret, config.webhookUrl, config.appId].filter(
    /** @returns {value is string} */ (value) => typeof value === 'string' && value.length > 0,
  );
}

/**
 * @typedef {object} ValueFlagDescriptor
 * @property {string} [key]
 * @property {(value: string, opts: Record<string, any>) => any} [transform]
 * @property {(value: string, opts: Record<string, any>) => void} [onValue]
 * @property {() => Error} [missingError]
 * @property {() => Error} [emptyError]
 */

/**
 * Table-driven CLI flag parser built on `splitFlag`.
 *
 * Supports boolean flags, value flags (inline `--flag=value` or space-separated
 * `--flag value`), optional value transformers or custom handlers, per-flag
 * missing/empty `UsageError` factories, and a configurable flag-token boundary
 * predicate.
 *
 * @template {Record<string, any>} T
 * @param {string[]} argv
 * @param {{
 *   defaults: T,
 *   booleanFlags?: Record<string, string>,
 *   valueFlags?: Record<string, string | ValueFlagDescriptor>,
 *   isFlagToken?: (token: unknown) => boolean,
 * }} config
 * @returns {T}
 */
export function parseCliFlags(
  argv = [],
  { defaults, booleanFlags = {}, valueFlags = {}, isFlagToken } = /** @type {any} */ ({}),
) {
  const opts = /** @type {Record<string, any>} */ ({ ...defaults });
  const flagBoundary =
    typeof isFlagToken === 'function'
      ? isFlagToken
      : (token) =>
          typeof token === 'string' &&
          (Object.hasOwn(booleanFlags, token) || Object.hasOwn(valueFlags, token.split('=')[0]));

  const args = [...argv];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token === '') {
      throw new UsageError('Unexpected empty argument.');
    }

    if (Object.hasOwn(booleanFlags, token)) {
      opts[booleanFlags[token]] = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument: ${token}`);
    }

    const { flag: rawFlag, inlineValue, hasInline } = splitFlag(token);
    const flag = /** @type {string} */ (rawFlag);
    let value = hasInline ? inlineValue : undefined;

    if (Object.hasOwn(booleanFlags, flag)) {
      throw new UsageError(`Option ${flag} does not take a value.`);
    }
    if (!Object.hasOwn(valueFlags, flag)) {
      throw new UsageError(`Unknown option: ${flag}`);
    }

    const rawDescriptor = valueFlags[flag];
    const descriptor = typeof rawDescriptor === 'string' ? { key: rawDescriptor } : rawDescriptor;

    if (value === undefined) {
      index += 1;
      value = args[index];
      if (value === undefined || flagBoundary(value)) {
        throw typeof descriptor.missingError === 'function'
          ? descriptor.missingError()
          : new UsageError(`Missing value for ${flag}.`);
      }
    }
    if (value === '') {
      throw typeof descriptor.emptyError === 'function'
        ? descriptor.emptyError()
        : new UsageError(`Empty value for ${flag}.`);
    }

    if (typeof descriptor.onValue === 'function') {
      descriptor.onValue(value, opts);
    } else if (descriptor.key) {
      opts[descriptor.key] = typeof descriptor.transform === 'function' ? descriptor.transform(value, opts) : value;
    }
  }

  return /** @type {T} */ (opts);
}

/**
 * Apply `defaultChatId` on non-dry-run runs, validate `isValidChatId`, enforce
 * mutual exclusivity between `--message-id` and `--chat-id`, optionally require
 * a target on `--dry-run`, and validate target ID prefixes via `assertTargetShape`.
 *
 * @param {{ dryRun?: boolean, messageId?: string, chatId?: string }} opts
 * @param {{ defaultChatId?: string, requireTargetOnDryRun?: boolean }} [options]
 */
export function resolveAndValidateTarget(opts, { defaultChatId, requireTargetOnDryRun = false } = {}) {
  if (!opts.dryRun && !opts.messageId && !opts.chatId && defaultChatId) {
    if (!isValidChatId(defaultChatId)) {
      throw new UsageError('FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)');
    }
    opts.chatId = defaultChatId;
  }
  if ((requireTargetOnDryRun || !opts.dryRun) && !opts.messageId && !opts.chatId) {
    throw new UsageError('One of --message-id or --chat-id is required.');
  }
  if (opts.messageId && opts.chatId) {
    throw new UsageError('Use exactly one of --message-id or --chat-id.');
  }
  if (opts.messageId) assertTargetShape('message', opts.messageId);
  if (opts.chatId) assertTargetShape('chat', opts.chatId);
}

/**
 * Shared startup bootstrap for send/reply CLIs: sets up streams, resolves
 * default chat ID (eagerly or lazily), parses CLI arguments with exit-2 error
 * formatting, handles `--help`, and validates explicit `--env-file` on dry-run.
 *
 * @template T
 * @param {string[]} argv
 * @param {Record<string, any> | undefined} io
 * @param {{
 *   programName: string,
 *   usage: string,
 *   parseArgs: (argv: string[], parserOptions: Record<string, any>) => T,
 *   defaultChatOptions?: {
 *     skipFlags?: Iterable<string>,
 *     requiredFlags?: Iterable<string> | null,
 *     targetFlags?: Iterable<string>,
 *   },
 *   lazyDefaultChatId?: boolean,
 *   validateDryRunEnvFile?: boolean,
 * }} config
 * @returns {
 *   | { ok: true, opts: T, stdout: any, stderr: any, stderrWrite: (line: string) => void }
 *   | { ok: false, exitCode: number, stdout: any, stderr: any, stderrWrite: (line: string) => void }
 * }
 */
export function bootstrapSendCli(
  argv,
  io,
  { programName, usage, parseArgs, defaultChatOptions = {}, lazyDefaultChatId = false, validateDryRunEnvFile = true },
) {
  const safeArgv = argv ?? [];
  const safeIo = io ?? {};
  const stdout = safeIo.stdout ?? process.stdout;
  const stderr = safeIo.stderr ?? process.stderr;
  const stderrWrite = (line) => stderr.write(`${line}\n`);

  const resolveDefault = () => {
    if (!shouldResolveDefaultChatId(safeArgv, defaultChatOptions)) {
      return '';
    }
    return resolveDefaultChatId({
      env: safeIo.env ?? process.env,
      envFile: prescanEnvFileArg(safeArgv),
      cwd: safeIo.cwd,
      packageRoot: safeIo.packageRoot,
      existsSync: safeIo.existsSync,
      readFileSync: safeIo.readFileSync,
    }).chat_id;
  };

  let opts;
  try {
    opts = lazyDefaultChatId
      ? parseArgs(safeArgv, { resolveDefaultChatId: resolveDefault })
      : parseArgs(safeArgv, { defaultChatId: resolveDefault() });
  } catch (error) {
    stderrWrite(`${programName}: ${error.message}`);
    if (error instanceof UsageError) stderrWrite('Run with --help for usage.');
    return { ok: false, exitCode: 2, stdout, stderr, stderrWrite };
  }

  if (/** @type {any} */ (opts)?.help) {
    stdout.write(`${usage}\n`);
    return { ok: false, exitCode: 0, stdout, stderr, stderrWrite };
  }

  if (validateDryRunEnvFile && /** @type {any} */ (opts)?.dryRun && /** @type {any} */ (opts)?.envFile !== undefined) {
    try {
      resolveEnvFilePath({
        explicitPath: /** @type {any} */ (opts).envFile,
        env: safeIo.env ?? process.env,
        cwd: safeIo.cwd,
        packageRoot: safeIo.packageRoot,
        existsSync: safeIo.existsSync,
      });
    } catch (error) {
      if (error instanceof ConfigError) {
        stderrWrite(`${programName}: ${error.message}`);
        return { ok: false, exitCode: 2, stdout, stderr, stderrWrite };
      }
      throw error;
    }
  }

  return { ok: true, opts, stdout, stderr, stderrWrite };
}

/**
 * Create a resilient inbox clock using the fallback chain
 * `io.inboxNow -> io.now -> Date.now`, accepting only finite numbers.
 *
 * @param {Record<string, any>} [io]
 * @returns {() => number}
 */
export function createInboxClock(io = {}) {
  const source = io ?? {};
  return () => {
    if (typeof source.inboxNow === 'function') {
      try {
        const value = source.inboxNow();
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      } catch {
        // fall through
      }
    }
    if (typeof source.now === 'function') {
      try {
        const value = source.now();
        if (typeof value === 'number' && Number.isFinite(value)) return value;
      } catch {
        // fall through
      }
    }
    return Date.now();
  };
}

/**
 * Strict value-flag parser built on `splitFlag` and `parseValueToken`.
 *
 * Rejects unknown flags, missing/empty/flag-like values, duplicate value
 * flags, and unexpected positional arguments, returning `{ options }` on
 * success or `{ error }` on failure so callers can map errors into their own
 * envelopes or error classes.
 *
 * @template {Record<string, any>} T
 * @param {string[]} argv
 * @param {{
 *   defaults: T,
 *   booleanFlags?: Record<string, string>,
 *   valueFlags?: Record<string, string> | Map<string, string>,
 * }} config
 * @returns {{ options?: T, error?: string }}
 */
export function parseStrictCliFlags(
  argv = [],
  { defaults, booleanFlags = {}, valueFlags = {} } = /** @type {any} */ ({}),
) {
  const options = /** @type {Record<string, any>} */ ({ ...defaults });
  const valueMap = valueFlags instanceof Map ? valueFlags : new Map(Object.entries(valueFlags));

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (typeof arg === 'string' && Object.hasOwn(booleanFlags, arg)) {
      options[booleanFlags[arg]] = true;
      continue;
    }

    const { flag: rawFlag, inlineValue, hasInline } = splitFlag(arg);
    const flag = typeof rawFlag === 'string' ? rawFlag : '';

    if (hasInline) {
      if (!valueMap.has(flag)) {
        return { error: `unknown option: ${flag}` };
      }
      const parsed = parseValueToken(flag, inlineValue, argv, index);
      if ('error' in parsed) return { error: parsed.error };
      const key = /** @type {string} */ (valueMap.get(flag));
      if (options[key] !== undefined) {
        return { error: `duplicate ${flag}` };
      }
      options[key] = parsed.value;
      index = parsed.nextIndex;
      continue;
    }

    if (typeof arg === 'string' && valueMap.has(arg)) {
      const parsed = parseValueToken(arg, undefined, argv, index);
      if ('error' in parsed) return { error: parsed.error };
      const key = /** @type {string} */ (valueMap.get(arg));
      if (options[key] !== undefined) {
        return { error: `duplicate ${arg}` };
      }
      options[key] = parsed.value;
      index = parsed.nextIndex;
      continue;
    }

    if (typeof arg === 'string' && arg.startsWith('-')) {
      return { error: `unknown option: ${arg}` };
    }
    return { error: `unexpected argument: ${arg}` };
  }

  return { options: /** @type {T} */ (options) };
}

/**
 * Read a UTF-8 JSON document from a file path or stdin (`-`), throwing
 * `UsageError` with parameterized messages for missing files, unavailable
 * stdin, read failures, and invalid JSON.
 *
 * @param {string} file
 * @param {{
 *   stdin?: any,
 *   flag?: string,
 *   label?: string,
 * }} [options]
 * @returns {Promise<any>}
 */
export async function readJsonInput(file, { stdin = process.stdin, flag = '--input', label = 'input' } = {}) {
  const lowerLabel = String(label).toLowerCase();
  const titleLabel = lowerLabel.length > 0 ? lowerLabel[0].toUpperCase() + lowerLabel.slice(1) : 'Input';

  let raw;
  try {
    if (file === '-') {
      if (typeof stdin?.setEncoding === 'function') stdin.setEncoding('utf8');
      if (!stdin || typeof stdin[Symbol.asyncIterator] !== 'function') {
        throw new Error(`stdin is not available for ${flag} -.`);
      }
      const chunks = [];
      for await (const chunk of stdin) chunks.push(String(chunk));
      raw = chunks.join('');
    } else {
      raw = fs.readFileSync(path.resolve(file), 'utf8');
    }
  } catch (error) {
    throw new UsageError(
      error?.code === 'ENOENT'
        ? `${titleLabel} file not found: ${file}`
        : `Cannot read ${lowerLabel}: ${error?.message ?? error}`,
    );
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new UsageError(`${titleLabel} file is not valid JSON: ${error?.message ?? error}`);
  }
}

/**
 * Bootstrap live Feishu CLI execution: load config with `requireWebhook: false`,
 * print prefixed exit-2 config errors, create a `config.appSecret`-redacted
 * stderr logger, and expose a lazy `resolveClient` helper backed by
 * `src/channels/feishu-runtime.mjs`.
 *
 * @param {Record<string, any> | undefined} io
 * @param {{
 *   programName: string,
 *   envFile?: string,
 *   stderrWrite: (line: string) => void,
 * }} options
 * @returns {
 *   | { ok: true, config: any, logger: any, resolveClient: () => Promise<any> }
 *   | { ok: false, exitCode: number }
 * }
 */
export function createLiveFeishuContext(io, { programName, envFile, stderrWrite }) {
  const safeIo = io ?? {};
  let config;
  try {
    config = loadCliConfig(safeIo, {
      envFile,
      requireWebhook: false,
    });
  } catch (error) {
    stderrWrite(`${programName}: ${error?.message ?? error}`);
    return { ok: false, exitCode: 2 };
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

  const resolveClient = () =>
    resolveFeishuClient({
      client: safeIo.client,
      sdk: safeIo.sdk,
      config,
    });

  return { ok: true, config, logger, resolveClient };
}

/**
 * Resolve the injectable sleep function for inbound ACK waits
 * (`io.sleep -> io.waitSleep -> undefined`).
 *
 * @param {Record<string, any>} [io]
 * @returns {((ms: number) => Promise<void>) | undefined}
 */
export function resolveAckSleep(io = {}) {
  const source = io ?? {};
  return typeof source.sleep === 'function'
    ? source.sleep
    : typeof source.waitSleep === 'function'
      ? source.waitSleep
      : undefined;
}
