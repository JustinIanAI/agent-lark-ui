/**
 * Helpers for keeping sanitized `getSchema()` minimal examples compilable.
 *
 * Active secrets may redact constrained identifiers, enums, URLs or hashes
 * into `[REDACTED]` (or otherwise invalid values). When that happens we pick
 * deterministic placeholders that satisfy each template's own validation
 * rules and contain no active secret. Clean examples are left untouched so
 * `getSchema()` remains byte-identical when no secret matches.
 */

import { scrubConfiguredSecrets } from '../hitl-store.mjs';
import { normalizeTemplateSecrets } from './sanitize.mjs';

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_URL_MARKDOWN_RE = /[\s()[\]<>`\\]/;

function isClean(value, secretList) {
  return scrubConfiguredSecrets(value, secretList) === value;
}

export function safeText(secretList, candidates) {
  const secrets = normalizeTemplateSecrets(secretList);
  for (const candidate of candidates) {
    if (
      typeof candidate === 'string' &&
      candidate.trim() !== '' &&
      candidate.length <= 1000 &&
      !CONTROL_RE.test(candidate) &&
      isClean(candidate, secrets)
    ) {
      return candidate;
    }
  }
  return generateCandidate(
    {
      alphabet: 'abcdefghijklmnop',
      length: 12,
      minLength: 1,
      maxLength: 1000,
    },
    secrets,
  );
}

export function pickCandidate(candidates, secretList, options = {}) {
  const {
    pattern = null,
    minLength = 1,
    maxLength = Number.POSITIVE_INFINITY,
    singleLine = true,
  } = options;
  const secrets = normalizeTemplateSecrets(secretList);
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    if (candidate.length < minLength || candidate.length > maxLength) continue;
    if (singleLine && CONTROL_RE.test(candidate)) continue;
    if (pattern && !pattern.test(candidate)) continue;
    if (!isClean(candidate, secrets)) continue;
    return candidate;
  }
  return null;
}

export function generateCandidate(options, secretList) {
  const {
    pattern = null,
    alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789',
    length = 12,
    minLength = 1,
    maxLength = Number.POSITIVE_INFINITY,
    prefix = '',
    suffix = '',
  } = options;
  const secrets = normalizeTemplateSecrets(secretList);
  const target = Math.min(Math.max(length, minLength), maxLength);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let current = prefix;
    if (!isClean(current, secrets)) {
      current = '';
    }
    let ok = true;
    while (current.length + suffix.length < target) {
      let placed = false;
      for (const char of alphabet) {
        const next = current + char;
        if (CONTROL_RE.test(char)) continue;
        if (isClean(next, secrets)) {
          current = next;
          placed = true;
          break;
        }
      }
      if (!placed) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const candidate = current + suffix;
    if (
      candidate.length >= minLength &&
      candidate.length <= maxLength &&
      !CONTROL_RE.test(candidate) &&
      (!pattern || pattern.test(candidate)) &&
      isClean(candidate, secrets)
    ) {
      return candidate;
    }
  }
  return null;
}

export function isSafeHttpUrlValue(value, secretList) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.trim() !== value) return false;
  if (CONTROL_RE.test(value)) return false;
  if (UNSAFE_URL_MARKDOWN_RE.test(value)) return false;
  const secrets = normalizeTemplateSecrets(secretList);
  if (!isClean(value, secrets)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function pickSafeUrl(secretList) {
  const secrets = normalizeTemplateSecrets(secretList);
  const candidates = [
    'https://example.test/resource',
    'https://sample.test/resource',
    'https://placeholder.test/resource',
    'https://resource.local/',
    'https://resource.internal/',
    'https://resource.invalid/',
    'https://p1.local/',
    'https://a1.localhost/',
  ];
  for (const candidate of candidates) {
    if (isSafeHttpUrlValue(candidate, secrets)) return candidate;
  }
  for (const suffix of ['local', 'internal', 'invalid', 'example', 'test']) {
    const host = generateCandidate(
      {
        alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789',
        length: 10,
        minLength: 1,
        maxLength: 40,
      },
      secrets,
    );
    if (!host) continue;
    const candidate = `https://${host}.${suffix}/`;
    if (isSafeHttpUrlValue(candidate, secrets)) return candidate;
  }
  return null;
}
