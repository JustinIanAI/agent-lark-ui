/**
 * Stateless secret/token/URL redaction helpers.
 *
 * Extracted from `src/hitl-store.mjs` so templates, CLIs, MCP handlers, and
 * adapters do not depend on the persistence layer for sanitization.
 */

import {
  REDACTED,
  compileSecretScrubber,
  defaultScrubber,
  normalizeSecrets,
  replaceConfiguredSecrets,
  scrubConfiguredSecrets,
} from '../secret-scrub.mjs';

const BUILTIN_BEARER_RE = /\bBearer\s+\S+/gi;
const BUILTIN_ASSIGNMENT_RE =
  /(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi;
const BUILTIN_URL_RE = /https?:\/\/[^\s]+/gi;

export {
  REDACTED,
  compileSecretScrubber,
  defaultScrubber,
  normalizeSecrets,
  replaceConfiguredSecrets,
  scrubConfiguredSecrets,
};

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
