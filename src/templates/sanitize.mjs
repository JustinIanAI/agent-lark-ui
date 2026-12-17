/**
 * Shared, domain-separated template sanitization.
 *
 * Four domains are kept deliberately separate:
 *   - free text (narrative, titles, labels, hints, generic payload strings)
 *   - structured URLs (schema-confirmed URL fields and valid http(s) values)
 *   - structural schema literals (`$schema` / `$id`)
 *   - single-line diagnostics (never carry legitimate URLs)
 *
 * Configured secrets are always scrubbed before built-in generic patterns so
 * a configured secret containing spaces/encoded bytes cannot be fragmented by
 * later redaction. Clean URLs and schema literals are preserved byte-identical.
 */

import { redactSensitiveText, scrubConfiguredSecrets } from '../hitl-store.mjs';

export const MAX_DIAGNOSTIC_CHARS = 300;
export const MAX_TEMPLATE_PAYLOAD_DEPTH = 16;

const REDACTED = '[REDACTED]';
const URL_SAFE_REDACTED = 'REDACTED';

const BUILTIN_BEARER_RE = /\bBearer\s+\S+/gi;
const BUILTIN_ASSIGNMENT_RE =
  /(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi;
const EMBEDDED_URL_RE = /https?:\/\/\S+/gi;
const SENSITIVE_PARAM_RE =
  /(?:token|secret|password|passwd|authorization|api[_-]?key|signature)/i;
const ALL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MULTILINE_DISALLOWED_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const MULTILINE_DISALLOWED_GLOBAL_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const MAX_NESTED_URL_DEPTH = 3;

/**
 * Normalize a context secret value to an immutable unique list of non-empty
 * strings. Missing/invalid contexts deterministically become [].
 */
export function normalizeTemplateSecrets(secrets) {
  const source = Array.isArray(secrets) ? secrets : [];
  const seen = new Set();
  const normalized = [];
  for (const secret of source) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    if (seen.has(secret)) continue;
    seen.add(secret);
    normalized.push(secret);
  }
  return normalized;
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

function safeDecode(raw) {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function isSensitiveName(name) {
  return SENSITIVE_PARAM_RE.test(name);
}

function splitPair(pair) {
  const index = pair.indexOf('=');
  if (index === -1) return { rawName: pair, rawValue: null };
  return {
    rawName: pair.slice(0, index),
    rawValue: pair.slice(index + 1),
  };
}

function parseHttpUrlStrict(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.trim() !== value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch {
    return null;
  }
}

function parseNestedHttpValue(rawValue) {
  if (rawValue === null || rawValue === '') return null;
  const direct = parseHttpUrlStrict(rawValue);
  if (direct) return { url: rawValue, parsed: direct };
  const decoded = safeDecode(rawValue);
  if (decoded === rawValue) return null;
  const parsed = parseHttpUrlStrict(decoded);
  if (parsed) return { url: decoded, parsed };
  return null;
}

function urlContainsUnsafe(raw, depth) {
  if (depth > MAX_NESTED_URL_DEPTH) return true;
  const parsed = parseHttpUrlStrict(raw);
  if (!parsed) return true;
  if (parsed.username !== '' || parsed.password !== '') return true;

  const rawQuery = parsed.search.startsWith('?')
    ? parsed.search.slice(1)
    : '';
  if (rawQuery !== '') {
    for (const pair of rawQuery.split('&')) {
      if (pair === '') continue;
      const { rawName, rawValue } = splitPair(pair);
      if (isSensitiveName(safeDecode(rawName))) return true;
      if (rawValue !== null) {
        const nested = parseNestedHttpValue(rawValue);
        if (nested && urlContainsUnsafe(nested.url, depth + 1)) return true;
      }
    }
  }

  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  if (rawHash !== '') {
    for (const pair of rawHash.split('&')) {
      if (pair === '') continue;
      const { rawName, rawValue } = splitPair(pair);
      if (isSensitiveName(safeDecode(rawName))) return true;
      if (rawValue !== null) {
        const nested = parseNestedHttpValue(rawValue);
        if (nested && urlContainsUnsafe(nested.url, depth + 1)) return true;
      }
    }
  }
  return false;
}

function sanitizeHttpUrl(raw, depth) {
  const parsed = new URL(raw);
  let changed = false;

  if (parsed.username !== '' || parsed.password !== '') {
    parsed.username = '';
    parsed.password = '';
    changed = true;
  }

  const rawQuery = parsed.search.startsWith('?')
    ? parsed.search.slice(1)
    : '';
  if (rawQuery !== '') {
    let queryChanged = false;
    const pairs = [];
    for (const pair of rawQuery.split('&')) {
      if (pair === '') {
        pairs.push(pair);
        continue;
      }
      const { rawName, rawValue } = splitPair(pair);
      if (isSensitiveName(safeDecode(rawName))) {
        changed = true;
        queryChanged = true;
        continue;
      }
      let outPair = pair;
      if (rawValue !== null) {
        const nested = parseNestedHttpValue(rawValue);
        if (nested) {
          let safeNested;
          if (depth >= MAX_NESTED_URL_DEPTH) {
            safeNested = URL_SAFE_REDACTED;
          } else {
            safeNested = sanitizeHttpUrl(nested.url, depth + 1);
          }
          if (safeNested !== nested.url) {
            outPair = `${rawName}=${encodeURIComponent(safeNested)}`;
            changed = true;
            queryChanged = true;
          }
        }
      }
      pairs.push(outPair);
    }
    if (queryChanged) {
      const joined = pairs.join('&');
      parsed.search = joined === '' ? '' : `?${joined}`;
    }
  }

  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  if (rawHash !== '') {
    let hashChanged = false;
    const hashPairs = [];
    for (const pair of rawHash.split('&')) {
      if (pair === '') continue;
      const { rawName, rawValue } = splitPair(pair);
      if (isSensitiveName(safeDecode(rawName))) {
        changed = true;
        hashChanged = true;
        continue;
      }
      let outPair = pair;
      if (rawValue !== null) {
        const nested = parseNestedHttpValue(rawValue);
        if (nested) {
          let safeNested;
          if (depth >= MAX_NESTED_URL_DEPTH) {
            safeNested = URL_SAFE_REDACTED;
          } else {
            safeNested = sanitizeHttpUrl(nested.url, depth + 1);
          }
          if (safeNested !== nested.url) {
            outPair = `${rawName}=${encodeURIComponent(safeNested)}`;
            changed = true;
            hashChanged = true;
          }
        }
      }
      hashPairs.push(outPair);
    }
    if (hashChanged) {
      parsed.hash = hashPairs.length > 0 ? `#${hashPairs.join('&')}` : '';
    }
  }

  return changed ? parsed.toString() : raw;
}

function applyBuiltInFreeText(text) {
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current
      .replace(BUILTIN_BEARER_RE, REDACTED)
      .replace(BUILTIN_ASSIGNMENT_RE, REDACTED);
    if (next === current) break;
    current = next;
  }
  return current;
}

function sanitizeEmbeddedUrlTokens(text) {
  const withSafeUrls = text.replace(EMBEDDED_URL_RE, (token) => {
    // Unsafe/unparseable URL tokens fail closed before built-in patterns can
    // split them. Safe URLs remain in place so Bearer/assignment redaction
    // still applies to their contents, then the URL scan validates the result.
    const parsed = parseHttpUrlStrict(token);
    if (parsed && !urlContainsUnsafe(token, 1)) return token;
    return REDACTED;
  });
  const result = applyBuiltInFreeText(withSafeUrls);
  return result.replace(EMBEDDED_URL_RE, (token) => {
    const parsed = parseHttpUrlStrict(token);
    if (!parsed || urlContainsUnsafe(token, 1)) return REDACTED;
    return token;
  });
}

/**
 * Free-text domain sanitizer. Configured secrets first, then built-in
 * Bearer/assignment patterns (never blanket URL redaction), then embedded URL
 * token scanning preserving clean http(s) URLs, then final configured scrub.
 */
export function sanitizeTemplateText(value, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  const original = asText(value);
  let text = scrubConfiguredSecrets(original, secretList);
  text = sanitizeEmbeddedUrlTokens(text);
  text = scrubConfiguredSecrets(text, secretList);
  return text;
}

/**
 * Structured URL domain sanitizer. Only valid http:// or https:// values stay
 * in this domain; anything else falls back to the full free-text pipeline.
 */
export function sanitizeTemplateUrl(value, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  const original = asText(value);
  const configured = scrubConfiguredSecrets(original, secretList);
  const safeMarker =
    configured === original
      ? configured
      : configured.split(REDACTED).join(URL_SAFE_REDACTED);
  const parsed = parseHttpUrlStrict(safeMarker);
  if (!parsed || parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return sanitizeTemplateText(original, secretList);
  }
  if (!urlContainsUnsafe(safeMarker, 1)) {
    return safeMarker;
  }
  return sanitizeHttpUrl(safeMarker, 1);
}

/**
 * Structural schema/literal domain: configured secrets only, no built-in
 * regex or URL rewrite so `$schema` stays exact for clean inputs.
 */
export function sanitizeTemplateSchemaLiteral(value, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  return scrubConfiguredSecrets(asText(value), secretList);
}

function normalizePayloadText(value) {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(MULTILINE_DISALLOWED_GLOBAL_RE, ' ');
}

function truncateSafely(text, max) {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  let end = max;
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (
    previous >= 0xd800 &&
    previous <= 0xdbff &&
    next >= 0xdc00 &&
    next <= 0xdfff
  ) {
    end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

/**
 * Diagnostic domain: configured-first, built-in blanket redaction (including
 * URLs, which are never legitimate here), single-line controls -> space,
 * trim, safe truncate <= max, final configured re-scrub and normalize.
 */
export function sanitizeTemplateDiagnostic(
  value,
  secrets,
  max = MAX_DIAGNOSTIC_CHARS,
) {
  const secretList = normalizeTemplateSecrets(secrets);
  const limit =
    Number.isInteger(max) && max > 0 ? max : MAX_DIAGNOSTIC_CHARS;
  const original = asText(value);
  let text = scrubConfiguredSecrets(original, secretList);
  text = redactSensitiveText(text);
  text = scrubConfiguredSecrets(text, secretList);
  text = text.replace(ALL_CONTROL_RE, ' ').trim();
  text = truncateSafely(text, limit);
  text = scrubConfiguredSecrets(text, secretList);
  text = text.replace(ALL_CONTROL_RE, ' ').trim();
  if (text.length > limit) text = truncateSafely(text, limit);
  return text;
}

function isPlainPayloadObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizePayloadValue(value, secretList, depth, seen) {
  if (typeof value === 'string') {
    return sanitizePayloadString(value, secretList);
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return value;
  }
  if (typeof value !== 'object') {
    throw new TypeError('unsupported template payload value');
  }
  if (seen.has(value)) {
    throw new TypeError('cyclic template payload value');
  }
  if (depth >= MAX_TEMPLATE_PAYLOAD_DEPTH) {
    throw new RangeError('template payload depth limit exceeded');
  }
  if (Array.isArray(value)) {
    const cloned = [];
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new TypeError('sparse template payload array');
      }
      cloned.push(
        sanitizePayloadValue(value[index], secretList, depth + 1, seen),
      );
    }
    seen.delete(value);
    return cloned;
  }
  if (!isPlainPayloadObject(value)) {
    throw new TypeError('unsupported template payload object');
  }
  const cloned = {};
  seen.add(value);
  for (const key of Object.keys(value)) {
    const isSchemaKey = key === '$schema' || key === '$id';
    const safeKey = isSchemaKey
      ? key
      : normalizePayloadText(sanitizePayloadString(key, secretList));
    if (Object.prototype.hasOwnProperty.call(cloned, safeKey)) {
      throw new TypeError('template payload key collision after sanitization');
    }
    if (isSchemaKey) {
      const child = value[key];
      Object.defineProperty(cloned, safeKey, {
        value:
          typeof child === 'string'
            ? normalizePayloadText(
                sanitizeTemplateSchemaLiteral(child, secretList),
              )
            : sanitizePayloadValue(child, secretList, depth + 1, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      continue;
    }
    if (key === 'url' || key.endsWith('_url')) {
      const child = value[key];
      if (typeof child === 'string') {
        const parsed = parseHttpUrlStrict(child);
        if (parsed) {
          Object.defineProperty(cloned, safeKey, {
            value: normalizePayloadText(
              sanitizeTemplateUrl(child, secretList),
            ),
            enumerable: true,
            configurable: true,
            writable: true,
          });
          continue;
        }
      }
    }
    Object.defineProperty(cloned, safeKey, {
      value: sanitizePayloadValue(
        value[key],
        secretList,
        depth + 1,
        seen,
      ),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  seen.delete(value);
  return cloned;
}

function sanitizePayloadString(value, secretList) {
  return normalizePayloadText(sanitizeTemplateText(value, secretList));
}

/**
 * Domain-aware bounded recursive outward payload sanitizer. Never mutates the
 * source and never returns aliases. Unsupported values, cycles, sparse arrays
 * and depth > 16 fail closed by throwing.
 */
export function sanitizeTemplatePayload(value, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  return sanitizePayloadValue(value, secretList, 0, new WeakSet());
}

/**
 * Reject any C0/C1 control character in an already-scrubbed single-line value.
 * Returns true when clean; throws TypeError/RangeError otherwise.
 */
export function assertSingleLineClean(value) {
  if (typeof value !== 'string') {
    throw new TypeError('single-line value must be a string');
  }
  if (SINGLE_LINE_CONTROL_RE.test(value)) {
    throw new RangeError('single-line value must not contain control characters');
  }
  return true;
}

/**
 * Require an already-normalized (CRLF/CR -> LF) multiline value without
 * disallowed C0/C1 controls; tab and LF are allowed.
 */
export function assertMultilineClean(value) {
  if (typeof value !== 'string') {
    throw new TypeError('multiline value must be a string');
  }
  if (value.includes('\r')) {
    throw new RangeError('multiline value must use normalised LF line endings');
  }
  if (MULTILINE_DISALLOWED_RE.test(value)) {
    throw new RangeError('multiline value must not contain control characters');
  }
  return true;
}
