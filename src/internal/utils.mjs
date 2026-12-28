/**
 * Package-internal shared utility helpers.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). Stateless leaf module with zero relative imports.
 */

import { createHash } from 'node:crypto';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE_GLOBAL = /[\u0000-\u001f\u007f-\u009f]+/g;
const UNSAFE_URL_RE = /[\s()[\]<>`\\]/;
const DEFAULT_MAX_URL = 2000;
const IMAGE_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;

/**
 * Returns true if `value` is a plain object.
 *
 * Pass `{ allowNullPrototype: false }` for strict validators that must reject
 * `Object.create(null)`, or `{ allowNullPrototype: true }` (default) for
 * callers that accept null-prototype dictionaries.
 *
 * @param {unknown} value
 * @param {{ allowNullPrototype?: boolean }} [options]
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value, { allowNullPrototype = true } = {}) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || (allowNullPrototype && prototype === null);
}

function deepFreezeInner(value, seen, ownDataOnly) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (ownDataOnly) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && Object.hasOwn(desc, 'value')) {
        deepFreezeInner(desc.value, seen, ownDataOnly);
      }
    } else {
      deepFreezeInner(value[key], seen, ownDataOnly);
    }
  }
  return Object.freeze(value);
}

/**
 * Recursively freezes `value` and its own properties, handling cycles safely.
 *
 * Pass `{ ownDataOnly: true }` (default) to inspect own property descriptors
 * and skip getters without invoking them, or `{ ownDataOnly: false }` for
 * direct property traversal (`value[key]`).
 */
export function deepFreeze(value, { ownDataOnly = true } = {}) {
  return deepFreezeInner(value, new WeakSet(), ownDataOnly);
}

/**
 * Returns true if `value` is a trimmed, safe `http:` or `https:` URL within
 * `max` characters, without markdown-unsafe or control characters.
 */
export function isHttpUrl(value, { max = DEFAULT_MAX_URL } = {}) {
  if (typeof value !== 'string') return false;
  if (
    value.trim() === '' ||
    value.trim() !== value ||
    value.length > max ||
    SINGLE_LINE_CONTROL_RE.test(value) ||
    UNSAFE_URL_RE.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Returns true if `value` is a valid Feishu image key (`img_` prefix,
 * `[A-Za-z0-9._-]`, max 256 characters total, no `..`).
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidImageKey(value) {
  return typeof value === 'string' && IMAGE_KEY_RE.test(value) && !value.includes('..');
}

/**
 * Creates a structured 3-field validation issue object.
 */
export function issue(code, path, message) {
  return { code, path, message };
}

/**
 * Validates that `value` is a string satisfying blankness, max length, and
 * control-character constraints, pushing structured issues onto `errors`.
 */
export function checkString(errors, value, path, { max = undefined, allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    errors.push(issue('INVALID_TYPE', path, 'must be a string'));
    return false;
  }
  if (!allowEmpty && value.trim() === '') {
    errors.push(issue('INVALID_CONTENT', path, 'must not be blank'));
    return false;
  }
  if (max && value.length > max) {
    errors.push(issue('INVALID_LENGTH', path, `must be at most ${max} characters`));
    return false;
  }
  if (CONTROL_CHAR_RE.test(value)) {
    errors.push(issue('INVALID_CONTENT', path, 'must not contain control characters'));
    return false;
  }
  return true;
}

/**
 * Computes the lowercase hex SHA-256 digest of `String(value)` encoded as UTF-8.
 */
export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * Sanitize text onto a single bounded line by replacing C0/C1 control
 * characters with spaces (optionally collapsing whitespace runs).
 *
 * @param {unknown} text
 * @param {number} [limit]
 * @param {{ collapseWhitespace?: boolean }} [options]
 * @returns {string}
 */
export function oneLine(text, limit = 300, { collapseWhitespace = false } = {}) {
  let value = String(text ?? '').replace(CONTROL_CHAR_RE_GLOBAL, ' ');
  if (collapseWhitespace) value = value.replace(/\s+/g, ' ');
  return value.trim().slice(0, limit);
}

/**
 * Resolves after `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Escapes RegExp metacharacters in `String(value)` for literal matching.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Escapes markdown/HTML special characters in a rejected link label so Feishu
 * renders it as plain text rather than raw markdown or HTML. Strips bold,
 * single-character `*`/`_` emphasis, strikethrough, and backticks, and escapes
 * HTML angle brackets.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function escapeRejectedLabel(text) {
  return String(text ?? '')
    .replace(/\*\*/g, '')
    .replace(/(?<!\*)\*(?!\*)/g, '')
    .replace(/(?<!_)_(?!_)/g, '')
    .replace(/~~/g, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '');
}

/**
 * Truncates `value` to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (backing off past any trailing high surrogate).
 *
 * @param {string} value
 * @param {number} maxChars
 * @returns {string}
 */
export function safeSlice(value, maxChars) {
  if (typeof value !== 'string' || value.length <= maxChars) return value;
  let end = maxChars;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    } else {
      break;
    }
  }
  return end <= 0 ? '' : value.slice(0, end);
}
