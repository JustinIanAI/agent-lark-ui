/**
 * Zero-dependency leaf module for configured-secret normalization and scrubbing.
 *
 * Intentionally has zero internal or Node built-in module imports so every
 * runtime layer (error redaction, logging, channel adapters, MCP server,
 * stores, audit metrics) can share one canonical secret scrubber without
 * introducing coupling or circular dependencies.
 */

export const REDACTED = '[REDACTED]';

const SECRET_MATCHER_CACHE = new Map();

function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function percentBytePattern(byte) {
  const hex = byte.toString(16).padStart(2, '0');
  return `%${[...hex]
    .map((ch) =>
      /[a-f]/.test(ch) ? `[${ch}${ch.toUpperCase()}]` : ch,
    )
    .join('')}`;
}

function configuredSecretMatcher(secret) {
  const cached = SECRET_MATCHER_CACHE.get(secret);
  if (cached) return cached;
  let pattern = '';
  for (const char of secret) {
    const alternatives = [];
    const bytes = Buffer.from(char, 'utf8');
    if (bytes.length > 0) {
      alternatives.push([...bytes].map(percentBytePattern).join(''));
    }
    if (char === ' ') alternatives.push('\\+');
    alternatives.push(escapeRegExpLiteral(char));
    pattern += `(?:${alternatives.join('|')})`;
  }
  const matcher = new RegExp(pattern, 'g');
  if (SECRET_MATCHER_CACHE.size > 256) SECRET_MATCHER_CACHE.clear();
  SECRET_MATCHER_CACHE.set(secret, matcher);
  return matcher;
}

/**
 * Deduplicate non-empty string secrets and sort longest-first so full secrets
 * are always matched before any shorter prefix or substring.
 *
 * @param {unknown} values
 * @returns {string[]}
 */
export function normalizeSecrets(values) {
  const list = Array.isArray(values) ? values : [values];
  return [
    ...new Set(
      list.filter((value) => typeof value === 'string' && value.length > 0),
    ),
  ].sort((left, right) => right.length - left.length);
}

const EMPTY_SECRETS = Object.freeze([]);
const EMPTY_MATCHERS = Object.freeze([]);
const EMPTY_SECRET_SCRUBBER = Object.freeze({
  secrets: EMPTY_SECRETS,
  matchers: EMPTY_MATCHERS,
  replace(value) {
    return String(value);
  },
  scrub(value) {
    return String(value);
  },
  isSecretFree(text) {
    return typeof text === 'string';
  },
});

/**
 * Precompile normalized secrets and cached regex matchers once so callers
 * traversing large payloads avoid re-normalizing and re-fetching matchers on
 * every leaf string.
 *
 * @param {unknown} secrets
 * @returns {{
 *   secrets: readonly string[],
 *   matchers: readonly RegExp[],
 *   replace: (value: unknown, marker?: string) => string,
 *   scrub: (value: unknown) => string,
 *   isSecretFree: (text: unknown) => boolean,
 * }}
 */
export function compileSecretScrubber(secrets) {
  const ordered = normalizeSecrets(secrets);
  if (ordered.length === 0) return EMPTY_SECRET_SCRUBBER;
  const frozenSecrets = Object.freeze(ordered);
  const matchers = Object.freeze(
    ordered.map((secret) => configuredSecretMatcher(secret)),
  );
  return Object.freeze({
    secrets: frozenSecrets,
    matchers,
    replace(value, marker = REDACTED) {
      let text = String(value);
      const replacement = () => String(marker);
      for (let index = 0; index < matchers.length; index += 1) {
        text = text.replace(matchers[index], replacement);
      }
      return text;
    },
    scrub(value) {
      return this.replace(value, REDACTED);
    },
    isSecretFree(text) {
      if (typeof text !== 'string') return false;
      for (let index = 0; index < frozenSecrets.length; index += 1) {
        if (text.includes(frozenSecrets[index])) return false;
      }
      for (let index = 0; index < matchers.length; index += 1) {
        const matcher = matchers[index];
        matcher.lastIndex = 0;
        const matched = matcher.test(text);
        matcher.lastIndex = 0;
        if (matched) return false;
      }
      return true;
    },
  });
}

/**
 * Redact configured service secrets and all linear percent-encoded variants
 * (mixed-case hex, unreserved percent escapes, and query-form `+` spaces)
 * with a custom replacement marker.
 *
 * @param {unknown} value
 * @param {unknown} secrets
 * @param {string} [marker]
 * @returns {string}
 */
export function replaceConfiguredSecrets(value, secrets, marker = REDACTED) {
  let text = String(value);
  const ordered = normalizeSecrets(secrets);
  const replacement = () => String(marker);
  for (const secret of ordered) {
    text = text.replace(configuredSecretMatcher(secret), replacement);
  }
  return text;
}

/**
 * Redact configured service secrets and all linear percent-encoded variants
 * with `[REDACTED]`.
 *
 * @param {unknown} value
 * @param {unknown} secrets
 * @returns {string}
 */
export function scrubConfiguredSecrets(value, secrets) {
  return replaceConfiguredSecrets(value, secrets, REDACTED);
}

/**
 * Default pass-through scrubber used when callers omit a scrubber function.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function defaultScrubber(text) {
  return String(text);
}
