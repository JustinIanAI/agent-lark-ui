/**
 * Stateless secret/token/URL redaction helpers.
 *
 * Extracted from `src/hitl-store.mjs` so templates, CLIs, MCP handlers, and
 * adapters do not depend on the persistence layer for sanitization.
 */

const BUILTIN_BEARER_RE = /\bBearer\s+\S+/gi;
const BUILTIN_ASSIGNMENT_RE =
  /(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi;
const BUILTIN_URL_RE = /https?:\/\/[^\s]+/gi;
export const REDACTED = '[REDACTED]';

/**
 * Built-in token/URL redaction. Service layers may run their own
 * configured-secret scrubber before calling the store; the store always
 * applies this built-in redaction before length/control validation and writes.
 */
export function redactSensitiveText(value, marker = REDACTED) {
  const replacement = () => String(marker);
  let text = String(value);
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text
      .replace(BUILTIN_BEARER_RE, replacement)
      .replace(BUILTIN_ASSIGNMENT_RE, replacement)
      .replace(BUILTIN_URL_RE, replacement);
    if (next === text) break;
    text = next;
  }
  return text;
}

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
 * Redact configured service secrets and all linear percent-encoded variants
 * (mixed-case hex, unreserved percent escapes, and query-form `+` spaces)
 * before any length/control validation or persistence.
 */
export function replaceConfiguredSecrets(value, secrets, marker = REDACTED) {
  let text = String(value);
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(
    (secret) => typeof secret === 'string' && secret.length > 0,
  );
  const ordered = [...new Set(list)].sort(
    (left, right) => right.length - left.length,
  );
  const replacement = () => String(marker);
  for (const secret of ordered) {
    text = text.replace(configuredSecretMatcher(secret), replacement);
  }
  return text;
}

export function scrubConfiguredSecrets(value, secrets) {
  return replaceConfiguredSecrets(value, secrets, REDACTED);
}
