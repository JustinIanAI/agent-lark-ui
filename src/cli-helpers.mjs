/**
 * Shared CLI argument parsing, target validation, and secret scrubbing helpers
 * used across the outbound CLI entrypoints (`table-send-cli.mjs`,
 * `image-send-cli.mjs`, `reply-cli.mjs`, `decision-send-cli.mjs`).
 */

import { scrubConfiguredSecrets } from './security/redact.mjs';

const DEFAULT_SKIP_FLAGS = new Set(['--help', '-h', '--dry-run']);
const DEFAULT_TARGET_FLAGS = new Set(['--message-id', '--chat-id']);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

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
  {
    skipFlags = DEFAULT_SKIP_FLAGS,
    requiredFlags = null,
    targetFlags = DEFAULT_TARGET_FLAGS,
  } = {},
) {
  const skipSet = skipFlags instanceof Set ? skipFlags : new Set(skipFlags);
  const targetSet =
    targetFlags instanceof Set ? targetFlags : new Set(targetFlags);
  const reqSet =
    requiredFlags == null
      ? null
      : requiredFlags instanceof Set
        ? requiredFlags
        : new Set(requiredFlags);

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
