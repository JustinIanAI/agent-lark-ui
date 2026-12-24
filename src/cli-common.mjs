/**
 * Shared internal CLI helpers for flag/value parsing, `--env-file` handling,
 * `--done-emoji` validation, wrapper meta flags, single-line sanitization,
 * and config/secret loading.
 * Internal module only (not exported via `package.json`).
 */

import { UsageError } from './cli-helpers.mjs';
import { loadConfig, resolveReactionEmoji } from './config.mjs';
import { isSoleVersionFlag, readPackageVersion, writeVersion } from './cli-meta.mjs';

const CONTROL_CHAR_RE_GLOBAL = /[\u0000-\u001f\u007f-\u009f]+/g;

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
