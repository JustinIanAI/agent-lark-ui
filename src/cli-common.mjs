/**
 * Shared internal CLI helpers for flag parsing, `--env-file` resolution,
 * target validation, secret scrubbing, and config loading.
 * Internal module only (not exported via `package.json`).
 */

import { loadConfig, resolveReactionEmoji } from './config.mjs';
import { isSoleVersionFlag, readPackageVersion, writeVersion } from './cli-meta.mjs';

const CONTROL_CHAR_RE_GLOBAL = /[\u0000-\u001f\u007f-\u009f]+/g;
const DEFAULT_SKIP_FLAGS = new Set(['--help', '-h', '--dry-run']);
const DEFAULT_TARGET_FLAGS = new Set(['--message-id', '--chat-id']);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export function argFlagName(token) {
  if (typeof token !== 'string') return '';
  if (token.startsWith('--') && token.includes('=')) {
    return token.slice(0, token.indexOf('='));
  }
  return token;
}

export function splitFlag(arg) {
  if (typeof arg !== 'string' || !arg.startsWith('--')) {
    return { flag: arg, inlineValue: undefined, hasInline: false };
  }
  const eq = arg.indexOf('=');
  if (eq === -1) return { flag: arg, inlineValue: undefined, hasInline: false };
  return { flag: arg.slice(0, eq), inlineValue: arg.slice(eq + 1), hasInline: true };
}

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

export function shouldResolveDefaultChatId(
  argv = [],
  { skipFlags = DEFAULT_SKIP_FLAGS, requiredFlags = null, targetFlags = DEFAULT_TARGET_FLAGS } = {},
) {
  const skip = skipFlags instanceof Set ? skipFlags : new Set(skipFlags);
  const target = targetFlags instanceof Set ? targetFlags : new Set(targetFlags);
  const required =
    requiredFlags === null || requiredFlags === undefined
      ? null
      : requiredFlags instanceof Set
        ? requiredFlags
        : new Set(requiredFlags);

  let hasRequired = required === null || required.size === 0;
  let hasTarget = false;
  for (const token of argv) {
    const name = argFlagName(token);
    if (skip.has(name)) return false;
    if (required && required.has(name)) hasRequired = true;
    if (target.has(name)) hasTarget = true;
  }
  return hasRequired && !hasTarget;
}

export function assertTargetShape(type, id) {
  const prefix = type === 'message' ? 'om_' : 'oc_';
  const label = type === 'message' ? '--message-id' : '--chat-id';
  if (!id.startsWith(prefix)) {
    throw new UsageError(`${label} must start with "${prefix}" (got "${id}").`);
  }
}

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

export function scrubSecrets(message, secrets = []) {
  let value = String(message);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[redacted]');
    }
  }
  return value;
}

export function writeUsageError(stderr, programName, message) {
  stderr.write(`${programName}: ${message}\nRun with --help for usage.\n`);
  return 2;
}

export function parseWrapperMetaFlags(argv, { stdout, usageText } = {}) {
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

export function oneLine(text, limit = 300, { collapseWhitespace = false } = {}) {
  let value = String(text ?? '').replace(CONTROL_CHAR_RE_GLOBAL, ' ');
  if (collapseWhitespace) value = value.replace(/\s+/g, ' ');
  return value.trim().slice(0, limit);
}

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

export function collectConfigSecrets(config) {
  if (!config || typeof config !== 'object') return [];
  return [config.appSecret, config.webhookUrl, config.appId].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
}
