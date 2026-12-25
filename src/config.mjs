/**
 * Configuration loading for agent-lark-ui.
 *
 * Zero external dependencies: a small .env parser keeps the toolkit easy to
 * audit and avoids pulling in a second runtime dependency.
 *
 * Security rules enforced here:
 *   - Required secrets are validated by presence only; their values never
 *     appear in error messages.
 *   - The webhook URL is validated but only exposed through `webhookDisplay`,
 *     which is redacted to `origin/...`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FEISHU_API_TIMEOUT_MS,
  DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
  DEFAULT_WEBHOOK_MAX_RETRIES,
  WEBHOOK_FORMATS,
} from './internal/defaults.mjs';

/** Package root (`agent-lark-ui`). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);
const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);

/** Default reaction added by the bridge when a message is accepted. */
export const DEFAULT_ACK_EMOJI = 'OnIt';
/** Default reaction added after an outbound reply replaces the working icon. */
export const DEFAULT_DONE_EMOJI = 'DONE';
/** Default periodic outbox drain interval (ms) when outboxPath is enabled. */
export const DEFAULT_OUTBOX_DRAIN_MS = 5_000;
/** Default periodic outbox compaction interval (ms) when outboxPath is enabled. */
export const DEFAULT_OUTBOX_COMPACT_MS = 3_600_000;
/** Default max concurrent deliveries per outbox drain pass. */
export const DEFAULT_OUTBOX_CONCURRENCY = 4;
/** Default periodic inbound inbox GC interval (ms) when inboundInboxDir is enabled. */
export const DEFAULT_INBOUND_GC_MS = 300_000;
/** Default max concurrent chats polled during an inbound reconciliation sweep. */
export const DEFAULT_INBOUND_SWEEP_CONCURRENCY = 4;

const EMOJI_OPT_OUT_VALUES = new Set(['none', 'off', 'false']);
const EMOJI_TYPE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_EMOJI_TYPE_LENGTH = 64;

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Parse a dotenv-style file.
 *
 * Supports comments, blank lines, `export KEY=value`, single/double quotes,
 * inline comments for unquoted values, and CRLF line endings.
 *
 * @param {string} contents
 * @returns {Record<string, string>}
 */
export function parseEnvFile(contents) {
  /** @type {Record<string, string>} */
  const result = {};
  const lines = String(contents ?? '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));

    if (quoted) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      // A comment starts at a `#` preceded by whitespace.
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment).trim();
    }

    result[key] = value;
  }

  return result;
}

/**
 * Resolve which env file to load.
 *
 * Unified priority:
 *   1. Explicit `--env-file` / `envFile` argument (must exist)
 *   2. `AGENT_ENV_FILE`
 *   3. `FEISHU_ENV_FILE`
 *   4. legacy `FEISHU_BRIDGE_ENV_FILE`
 *   5. `<cwd>/.env`
 *   6. legacy `<package>/.env`
 *
 * Empty/whitespace env-var candidates and candidates that do not exist on
 * disk are skipped; only an explicit path must exist.
 *
 * @returns {string|null} absolute path, or null when no optional file exists
 */
export function resolveEnvFilePath({
  explicitPath = undefined,
  env = process.env,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
} = {}) {
  if (explicitPath !== undefined && explicitPath !== null && explicitPath !== '') {
    const resolved = path.resolve(String(explicitPath));
    if (!existsSync(resolved)) {
      throw new ConfigError(`Env file not found: ${resolved}`);
    }
    return resolved;
  }

  const candidates = [
    env.AGENT_ENV_FILE,
    env.FEISHU_ENV_FILE,
    env.FEISHU_BRIDGE_ENV_FILE,
    path.join(cwd ?? process.cwd(), '.env'),
    path.join(packageRoot, '.env'),
  ].filter((candidate) => typeof candidate === 'string' && candidate.trim() !== '');

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (existsSync(resolved)) return resolved;
  }

  return null;
}

/**
 * Resolve env-file variables without requiring credentials.
 *
 * The env file is resolved through the unified order; file values are then
 * overlaid with non-empty process environment values (process env wins).
 * Never writes anything and never requires credentials.
 *
 * @param {object} [options]
 * @returns {{ env_file: string|null, values: Record<string, string> }}
 */
export function resolveConfigValues({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const resolvedEnvFile = resolveEnvFilePath({
    explicitPath: envFile,
    env,
    packageRoot,
    cwd,
    existsSync,
  });
  let fileVars = {};
  if (resolvedEnvFile) {
    const contents = readFileSync(resolvedEnvFile, 'utf8');
    fileVars = parseEnvFile(contents ?? '');
  }
  const values = { ...fileVars };
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      values[key] = String(value);
    }
  }
  return { env_file: resolvedEnvFile, values };
}

/**
 * Parse an optional `FEISHU_DOMAIN` value. Empty/unset defaults to `feishu`;
 * any non-empty value other than `feishu` or `lark` (case-insensitive,
 * trimmed) fails closed with ConfigError.
 *
 * @param {unknown} rawValue
 * @returns {'feishu'|'lark'}
 */
export function parseFeishuDomain(rawValue) {
  const rawDomain = String(rawValue ?? '')
    .trim()
    .toLowerCase();
  const feishuDomain = rawDomain === '' ? 'feishu' : rawDomain;
  if (feishuDomain !== 'feishu' && feishuDomain !== 'lark') {
    throw new ConfigError('FEISHU_DOMAIN must be one of: feishu, lark.');
  }
  return feishuDomain;
}

/**
 * Resolve and validate `FEISHU_DOMAIN` from the unified env/env-file values
 * without requiring credentials.
 *
 * @param {object} [options]
 * @returns {'feishu'|'lark'}
 */
export function resolveFeishuDomain({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const { values } = resolveConfigValues({
    env,
    envFile,
    packageRoot,
    cwd,
    existsSync,
    readFileSync,
  });
  return parseFeishuDomain(values.FEISHU_DOMAIN);
}

/**
 * Canonical default HITL store path (`<packageRoot>/.runtime/hitl-requests.json`).
 * Exported so other modules derive their defaults from the single resolver.
 */
export function defaultHitlStorePath(packageRoot = PACKAGE_ROOT) {
  return path.resolve(path.join(packageRoot, '.runtime', 'hitl-requests.json'));
}

function selectHitlStorePath({ explicitPath, values, packageRoot, cwd }) {
  const baseCwd = cwd ?? process.cwd();
  if (typeof explicitPath === 'string' && explicitPath.trim() !== '') {
    return path.resolve(baseCwd, explicitPath);
  }
  const fromEnv = String(values?.AGENT_HITL_STORE ?? '').trim() || String(values?.FEISHU_HITL_STORE ?? '').trim();
  if (fromEnv !== '') return path.resolve(baseCwd, fromEnv);
  return defaultHitlStorePath(packageRoot);
}

/**
 * Resolve the shared HITL request store path (credential-free, read-only).
 *
 * Precedence: explicit path > AGENT_HITL_STORE > FEISHU_HITL_STORE >
 * `<packageRoot>/.runtime/hitl-requests.json`. Process environment values win
 * over env-file values. Never creates files or directories.
 *
 * @param {object} [options]
 * @returns {string} absolute store path
 */
export function resolveHitlStorePath({
  explicitPath = undefined,
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  // Resolve/validate the env file even when an explicit store path wins, so a
  // missing explicit `--env-file` still surfaces as a ConfigError.
  const { values } = resolveConfigValues({
    env,
    envFile,
    packageRoot,
    cwd,
    existsSync,
    readFileSync,
  });
  return selectHitlStorePath({ explicitPath, values, packageRoot, cwd });
}

/**
 * Validate a Feishu chat id shape (`oc_` followed by 3+ id characters).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidChatId(value) {
  return typeof value === 'string' && /^oc_[A-Za-z0-9_-]{3,}$/.test(value);
}

/**
 * Resolve the optional default chat id from the environment (credential-free).
 *
 * `FEISHU_CHAT_ID` is primary, `LARK_CHAT_ID` is the fallback; process env
 * wins over env-file values and blank values are ignored. No format
 * validation happens here — consumers validate when they use the fallback.
 *
 * @param {object} [options]
 * @returns {{ chat_id: string, source: 'FEISHU_CHAT_ID'|'LARK_CHAT_ID'|null }}
 */
export function resolveDefaultChatId({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const { values } = resolveConfigValues({
    env,
    envFile,
    packageRoot,
    cwd,
    existsSync,
    readFileSync,
  });
  const feishu = String(values.FEISHU_CHAT_ID ?? '').trim();
  if (feishu !== '') return { chat_id: feishu, source: 'FEISHU_CHAT_ID' };
  const lark = String(values.LARK_CHAT_ID ?? '').trim();
  if (lark !== '') return { chat_id: lark, source: 'LARK_CHAT_ID' };
  return { chat_id: '', source: null };
}

/**
 * Resolve the optional audit log path from environment/env-file without
 * requiring Feishu credentials.
 *
 * Precedence: AGENT_LARK_AUDIT_PATH > FEISHU_AUDIT_PATH (process env wins over
 * env-file values). Returns null when unset.
 *
 * @param {object} [options]
 * @returns {string|null}
 */
export function resolveAuditPath({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const { values } = resolveConfigValues({
    env,
    envFile,
    packageRoot,
    cwd,
    existsSync,
    readFileSync,
  });
  const raw = String(values.AGENT_LARK_AUDIT_PATH ?? '').trim() || String(values.FEISHU_AUDIT_PATH ?? '').trim();
  if (raw === '') return null;
  return path.resolve(cwd ?? process.cwd(), raw);
}

/**
 * Resolve the optional outbox store path from environment/env-file without
 * requiring Feishu credentials.
 *
 * Precedence: AGENT_OUTBOX_PATH > FEISHU_OUTBOX_PATH (process env wins over
 * env-file values). Returns null when unset.
 *
 * @param {object} [options]
 * @returns {string|null}
 */
export function resolveOutboxPath({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const { values } = resolveConfigValues({
    env,
    envFile,
    packageRoot,
    cwd,
    existsSync,
    readFileSync,
  });
  const raw = String(values.AGENT_OUTBOX_PATH ?? '').trim() || String(values.FEISHU_OUTBOX_PATH ?? '').trim();
  if (raw === '') return null;
  return path.resolve(cwd ?? process.cwd(), raw);
}

/**
 * Redact a URL to `origin/...` so webhook path/token never lands in logs.
 *
 * @param {string} raw
 * @returns {string}
 */
export function redactUrl(raw) {
  try {
    const url = new URL(String(raw));
    return `${url.origin}/...`;
  } catch {
    return '[invalid-url]';
  }
}

function parseBoolean(raw, fallback) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (value === '') return fallback;
  if (FALSE_VALUES.has(value)) return false;
  if (TRUE_VALUES.has(value)) return true;
  // Unknown values fail closed to the safer default.
  return fallback;
}

/**
 * Resolve a Feishu reaction emoji type setting fail-closed.
 *
 * Unset/empty values (`undefined`, `null`, `''` or whitespace) use `fallback`.
 * The explicit opt-out values `none` / `off` / `false` (case-insensitive)
 * normalize to `''` (disabled). Non-string values fail closed, and C0/DEL
 * control characters are rejected before trimming. Anything else must be a
 * Feishu emoji type: 1–64 characters from `[A-Za-z0-9_-]`.
 *
 * @param {unknown} raw
 * @param {string} fallback
 * @param {string} label
 * @returns {string}
 */
export function resolveReactionEmoji(raw, fallback = '', label = 'reaction emoji') {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'string') {
    throw new ConfigError(`${label} must be a string Feishu emoji type.`);
  }
  // Reject control characters before trimming so "DONE\n" never normalizes to "DONE".
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ConfigError(`${label} must not contain control characters.`);
  }
  const value = raw.trim();
  if (value === '') return fallback;
  if (EMOJI_OPT_OUT_VALUES.has(value.toLowerCase())) return '';
  if (value.length > MAX_EMOJI_TYPE_LENGTH || !EMOJI_TYPE_PATTERN.test(value)) {
    throw new ConfigError(
      `${label} must be a Feishu emoji type of 1-${MAX_EMOJI_TYPE_LENGTH} characters (letters, digits, underscore or hyphen), or "none" to disable.`,
    );
  }
  return value;
}

function parseLogLevel(raw) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (value === '') return 'info';
  if (!LOG_LEVELS.has(value)) {
    throw new ConfigError('LOG_LEVEL must be one of: debug, info, warn, error, silent.');
  }
  return value;
}

function parseList(raw) {
  return Array.from(
    new Set(
      String(raw ?? '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );
}

function parsePositiveInt(raw, fallback, label) {
  const value = String(raw ?? '').trim();
  if (value === '') return fallback;
  if (!/^\d+$/.test(value)) {
    throw new ConfigError(`${label} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${label} must be a positive integer.`);
  }
  return parsed;
}

/**
 * Parse a non-negative integer. `0` is legal (disables that mechanism).
 * Whitespace-padded / non-integer / negative values fail closed.
 */
function parseNonNegativeInt(raw, fallback, label) {
  const value = String(raw ?? '');
  if (value === '') return fallback;
  if (!/^\d+$/.test(value)) {
    throw new ConfigError(`${label} must be a non-negative integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ConfigError(`${label} must be a non-negative integer.`);
  }
  return parsed;
}

function parseWebhookMaxRetries(raw) {
  if (raw === '') return DEFAULT_WEBHOOK_MAX_RETRIES;
  if (!/^[0-5]$/.test(raw)) {
    throw new ConfigError(
      'WEBHOOK_MAX_RETRIES must be an integer between 0 and 5 (single digit 0-5, no surrounding whitespace).',
    );
  }
  return Number(raw);
}

/**
 * Read a key's value straight from the env file text without trimming, so
 * strict validators can reject whitespace-padded values (e.g. " 2 ").
 * Inline comments and matching quotes follow parseEnvFile semantics.
 */
function readRawEnvFileValue(contents, targetKey) {
  let found;
  for (const rawLine of String(contents ?? '').split(/\r?\n/)) {
    let line = rawLine.replace(/^\s+/, '');
    if (!line || line.trim() === '' || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice('export '.length).replace(/^\s+/, '');
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    if (line.slice(0, eq).trim() !== targetKey) continue;
    let value = line.slice(eq + 1);
    const startTrimmed = value.replace(/^\s+/, '');
    const endTrimmed = startTrimmed.replace(/\s+$/, '');
    const quoted =
      endTrimmed.length >= 2 &&
      ((endTrimmed.startsWith('"') && endTrimmed.endsWith('"')) ||
        (endTrimmed.startsWith("'") && endTrimmed.endsWith("'")));
    if (quoted) {
      value = endTrimmed.slice(1, -1);
    } else {
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment);
    }
    found = value;
  }
  return found;
}

function resolveWebhookMaxRetries(env, fileContents) {
  const envValue = env.WEBHOOK_MAX_RETRIES;
  if (envValue !== undefined && String(envValue) !== '') {
    return parseWebhookMaxRetries(String(envValue));
  }
  const fileValue = readRawEnvFileValue(fileContents, 'WEBHOOK_MAX_RETRIES');
  if (fileValue === undefined || fileValue === '') {
    return DEFAULT_WEBHOOK_MAX_RETRIES;
  }
  return parseWebhookMaxRetries(fileValue);
}

/**
 * Create `raw(key)` and `getAny(keys)` lookup helpers layered over `env` and
 * parsed `.env` file variables (`env` wins over file vars).
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} fileVars
 */
function createConfigLookup(env, fileVars) {
  const raw = (key) => {
    const fromEnv = env[key];
    if (fromEnv !== undefined && String(fromEnv).trim() !== '') {
      return String(fromEnv);
    }
    return fileVars[key] ?? '';
  };

  const getAny = (keys) => {
    for (const key of keys) {
      const value = raw(key);
      if (String(value).trim() !== '') return String(value);
    }
    return '';
  };

  return { raw, getAny };
}

/**
 * Parse Feishu/Lark credentials, API domain, and per-request HTTP timeout.
 *
 * @param {{ getAny: (keys: string[]) => string, requireCredentials?: boolean }} params
 */
export function parseCredentialsConfig({ getAny, requireCredentials = true }) {
  const requireValue = (keys, label) => {
    const value = getAny(keys).trim();
    if (!value) {
      throw new ConfigError(
        `Missing required environment variable: ${label}. Copy .env.example to .env and fill it in.`,
      );
    }
    return value;
  };
  const credential = (keys, label) => (requireCredentials ? requireValue(keys, label) : getAny(keys).trim());
  const appId = credential(['LARK_APP_ID', 'FEISHU_APP_ID'], 'LARK_APP_ID (or FEISHU_APP_ID)');
  const appSecret = credential(['LARK_APP_SECRET', 'FEISHU_APP_SECRET'], 'LARK_APP_SECRET (or FEISHU_APP_SECRET)');
  const feishuDomain = parseFeishuDomain(getAny(['FEISHU_DOMAIN']));
  const feishuApiTimeoutMs = parsePositiveInt(
    getAny(['FEISHU_API_TIMEOUT_MS', 'AGENT_FEISHU_API_TIMEOUT_MS']),
    DEFAULT_FEISHU_API_TIMEOUT_MS,
    'FEISHU_API_TIMEOUT_MS (or AGENT_FEISHU_API_TIMEOUT_MS)',
  );
  return { appId, appSecret, feishuDomain, feishuApiTimeoutMs };
}

/**
 * Parse local-HITL mode, outbound webhook URL, format, and retry bounds.
 *
 * @param {{
 *   raw: (key: string) => string,
 *   getAny: (keys: string[]) => string,
 *   env?: Record<string, string | undefined>,
 *   fileContents?: string,
 *   requireWebhook?: boolean,
 *   localHitl?: boolean,
 * }} params
 */
export function parseWebhookConfig({
  raw,
  getAny,
  env = {},
  fileContents = '',
  requireWebhook = true,
  localHitl = false,
}) {
  const rawLocalHitl = raw('AGENT_HITL_LOCAL_ONLY').trim();
  let envLocalHitl = false;
  if (rawLocalHitl !== '') {
    const normalized = rawLocalHitl.toLowerCase();
    if (TRUE_VALUES.has(normalized)) {
      envLocalHitl = true;
    } else if (FALSE_VALUES.has(normalized)) {
      envLocalHitl = false;
    } else {
      throw new ConfigError('AGENT_HITL_LOCAL_ONLY must be a boolean (true/false).');
    }
  }
  const effectiveLocalHitl = localHitl === true || envLocalHitl;

  let webhookUrl = '';
  if (requireWebhook && !effectiveLocalHitl) {
    const rawWebhook = getAny(['AGENT_WEBHOOK_URL']).trim();
    if (!rawWebhook) {
      throw new ConfigError(
        'Missing required environment variable: AGENT_WEBHOOK_URL. Set AGENT_WEBHOOK_URL, or run agent-lark-bridge --local-hitl (or set AGENT_HITL_LOCAL_ONLY=1) for a local-only card-callback loop.',
      );
    }
    webhookUrl = rawWebhook;
    let parsed;
    try {
      parsed = new URL(webhookUrl);
    } catch {
      throw new ConfigError('AGENT_WEBHOOK_URL is not a valid absolute URL (expected http:// or https://).');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ConfigError('AGENT_WEBHOOK_URL must use http:// or https://.');
    }
  } else {
    const rawWebhook = raw('AGENT_WEBHOOK_URL').trim();
    if (rawWebhook) {
      try {
        const parsed = new URL(rawWebhook);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          webhookUrl = rawWebhook;
        }
      } catch {
        // Local-hitl mode and outbound CLIs do not need the webhook; an
        // invalid value is ignored.
      }
    }
  }

  const webhookFormat = (getAny(['AGENT_WEBHOOK_FORMAT', 'WEBHOOK_FORMAT']) || 'generic').trim().toLowerCase();
  if (!WEBHOOK_FORMATS.includes(webhookFormat)) {
    throw new ConfigError(`AGENT_WEBHOOK_FORMAT must be one of: ${WEBHOOK_FORMATS.join(', ')}.`);
  }

  const webhookMaxRetries = resolveWebhookMaxRetries(env, fileContents);

  return {
    localHitl: effectiveLocalHitl,
    webhookUrl,
    webhookDisplay: webhookUrl ? redactUrl(webhookUrl) : '',
    webhookFormat,
    webhookTimeoutMs: 15_000,
    webhookMaxRetries,
  };
}

/**
 * Parse allowlists, group mention policy, reaction emojis, log level, and
 * default chat/target labels.
 *
 * @param {{ raw: (key: string) => string, getAny: (keys: string[]) => string }} params
 */
export function parseAccessAndReactionConfig({ raw, getAny }) {
  const allowedOpenIds = parseList(getAny(['ALLOWED_USER_IDS', 'ALLOWED_OPEN_IDS', 'FEISHU_ALLOWED_OPEN_IDS']));
  const allowedChatIds = parseList(getAny(['ALLOWED_CHAT_IDS']));
  const groupRequireMention = parseBoolean(
    getAny(['AGENT_GROUP_REQUIRE_MENTION', 'FEISHU_GROUP_REQUIRE_MENTION']),
    true,
  );
  const ackEmoji = resolveReactionEmoji(
    getAny(['FEISHU_ACK_EMOJI', 'AGENT_ACK_EMOJI']),
    DEFAULT_ACK_EMOJI,
    'FEISHU_ACK_EMOJI (or AGENT_ACK_EMOJI)',
  );
  const doneEmoji = resolveReactionEmoji(
    getAny(['FEISHU_DONE_EMOJI', 'AGENT_DONE_EMOJI']),
    DEFAULT_DONE_EMOJI,
    'FEISHU_DONE_EMOJI (or AGENT_DONE_EMOJI)',
  );
  const logLevel = parseLogLevel(raw('LOG_LEVEL'));
  // Lenient raw default chat id: format is validated only when consumers use
  // the fallback, so unrelated help/status/dry-run paths never fail.
  const defaultChatId = getAny(['FEISHU_CHAT_ID', 'LARK_CHAT_ID']).trim();
  const targetLabel = raw('AGENT_TARGET_LABEL').trim() || 'Agent';

  return {
    allowedOpenIds: Object.freeze(allowedOpenIds),
    // Card-action callbacks use the same operator allowlist.
    allowedSenderOpenIds: Object.freeze([...allowedOpenIds]),
    allowedChatIds: Object.freeze(allowedChatIds),
    groupRequireMention,
    ackEmoji,
    doneEmoji,
    logLevel,
    defaultChatId,
    targetLabel,
  };
}

/**
 * Parse HITL store, optional outbox, audit log, and feed-dedup persistence paths.
 *
 * @param {{ getAny: (keys: string[]) => string, packageRoot?: string, cwd?: string }} params
 */
export function parsePersistenceConfig({ getAny, packageRoot = PACKAGE_ROOT, cwd = process.cwd() }) {
  const hitlStorePath = selectHitlStorePath({
    explicitPath: getAny(['AGENT_HITL_STORE', 'FEISHU_HITL_STORE']).trim() || undefined,
    values: {},
    packageRoot,
    cwd,
  });

  // Optional outbox/audit/feed-dedup persistence: strictly opt-in.
  const outboxRaw = getAny(['AGENT_OUTBOX_PATH', 'FEISHU_OUTBOX_PATH']).trim();
  const outboxPath = outboxRaw ? path.resolve(outboxRaw) : null;
  const outboxDrainMs = parseNonNegativeInt(
    getAny(['AGENT_OUTBOX_DRAIN_MS', 'FEISHU_OUTBOX_DRAIN_MS']),
    DEFAULT_OUTBOX_DRAIN_MS,
    'AGENT_OUTBOX_DRAIN_MS (or FEISHU_OUTBOX_DRAIN_MS)',
  );
  const outboxCompactMs = parseNonNegativeInt(
    getAny(['AGENT_OUTBOX_COMPACT_MS', 'FEISHU_OUTBOX_COMPACT_MS']),
    DEFAULT_OUTBOX_COMPACT_MS,
    'AGENT_OUTBOX_COMPACT_MS (or FEISHU_OUTBOX_COMPACT_MS)',
  );
  const outboxConcurrency = parsePositiveInt(
    getAny(['AGENT_OUTBOX_CONCURRENCY', 'FEISHU_OUTBOX_CONCURRENCY']),
    DEFAULT_OUTBOX_CONCURRENCY,
    'AGENT_OUTBOX_CONCURRENCY (or FEISHU_OUTBOX_CONCURRENCY)',
  );

  const auditRaw = getAny(['AGENT_LARK_AUDIT_PATH', 'FEISHU_AUDIT_PATH']).trim();
  const auditPath = auditRaw ? path.resolve(auditRaw) : null;

  const feedRaw = getAny(['AGENT_LARK_FEED_DEDUP_PATH', 'FEISHU_FEED_DEDUP_PATH']).trim();
  const feedDedupPath = feedRaw ? path.resolve(feedRaw) : null;

  return {
    hitlStorePath,
    outboxPath,
    outboxDrainMs,
    outboxCompactMs,
    outboxConcurrency,
    auditPath,
    feedDedupPath,
  };
}

/**
 * Parse bidirectional image/media channel settings.
 *
 * @param {{ getAny: (keys: string[]) => string, packageRoot?: string }} params
 */
export function parseMediaConfig({ getAny, packageRoot = PACKAGE_ROOT }) {
  const mediaEnabled = parseBoolean(getAny(['AGENT_MEDIA_ENABLED', 'MEDIA_ENABLED']), true);
  const mediaDirRaw = getAny(['AGENT_MEDIA_DIR', 'MEDIA_DIR']).trim();
  const mediaDir = path.resolve(mediaDirRaw || path.join(packageRoot, '.runtime', 'media'));
  const mediaMaxBytes = parsePositiveInt(
    getAny(['AGENT_MEDIA_MAX_BYTES', 'MEDIA_MAX_BYTES']),
    10 * 1024 * 1024,
    'AGENT_MEDIA_MAX_BYTES (or MEDIA_MAX_BYTES)',
  );
  const mediaUploadMaxBytes = parsePositiveInt(
    getAny(['AGENT_MEDIA_UPLOAD_MAX_BYTES', 'MEDIA_UPLOAD_MAX_BYTES']),
    10 * 1024 * 1024,
    'AGENT_MEDIA_UPLOAD_MAX_BYTES (or MEDIA_UPLOAD_MAX_BYTES)',
  );
  const mediaTtlMs = parsePositiveInt(
    getAny(['AGENT_MEDIA_TTL_MS', 'MEDIA_TTL_MS']),
    24 * 60 * 60 * 1000,
    'AGENT_MEDIA_TTL_MS (or MEDIA_TTL_MS)',
  );
  const mediaMaxFiles = parsePositiveInt(
    getAny(['AGENT_MEDIA_MAX_FILES', 'MEDIA_MAX_FILES']),
    200,
    'AGENT_MEDIA_MAX_FILES (or MEDIA_MAX_FILES)',
  );
  const mediaStreamTimeoutMs = parsePositiveInt(
    getAny(['AGENT_MEDIA_STREAM_TIMEOUT_MS', 'MEDIA_STREAM_TIMEOUT_MS']),
    DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
    'AGENT_MEDIA_STREAM_TIMEOUT_MS (or MEDIA_STREAM_TIMEOUT_MS)',
  );
  return {
    mediaEnabled,
    mediaDir,
    mediaMaxBytes,
    mediaUploadMaxBytes,
    mediaTtlMs,
    mediaMaxFiles,
    mediaStreamTimeoutMs,
  };
}

/**
 * Parse merge_forward auto-expansion bounds.
 *
 * @param {{ getAny: (keys: string[]) => string }} params
 */
export function parseMergeForwardConfig({ getAny }) {
  const mergeForwardMaxDepth = parsePositiveInt(
    getAny(['AGENT_MERGE_FORWARD_MAX_DEPTH']),
    3,
    'AGENT_MERGE_FORWARD_MAX_DEPTH',
  );
  const mergeForwardMaxMessages = parsePositiveInt(
    getAny(['AGENT_MERGE_FORWARD_MAX_MESSAGES']),
    50,
    'AGENT_MERGE_FORWARD_MAX_MESSAGES',
  );
  const mergeForwardMaxItemChars = parsePositiveInt(
    getAny(['AGENT_MERGE_FORWARD_MAX_ITEM_CHARS']),
    2000,
    'AGENT_MERGE_FORWARD_MAX_ITEM_CHARS',
  );
  const mergeForwardMaxTotalChars = parsePositiveInt(
    getAny(['AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS']),
    12_000,
    'AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS',
  );
  const mergeForwardTimeoutMs = parsePositiveInt(
    getAny(['AGENT_MERGE_FORWARD_TIMEOUT_MS']),
    10_000,
    'AGENT_MERGE_FORWARD_TIMEOUT_MS',
  );
  return {
    mergeForwardMaxDepth,
    mergeForwardMaxMessages,
    mergeForwardMaxItemChars,
    mergeForwardMaxTotalChars,
    mergeForwardTimeoutMs,
  };
}

/**
 * Parse opt-in inbound inbox configuration (v0.9.1+).
 *
 * @param {{ raw: (key: string) => string }} params
 */
export function parseInboundInboxConfig({ raw }) {
  const inboundInboxRaw = raw('AGENT_LARK_INBOUND_INBOX_DIR').trim();
  const inboundEnabled = inboundInboxRaw !== '';
  const inboundInboxDir = inboundEnabled ? path.resolve(inboundInboxRaw) : null;
  const inboundCoalesceMs = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_COALESCE_MS'), 1_500, 'AGENT_LARK_INBOUND_COALESCE_MS')
    : null;
  const inboundAckTimeoutMs = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_ACK_TIMEOUT_MS'), 60_000, 'AGENT_LARK_INBOUND_ACK_TIMEOUT_MS')
    : null;
  const inboundMaxRetries = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_MAX_RETRIES'), 5, 'AGENT_LARK_INBOUND_MAX_RETRIES')
    : null;
  const inboundSweepMs = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_SWEEP_MS'), 60_000, 'AGENT_LARK_INBOUND_SWEEP_MS')
    : null;
  const inboundRetentionMs = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_RETENTION_MS'), 86_400_000, 'AGENT_LARK_INBOUND_RETENTION_MS')
    : null;
  const inboundGcMs = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_GC_MS'), DEFAULT_INBOUND_GC_MS, 'AGENT_LARK_INBOUND_GC_MS')
    : null;
  const inboundSweepBootstrapMs = inboundEnabled
    ? parseNonNegativeInt(
        raw('AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS'),
        86_400_000,
        'AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS',
      )
    : null;
  const inboundSweepMaxPages = inboundEnabled
    ? parseNonNegativeInt(raw('AGENT_LARK_INBOUND_SWEEP_MAX_PAGES'), 20, 'AGENT_LARK_INBOUND_SWEEP_MAX_PAGES')
    : null;
  const inboundSweepConcurrency = inboundEnabled
    ? parsePositiveInt(
        raw('AGENT_LARK_INBOUND_SWEEP_CONCURRENCY'),
        DEFAULT_INBOUND_SWEEP_CONCURRENCY,
        'AGENT_LARK_INBOUND_SWEEP_CONCURRENCY',
      )
    : null;
  const inboundBatchByRoot = inboundEnabled ? parseBoolean(raw('AGENT_LARK_INBOUND_BATCH_BY_ROOT'), false) : false;
  const inboundEarlyFlush = inboundEnabled ? parseBoolean(raw('AGENT_LARK_INBOUND_EARLY_FLUSH'), true) : false;
  const inboundAppendMerge = inboundEnabled ? parseBoolean(raw('AGENT_LARK_INBOUND_APPEND_MERGE'), true) : false;

  return {
    inboundInboxDir,
    inboundCoalesceMs,
    inboundAckTimeoutMs,
    inboundMaxRetries,
    inboundSweepMs,
    inboundRetentionMs,
    inboundGcMs,
    inboundSweepBootstrapMs,
    inboundSweepMaxPages,
    inboundSweepConcurrency,
    inboundBatchByRoot,
    inboundEarlyFlush,
    inboundAppendMerge,
  };
}

/**
 * Load and validate configuration.
 *
 * Process environment values win over values from the env file, matching
 * common dotenv behavior. Empty process-environment values are ignored so an
 * empty exported variable cannot mask the file value.
 *
 * @param {object} [options]
 * @param {Record<string, string|undefined>} [options.env]
 * @param {string} [options.envFile] explicit env file path
 * @param {string} [options.packageRoot]
 * @param {string} [options.cwd] working directory for `<cwd>/.env` discovery
 * @param {boolean} [options.requireWebhook] false for the outbound CLI tools
 * @param {boolean} [options.localHitl] true enables local-only card-callback mode
 * @param {boolean} [options.requireCredentials] require LARK_APP_ID/LARK_APP_SECRET (default true)
 * @param {typeof fs.existsSync} [options.existsSync]
 * @param {Function} [options.readFileSync]
 * @returns {any}
 */
export function loadConfig({
  env = process.env,
  envFile = undefined,
  packageRoot = PACKAGE_ROOT,
  cwd = process.cwd(),
  requireWebhook = true,
  localHitl = false,
  requireCredentials = true,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const resolvedEnvFile = resolveEnvFilePath({
    explicitPath: envFile,
    env,
    packageRoot,
    cwd,
    existsSync,
  });

  const fileContents = resolvedEnvFile ? readFileSync(resolvedEnvFile, 'utf8') : '';
  const fileVars = fileContents ? parseEnvFile(fileContents) : {};
  const { raw, getAny } = createConfigLookup(env, fileVars);

  const credentials = parseCredentialsConfig({ getAny, requireCredentials });
  const webhook = parseWebhookConfig({ raw, getAny, env, fileContents, requireWebhook, localHitl });
  const access = parseAccessAndReactionConfig({ raw, getAny });
  const persistence = parsePersistenceConfig({ getAny, packageRoot, cwd });
  const media = parseMediaConfig({ getAny, packageRoot });
  const mergeForward = parseMergeForwardConfig({ getAny });
  const inbound = parseInboundInboxConfig({ raw });

  return Object.freeze({
    ...credentials,
    ...webhook,
    ...access,
    envFile: resolvedEnvFile,
    ...persistence,
    ...media,
    ...mergeForward,
    ...inbound,
  });
}

/**
 * Safe startup summary. Never includes secrets or the full webhook URL.
 */
export function describeConfig(config) {
  return {
    app_id: config.appId,
    feishu_domain: config.feishuDomain ?? 'feishu',
    feishu_api_timeout_ms: config.feishuApiTimeoutMs ?? null,
    local_hitl: config.localHitl === true,
    env_file: config.envFile ?? '(none)',
    webhook: config.webhookDisplay || '(not configured)',
    webhook_format: config.webhookFormat ?? 'generic',
    webhook_max_retries: config.webhookMaxRetries ?? DEFAULT_WEBHOOK_MAX_RETRIES,
    allowed_open_ids: config.allowedOpenIds.length,
    allowed_chat_ids: config.allowedChatIds?.length ?? 0,
    group_require_mention: config.groupRequireMention,
    ack_emoji: config.ackEmoji || '(disabled)',
    done_emoji: config.doneEmoji || '(disabled)',
    log_level: config.logLevel,
    target_label: config.targetLabel ?? 'Agent',
    hitl_store: config.hitlStorePath ?? '(in-memory)',
    default_chat_id: config.defaultChatId ? '(configured)' : '(none)',
    media_enabled: config.mediaEnabled !== false,
    media_dir: config.mediaDir ?? '(none)',
    media_max_bytes: config.mediaMaxBytes ?? null,
    media_ttl_ms: config.mediaTtlMs ?? null,
    media_max_files: config.mediaMaxFiles ?? null,
    media_stream_timeout_ms: config.mediaStreamTimeoutMs ?? null,
    outbox_store: config.outboxPath ?? '(disabled)',
    outbox_drain_ms: config.outboxDrainMs ?? null,
    outbox_compact_ms: config.outboxCompactMs ?? null,
    outbox_concurrency: config.outboxConcurrency ?? null,
    audit_log: config.auditPath ?? '(disabled)',
    feed_dedup: config.feedDedupPath ?? '(disabled)',
    merge_forward_depth: config.mergeForwardMaxDepth ?? null,
    merge_forward_max_messages: config.mergeForwardMaxMessages ?? null,
    merge_forward_max_item_chars: config.mergeForwardMaxItemChars ?? null,
    merge_forward_max_total_chars: config.mergeForwardMaxTotalChars ?? null,
    merge_forward_timeout_ms: config.mergeForwardTimeoutMs ?? null,
    inbound_inbox_dir: config.inboundInboxDir ?? null,
    inbound_coalesce_ms: config.inboundCoalesceMs ?? null,
    inbound_ack_timeout_ms: config.inboundAckTimeoutMs ?? null,
    inbound_max_retries: config.inboundMaxRetries ?? null,
    inbound_sweep_ms: config.inboundSweepMs ?? null,
    inbound_retention_ms: config.inboundRetentionMs ?? null,
    inbound_gc_ms: config.inboundGcMs ?? null,
    inbound_sweep_bootstrap_ms: config.inboundSweepBootstrapMs ?? null,
    inbound_sweep_max_pages: config.inboundSweepMaxPages ?? null,
    inbound_sweep_concurrency: config.inboundSweepConcurrency ?? null,
    inbound_batch_by_root: config.inboundBatchByRoot === true,
    inbound_early_flush: config.inboundEarlyFlush === true,
    inbound_append_merge: config.inboundAppendMerge === true,
  };
}
