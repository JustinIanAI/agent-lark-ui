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

import { compileSecretScrubber, redactSensitiveText } from '../security/redact.mjs';

export const MAX_DIAGNOSTIC_CHARS = 300;
export const MAX_TEMPLATE_PAYLOAD_DEPTH = 16;

const REDACTED = '[REDACTED]';
const URL_SAFE_REDACTED = 'REDACTED';

const BUILTIN_BEARER_RE = /\bBearer\s+\S+/gi;
const BUILTIN_ASSIGNMENT_RE = /(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi;
const EMBEDDED_URL_RE = /https?:\/\/\S+/gi;
const SENSITIVE_PARAM_RE = /(?:token|secret|password|passwd|authorization|api[_-]?key|signature)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const ALL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const MULTILINE_DISALLOWED_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const MULTILINE_DISALLOWED_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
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

function isSecretFreeText(text, scrubber) {
  return scrubber.isSecretFree(text);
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
  // WHATWG URL silently strips CR/LF/TAB and percent-encodes some controls.
  // Reject any single-line control before parsing so malformed values can
  // never canonicalize into apparently clean URLs.
  if (SINGLE_LINE_CONTROL_RE.test(value)) return null;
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

  const rawQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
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

  const rawQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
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

function applyBuiltInFreeText(text, marker = REDACTED) {
  const replacement = () => marker;
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current.replace(BUILTIN_BEARER_RE, replacement).replace(BUILTIN_ASSIGNMENT_RE, replacement);
    if (next === current) break;
    current = next;
  }
  return current;
}

function sanitizeEmbeddedUrlTokens(text, marker = REDACTED) {
  let sawUrl = false;
  const withSafeUrls = text.replace(EMBEDDED_URL_RE, (token) => {
    sawUrl = true;
    // Unsafe/unparseable URL tokens fail closed before built-in patterns can
    // split them. Safe URLs remain in place so Bearer/assignment redaction
    // still applies to their contents, then the URL scan validates the result.
    const parsed = parseHttpUrlStrict(token);
    if (parsed && !urlContainsUnsafe(token, 1)) return token;
    return marker;
  });
  const result = applyBuiltInFreeText(withSafeUrls, marker);
  if (!sawUrl && result === withSafeUrls) return result;
  return result.replace(EMBEDDED_URL_RE, (token) => {
    const parsed = parseHttpUrlStrict(token);
    if (!parsed || urlContainsUnsafe(token, 1)) return marker;
    return token;
  });
}

const SAFE_MARKER_CANDIDATES = Object.freeze([
  REDACTED,
  '[REMOVED]',
  '[FILTERED]',
  '[BLOCKED]',
  '[MASKED]',
  '[HIDDEN]',
  '[OMITTED]',
  '[X]',
  '***',
  '###',
  '___',
  '~~~',
  '---',
]);

const DEFAULT_MARKER_CANDIDATES = Object.freeze([REDACTED]);
const SANITIZED_PAYLOAD_STAMPS = new WeakMap();
const STAMPED_SUBTREE_KEYS = Object.freeze(['request', 'card', 'blocks']);

let markerCandidatesComputeCount = 0;
let payloadSanitizePassCount = 0;

/**
 * Read-only counters for regression tests verifying single-pass marker
 * candidate computation and payload sanitization deduplication.
 *
 * @returns {{ markerCandidatesComputeCount: number, payloadSanitizePassCount: number }}
 */
export function getSanitizeTelemetry() {
  return {
    markerCandidatesComputeCount,
    payloadSanitizePassCount,
  };
}

function markerIsClean(marker, scrubber) {
  return (
    typeof marker === 'string' &&
    marker.length > 0 &&
    !SINGLE_LINE_CONTROL_RE.test(marker) &&
    isSecretFreeText(marker, scrubber)
  );
}

function markerCandidatesFor(scrubber) {
  markerCandidatesComputeCount += 1;
  const candidates = [];
  const push = (marker) => {
    if (!markerIsClean(marker, scrubber)) return;
    if (!candidates.includes(marker)) candidates.push(marker);
  };
  for (const marker of SAFE_MARKER_CANDIDATES) push(marker);
  for (const base of ['#', '*', '-', '_', '~', '+', '=', ':', '.', 'x', 'X', '0', 'z', 'Z']) {
    push(base);
    push(base.repeat(3));
  }
  return Object.freeze(candidates);
}

const EMPTY_SCRUBBER = compileSecretScrubber([]);
const EMPTY_SECRET_SET = new Set();
const EMPTY_SANITIZATION_CONTEXT = Object.freeze({
  scrubber: EMPTY_SCRUBBER,
  secretList: EMPTY_SCRUBBER.secrets,
  secretSet: EMPTY_SECRET_SET,
  markerCandidates: DEFAULT_MARKER_CANDIDATES,
});
const SANITIZATION_CONTEXT_CACHE = new Map();
const MAX_SANITIZATION_CONTEXT_CACHE_ENTRIES = 64;

function createSanitizationContext(secrets) {
  const normalized = normalizeTemplateSecrets(secrets);
  if (normalized.length === 0) return EMPTY_SANITIZATION_CONTEXT;
  const scrubber = compileSecretScrubber(normalized);
  const cacheKey = JSON.stringify(scrubber.secrets);
  const cached = SANITIZATION_CONTEXT_CACHE.get(cacheKey);
  if (cached) return cached;
  const ctx = Object.freeze({
    scrubber,
    secretList: scrubber.secrets,
    secretSet: new Set(scrubber.secrets),
    markerCandidates: markerCandidatesFor(scrubber),
  });
  if (SANITIZATION_CONTEXT_CACHE.size >= MAX_SANITIZATION_CONTEXT_CACHE_ENTRIES) {
    SANITIZATION_CONTEXT_CACHE.clear();
  }
  SANITIZATION_CONTEXT_CACHE.set(cacheKey, ctx);
  return ctx;
}

function stampSanitizedPayload(value, secretSet) {
  if (value === null || typeof value !== 'object') return;
  SANITIZED_PAYLOAD_STAMPS.set(value, secretSet);
  if (Array.isArray(value)) return;
  for (let index = 0; index < STAMPED_SUBTREE_KEYS.length; index += 1) {
    const child = value[STAMPED_SUBTREE_KEYS[index]];
    if (child !== null && typeof child === 'object') {
      SANITIZED_PAYLOAD_STAMPS.set(child, secretSet);
    }
  }
}

/**
 * Return true only when `value` is an object produced by
 * `sanitizeTemplatePayload` whose recorded secret set covers every non-empty
 * secret in `secrets`. Unstamped objects, mutated/replaced objects, and secret
 * supersets return false so callers fail closed and re-sanitize.
 *
 * @param {unknown} value
 * @param {unknown} secrets
 * @returns {boolean}
 */
export function isTemplatePayloadSanitized(value, secrets) {
  if (value === null || typeof value !== 'object') return false;
  const stampedSecrets = SANITIZED_PAYLOAD_STAMPS.get(value);
  if (!stampedSecrets) return false;
  const required = normalizeTemplateSecrets(secrets);
  for (let index = 0; index < required.length; index += 1) {
    if (!stampedSecrets.has(required[index])) return false;
  }
  return true;
}

function sanitizeWithSafeMarker(original, ctx, transform) {
  const candidates = ctx.markerCandidates;
  for (let index = 0; index < candidates.length; index += 1) {
    const marker = candidates[index];
    const result = transform(marker);
    if (isSecretFreeText(result, ctx.scrubber)) {
      return result;
    }
  }
  // Fail closed: never return text that still matches a configured secret.
  return candidates.length > 0 ? candidates[0] : '';
}

function transformFreeText(original, ctx, marker) {
  let text = original;
  if (marker !== REDACTED) {
    text = text.split(REDACTED).join(marker);
  }
  const afterFirstScrub = ctx.scrubber.replace(text, marker);
  const afterBuiltIn = sanitizeEmbeddedUrlTokens(afterFirstScrub, marker);
  if (afterFirstScrub === text && afterBuiltIn === afterFirstScrub) {
    return afterBuiltIn;
  }
  return ctx.scrubber.replace(afterBuiltIn, marker);
}

function sanitizeTemplateTextInternal(value, ctx) {
  const original = asText(value);
  return sanitizeWithSafeMarker(original, ctx, (marker) => transformFreeText(original, ctx, marker));
}

/**
 * Free-text domain sanitizer. Configured secrets first, then built-in
 * Bearer/assignment patterns (never blanket URL redaction), then embedded URL
 * token scanning preserving clean http(s) URLs, then final configured scrub.
 * When a configured secret collides with the default marker (for example
 * "RED" inside "[REDACTED]"), a non-colliding marker is selected and the
 * result is reconciled until no configured secret remains.
 */
export function sanitizeTemplateText(value, secrets) {
  const ctx = createSanitizationContext(secrets);
  return sanitizeTemplateTextInternal(value, ctx);
}

function safeFailClosedUrlMarker(ctx) {
  const candidates = ctx.markerCandidates;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!SINGLE_LINE_CONTROL_RE.test(candidate)) return candidate;
  }
  return '';
}

function reconcileUrlSecrets(text, ctx, initiallyTouched) {
  let current = text;
  let sawSecretEffect = initiallyTouched === true;
  for (let pass = 0; pass < 5; pass += 1) {
    const scrubbed = ctx.scrubber.scrub(current);
    if (scrubbed !== current) {
      sawSecretEffect = true;
      current = scrubbed;
      continue;
    }
    if (sawSecretEffect && current.includes(REDACTED)) {
      const converted = current.split(REDACTED).join(URL_SAFE_REDACTED);
      if (isSecretFreeText(converted, ctx.scrubber)) {
        return { ok: true, value: converted };
      }
      current = converted;
      continue;
    }
    return { ok: true, value: current };
  }
  return { ok: false, value: current };
}

function failClosedUrlValue(original, ctx) {
  const fallback = sanitizeTemplateTextInternal(original, ctx);
  if (
    fallback.length > 0 &&
    !SINGLE_LINE_CONTROL_RE.test(fallback) &&
    !/^(?:https?):\/\//i.test(fallback) &&
    isSecretFreeText(fallback, ctx.scrubber)
  ) {
    return fallback;
  }
  return safeFailClosedUrlMarker(ctx);
}

function sanitizeTemplateUrlInternal(value, ctx) {
  const original = asText(value);
  const configured = ctx.scrubber.scrub(original);
  // Inspect controls after the configured-secret scrub and before any URL
  // parsing/serialization so canonicalization cannot strip or encode them into
  // an apparently clean value. Returning the scrubbed value keeps the control
  // visible to downstream single-line validation, which rejects it fail-closed.
  if (SINGLE_LINE_CONTROL_RE.test(configured)) {
    // Scrubbing may itself have inserted a marker that contains a configured
    // secret (for example secret "RED" inside "[REDACTED]"). Fail closed to a
    // secret-free marker rather than re-emitting that value.
    if (!isSecretFreeText(configured, ctx.scrubber)) {
      return safeFailClosedUrlMarker(ctx);
    }
    return configured;
  }
  const initiallyTouched = configured !== original;
  const prepared = reconcileUrlSecrets(configured, ctx, initiallyTouched);
  if (!prepared.ok) return failClosedUrlValue(original, ctx);
  const parsed = parseHttpUrlStrict(prepared.value);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return sanitizeTemplateTextInternal(original, ctx);
  }
  if (!urlContainsUnsafe(prepared.value, 1)) {
    if (!isSecretFreeText(prepared.value, ctx.scrubber)) {
      return failClosedUrlValue(original, ctx);
    }
    return prepared.value;
  }
  const rewritten = sanitizeHttpUrl(prepared.value, 1);
  const finalized = reconcileUrlSecrets(rewritten, ctx, initiallyTouched);
  if (!finalized.ok) return failClosedUrlValue(original, ctx);
  if (!parseHttpUrlStrict(finalized.value) || !isSecretFreeText(finalized.value, ctx.scrubber)) {
    return failClosedUrlValue(original, ctx);
  }
  return finalized.value;
}

/**
 * Structured URL domain sanitizer. Only valid http:// or https:// values stay
 * in this domain; anything else falls back to the full free-text pipeline.
 */
export function sanitizeTemplateUrl(value, secrets) {
  const ctx = createSanitizationContext(secrets);
  return sanitizeTemplateUrlInternal(value, ctx);
}

function sanitizeTemplateSchemaLiteralInternal(value, ctx) {
  const original = asText(value);
  if (isSecretFreeText(original, ctx.scrubber)) {
    return original;
  }
  return sanitizeWithSafeMarker(original, ctx, (marker) => {
    const prepared = marker !== REDACTED ? original.split(REDACTED).join(marker) : original;
    return ctx.scrubber.replace(prepared, marker);
  });
}

/**
 * Structural schema/literal domain: configured secrets only, no built-in
 * regex or URL rewrite so `$schema` stays exact for clean inputs.
 */
export function sanitizeTemplateSchemaLiteral(value, secrets) {
  const ctx = createSanitizationContext(secrets);
  return sanitizeTemplateSchemaLiteralInternal(value, ctx);
}

function normalizePayloadText(value) {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(MULTILINE_DISALLOWED_GLOBAL_RE, ' ');
}

function truncateSafely(text, max) {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  let end = max;
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

/**
 * Diagnostic domain: configured-first, built-in blanket redaction (including
 * URLs, which are never legitimate here), single-line controls -> space,
 * trim, safe truncate <= max, final configured re-scrub and normalize.
 */
export function sanitizeTemplateDiagnostic(value, secrets, max = MAX_DIAGNOSTIC_CHARS) {
  const ctx = createSanitizationContext(secrets);
  const limit = Number.isInteger(max) && max > 0 ? max : MAX_DIAGNOSTIC_CHARS;
  const original = asText(value);
  return sanitizeWithSafeMarker(original, ctx, (marker) => {
    let text = marker !== REDACTED ? original.split(REDACTED).join(marker) : original;
    text = ctx.scrubber.replace(text, marker);
    text = redactSensitiveText(text, marker);
    text = ctx.scrubber.replace(text, marker);
    text = text.replace(ALL_CONTROL_RE, ' ').trim();
    text = truncateSafely(text, limit);
    text = ctx.scrubber.replace(text, marker);
    text = text.replace(ALL_CONTROL_RE, ' ').trim();
    if (text.length > limit) text = truncateSafely(text, limit);
    return text;
  });
}

const PROTOCOL_ROOT_FIELDS = Object.freeze({
  request_id: 'scalar',
  source_bot: 'scalar',
  goal_id: 'scalar',
  item_id: 'scalar',
  kind: 'scalar',
  title: 'scalar',
  summary: 'scalar',
  detail_markdown: 'scalar',
  urgency: 'scalar',
  expires_at: 'scalar',
  allow_input: 'scalar',
  options: 'optionsArray',
  images: 'imagesArray',
  tables: 'tablesArray',
  subject_id: 'scalar',
  subject_revision: 'scalar',
});
const PROTOCOL_OPTION_FIELDS = Object.freeze({
  id: 'scalar',
  label: 'scalar',
  style: 'scalar',
  payload: 'scalar',
  description: 'scalar',
  button_label: 'scalar',
  recommended: 'scalar',
});
const PROTOCOL_IMAGE_FIELDS = Object.freeze({
  img_key: 'scalar',
  alt: 'scalar',
});
const PROTOCOL_TABLE_FIELDS = Object.freeze({
  title: 'scalar',
  page_size: 'scalar',
  row_height: 'scalar',
  row_max_height: 'scalar',
  freeze_first_column: 'scalar',
  mode: 'scalar',
  wide_image: 'wideImage',
  columns: 'columnsArray',
  rows: 'rowsArray',
});
const PROTOCOL_WIDE_IMAGE_FIELDS = Object.freeze({
  img_key: 'scalar',
  alt: 'scalar',
});
const PROTOCOL_COLUMN_FIELDS = Object.freeze({
  name: 'scalar',
  display_name: 'scalar',
  data_type: 'scalar',
  width: 'scalar',
  horizontal_align: 'scalar',
});
const PROTOCOL_ARRAY_FIELDS = Object.freeze({
  options: { targetState: 'optionsItem', targetFields: PROTOCOL_OPTION_FIELDS },
  images: { targetState: 'imagesItem', targetFields: PROTOCOL_IMAGE_FIELDS },
  tables: { targetState: 'tablesItem', targetFields: PROTOCOL_TABLE_FIELDS },
  columns: { targetState: 'columnItem', targetFields: PROTOCOL_COLUMN_FIELDS },
  rows: { targetState: 'rowItem', targetFields: null },
});
const PROTOCOL_OBJECT_FIELDS = Object.freeze({
  wideImage: PROTOCOL_WIDE_IMAGE_FIELDS,
});

function protocolFieldSpec(value) {
  if (value === 'scalar') return { scalar: true };
  if (value.endsWith('Array')) return { array: true };
  return { fields: PROTOCOL_OBJECT_FIELDS[value] ?? null };
}

/**
 * Fold a protocol diagnostic path to the longest declared schema prefix.
 * Unknown/raw key segments (including arbitrary strings containing dots or
 * punctuation) are dropped rather than echoed; dynamic table row cell column
 * names collapse to the containing row object.
 */
function normalizeProtocolDiagnosticPath(path) {
  if (typeof path !== 'string' || !path.startsWith('$.')) return '$';
  const source = path.slice(2);
  const rootMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source);
  if (!rootMatch) return '$';
  const rootField = rootMatch[0];
  if (!Object.hasOwn(PROTOCOL_ROOT_FIELDS, rootField)) {
    return '$';
  }
  let output = rootField;
  let lastFieldContainer = '$';
  let lastTokenWasField = false;
  let pos = rootMatch[0].length;
  let fields = null;
  let pendingArray = null;
  let pendingScalar = false;
  let spec = protocolFieldSpec(PROTOCOL_ROOT_FIELDS[rootField]);
  if (spec.scalar) {
    pendingScalar = true;
  } else if (spec.array) {
    pendingArray = rootField;
  } else {
    fields = spec.fields;
  }
  while (pos < source.length) {
    if (source[pos] === '.') {
      if (!fields) break;
      const match = /^\.([A-Za-z_][A-Za-z0-9_]*)/.exec(source.slice(pos));
      if (!match) break;
      const name = match[1];
      if (!Object.hasOwn(fields, name)) break;
      lastFieldContainer = output;
      lastTokenWasField = true;
      const fieldSpec = protocolFieldSpec(fields[name]);
      if (fieldSpec.scalar) {
        pendingScalar = true;
        fields = null;
        pendingArray = null;
      } else if (fieldSpec.array) {
        pendingArray = name;
        fields = null;
        pendingScalar = false;
      } else {
        fields = fieldSpec.fields;
        pendingArray = null;
        pendingScalar = false;
      }
      output += `.${name}`;
      pos += match[0].length;
      continue;
    }
    if (source[pos] === '[') {
      if (!pendingArray) break;
      const match = /^\[(\d+)\]/.exec(source.slice(pos));
      if (!match) break;
      const arraySpec = PROTOCOL_ARRAY_FIELDS[pendingArray];
      output += `[${match[1]}]`;
      pos += match[0].length;
      pendingArray = null;
      pendingScalar = false;
      lastTokenWasField = false;
      fields = arraySpec?.targetFields ?? null;
      continue;
    }
    break;
  }
  if (pos < source.length && lastTokenWasField && lastFieldContainer !== '$') {
    // A remaining suffix means a raw key that began with a declared field
    // name (for example `alt.private`); fold back to its containing object.
    output = lastFieldContainer;
  }
  return pendingScalar || output.length > 0 ? output : '$';
}

function safeProtocolDiagnosticMessage(entry) {
  const code = typeof entry?.code === 'string' ? entry.code : '';
  const message = typeof entry?.message === 'string' ? entry.message : '';
  // Only protocol messages that interpolate raw input appear here; replace
  // them with fixed value-free diagnostics.
  if (code === 'DUPLICATE_OPTION_ID' || code === 'DUPLICATE_COLUMN_NAME') {
    return 'must be unique';
  }
  if (code === 'INVALID_TABLE' || message.startsWith('TableSpec validation failed:')) {
    return 'is not a valid TableSpec';
  }
  if (code === 'MISSING_OPTIONS') {
    return 'options is required for this kind';
  }
  return message.length > 0 ? message : 'is invalid';
}

/**
 * Convert a `validateDecisionRequest`/TableSpec diagnostic into a no-echo
 * template diagnostic fragment. The returned `field` has no leading `$.`.
 */
export function sanitizeProtocolDiagnostic(entry) {
  const field = normalizeProtocolDiagnosticPath(entry?.path);
  const code = typeof entry?.code === 'string' && entry.code.length > 0 ? entry.code : 'INVALID_TEMPLATE_INPUT';
  return {
    field,
    code,
    why: safeProtocolDiagnosticMessage(entry),
  };
}

function isPlainPayloadObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizePayloadValue(value, ctx, depth, seen) {
  if (typeof value === 'string') {
    return sanitizePayloadString(value, ctx);
  }
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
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
      if (!Object.hasOwn(value, index)) {
        throw new TypeError('sparse template payload array');
      }
      cloned.push(sanitizePayloadValue(value[index], ctx, depth + 1, seen));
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
    const safeKey = isSchemaKey ? key : sanitizePayloadString(key, ctx);
    if (Object.hasOwn(cloned, safeKey)) {
      throw new TypeError('template payload key collision after sanitization');
    }
    if (isSchemaKey) {
      const child = value[key];
      Object.defineProperty(cloned, safeKey, {
        value:
          typeof child === 'string'
            ? normalizePayloadText(sanitizeTemplateSchemaLiteralInternal(child, ctx))
            : sanitizePayloadValue(child, ctx, depth + 1, seen),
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
            value: normalizePayloadText(sanitizeTemplateUrlInternal(child, ctx)),
            enumerable: true,
            configurable: true,
            writable: true,
          });
          continue;
        }
      }
    }
    Object.defineProperty(cloned, safeKey, {
      value: sanitizePayloadValue(value[key], ctx, depth + 1, seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  seen.delete(value);
  return cloned;
}

function sanitizePayloadString(value, ctx) {
  return normalizePayloadText(sanitizeTemplateTextInternal(value, ctx));
}

/**
 * Domain-aware bounded recursive outward payload sanitizer. Never mutates the
 * source and never returns aliases. Unsupported values, cycles, sparse arrays
 * and depth > 16 fail closed by throwing.
 */
export function sanitizeTemplatePayload(value, secrets) {
  payloadSanitizePassCount += 1;
  const ctx = createSanitizationContext(secrets);
  const sanitized = sanitizePayloadValue(value, ctx, 0, new WeakSet());
  stampSanitizedPayload(sanitized, ctx.secretSet);
  return sanitized;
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
