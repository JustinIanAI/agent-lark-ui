/**
 * Package-internal shared helpers for built-in and external templates.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). All exports are plain functions with explicit option
 * flags where template implementations currently diverge.
 */

import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks } from '../l4-pipeline.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import { HITL_PROTOCOL } from '../hitl-protocol.mjs';
import { generateCandidate, pickCandidate, safeText } from './example-safe.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplateText,
} from './sanitize.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_MARKDOWN_URL_RE = /[\s()[\]<>`\\]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_URL = 2000;
const MAX_SOURCE_BOT = 64;

export class TemplateValidationError extends Error {
  constructor(result) {
    const detail = Array.isArray(result?.missing) && result.missing.length > 0
      ? result.missing
          .map((entry) => `${entry.field}: ${entry.why}`)
          .join('; ')
      : Array.isArray(result?.errors)
        ? result.errors.map((entry) => `${entry.field}: ${entry.why}`).join('; ')
        : 'invalid template input';
    super(
      `${result?.template ?? 'pr-review'} template validation failed (${result?.code ?? 'INVALID_TEMPLATE_INPUT'}): ${detail}`,
    );
    this.name = 'TemplateValidationError';
    this.code = result?.code ?? 'INVALID_TEMPLATE_INPUT';
    this.template = result?.template ?? 'pr-review';
    this.missing = result?.missing ?? [];
    this.errors = result?.errors ?? [];
    this.result = result;
  }
}

export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function missingEntry(field, why, hint) {
  return { field, why, hint };
}

export function errorEntry(field, code, why, hint) {
  return { field, code, why, hint };
}

export function contextSecrets(context) {
  if (context === null || typeof context !== 'object') return [];
  const desc = Object.getOwnPropertyDescriptor(context, 'secrets');
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) return [];
  return normalizeTemplateSecrets(desc.value);
}

export function truncateText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && Object.prototype.hasOwnProperty.call(desc, 'value')) {
      deepFreeze(desc.value, seen);
    }
  }
  return Object.freeze(value);
}

export function normalizeMultiline(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function chunkMarkdown(text, limit) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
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
      if (end <= start) end = start + 1;
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start + Math.floor(limit / 2)) end = newline + 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function isHttpUrl(value, { max = MAX_URL } = {}) {
  if (typeof value !== 'string') return false;
  if (
    value.trim() === '' ||
    value.trim() !== value ||
    value.length > max ||
    SINGLE_LINE_CONTROL_RE.test(value) ||
    UNSAFE_MARKDOWN_URL_RE.test(value)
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

export function sanitizeInputValue(value, secrets, options = {}) {
  const { sanitizeKeys = false } = options;
  if (typeof value === 'string') {
    return sanitizeTemplateText(value, secrets);
  }
  if (Array.isArray(value)) {
    const cloned = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (Object.prototype.hasOwnProperty.call(value, index)) {
        cloned[index] = sanitizeInputValue(value[index], secrets, options);
      }
    }
    return cloned;
  }
  if (isPlainObject(value)) {
    const cloned = {};
    for (const key of Object.keys(value)) {
      const targetKey = sanitizeKeys ? sanitizeTemplateText(key, secrets) : key;
      Object.defineProperty(cloned, targetKey, {
        value: sanitizeInputValue(value[key], secrets, options),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return cloned;
  }
  return value;
}

export function scanForbiddenKeys(value, path, errors, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
      scanForbiddenKeys(value[index], `${path}[${index}]`, errors, seen);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push(
        errorEntry(
          path,
          'FORBIDDEN_KEY',
          'forbidden key is not allowed',
          'Remove forbidden keys from template input.',
        ),
      );
      continue;
    }
    scanForbiddenKeys(
      value[key],
      path === '$' ? key : `${path}.${key}`,
      errors,
      seen,
    );
  }
}

export function isDenseArray(value, { rejectAccessors = false } = {}) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false;
    if (rejectAccessors) {
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) {
        return false;
      }
    }
  }
  return true;
}

export function checkSparseArray(errors, value, field) {
  if (!Array.isArray(value)) return;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      errors.push(
        errorEntry(
          `${field}[${index}]`,
          'SPARSE_ARRAY',
          'sparse array holes are not allowed',
          `Provide a dense ${field} array with no empty slots.`,
        ),
      );
    }
  }
}

export function protocolHint(
  field,
  {
    allowInputHint = 'Use a boolean; true opts into the remark form on desktop.',
  } = {},
) {
  switch (field) {
    case 'options':
      return 'Provide 2-4 approval options with unique ids, non-blank labels and style primary|danger|default.';
    case 'images':
      return 'Provide at most 5 images as { img_key: "img_...", alt? } (img_key pattern [A-Za-z0-9._-], no "..").';
    case 'tables':
      return 'Provide at most 3 valid TableSpec objects (columns[], rows[], optional title).';
    case 'expires_at':
      return 'Use an ISO-8601 timestamp with timezone, e.g. 2026-12-16T12:00:00+08:00.';
    case 'urgency':
      return 'Use one of normal, warning, critical.';
    case 'goal_id':
      return 'Use a non-empty string or null.';
    case 'item_id':
      return 'Use a string, number or null.';
    case 'allow_input':
      return allowInputHint;
    default:
      return `Fix the field to satisfy ${HITL_PROTOCOL}.`;
  }
}

export function requiredText(missing, value, field, options) {
  const {
    max,
    hint,
    pattern,
    patternWhy,
    singleLine = true,
    multiline = false,
    trim = true,
  } = options;
  if (value === undefined || value === null) {
    missing.push(missingEntry(field, 'is required', hint));
    return null;
  }
  if (typeof value !== 'string') {
    missing.push(missingEntry(field, 'must be a string', hint));
    return null;
  }
  if (value.trim() === '') {
    missing.push(missingEntry(field, 'must not be blank', hint));
    return null;
  }
  if (value.length > max) {
    missing.push(
      missingEntry(field, `must be at most ${max} characters`, hint),
    );
    return null;
  }
  const hasControl = singleLine
    ? SINGLE_LINE_CONTROL_RE.test(value)
    : multiline
      ? CONTROL_CHAR_RE.test(value)
      : SINGLE_LINE_CONTROL_RE.test(value);
  if (hasControl) {
    missing.push(
      missingEntry(field, 'must not contain control characters', hint),
    );
    return null;
  }
  if (pattern && !pattern.test(value)) {
    missing.push(
      missingEntry(field, patternWhy ?? 'has an invalid format', hint),
    );
    return null;
  }
  return trim ? value.trim() : value;
}

export function optionalText(errors, value, field, options) {
  const {
    max,
    hint,
    singleLine = true,
    multiline = false,
    minLength = 1,
    pattern,
    patternWhy,
  } = options;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (minLength > 0 && value.trim() === '') {
    errors.push(
      errorEntry(field, 'INVALID_CONTENT', 'must not be blank', hint),
    );
    return null;
  }
  if (value.length > max) {
    errors.push(
      errorEntry(
        field,
        'INVALID_LENGTH',
        `must be at most ${max} characters`,
        hint,
      ),
    );
    return null;
  }
  const hasControl = singleLine
    ? SINGLE_LINE_CONTROL_RE.test(value)
    : multiline
      ? CONTROL_CHAR_RE.test(value)
      : SINGLE_LINE_CONTROL_RE.test(value);
  if (hasControl) {
    errors.push(
      errorEntry(
        field,
        'INVALID_CONTENT',
        'must not contain control characters',
        hint,
      ),
    );
    return null;
  }
  if (pattern && !pattern.test(value)) {
    errors.push(
      errorEntry(
        field,
        'INVALID_CONTENT',
        patternWhy ?? 'has an invalid format',
        hint,
      ),
    );
    return null;
  }
  return value.trim();
}

export function optionalStringList(errors, value, field, options) {
  const { maxItems, maxItem, hint } = options;
  if (!Array.isArray(value)) {
    errors.push(
      errorEntry(field, 'INVALID_TYPE', 'must be an array of strings', hint),
    );
    return [];
  }
  checkSparseArray(errors, value, field);
  if (value.length > maxItems) {
    errors.push(
      errorEntry(
        field,
        'INVALID_LENGTH',
        `must contain at most ${maxItems} items`,
        hint,
      ),
    );
  }
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      errors.push(
        errorEntry(itemField, 'INVALID_TYPE', 'must be a string', hint),
      );
    } else if (item.trim() === '') {
      errors.push(
        errorEntry(itemField, 'INVALID_CONTENT', 'must not be blank', hint),
      );
    } else if (item.length > maxItem) {
      errors.push(
        errorEntry(
          itemField,
          'INVALID_LENGTH',
          `must be at most ${maxItem} characters`,
          hint,
        ),
      );
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      errors.push(
        errorEntry(
          itemField,
          'INVALID_CONTENT',
          'must not contain control characters',
          hint,
        ),
      );
    } else {
      normalized.push(item.trim());
    }
  }
  return normalized;
}

export function requiredStringList(missing, errors, value, field, options) {
  const { maxItems, maxItem, hint } = options;
  if (!Array.isArray(value)) {
    missing.push(missingEntry(field, 'must be an array', hint));
    return [];
  }
  checkSparseArray(errors, value, field);
  if (value.length > maxItems) {
    missing.push(
      missingEntry(field, `must contain at most ${maxItems} items`, hint),
    );
    return [];
  }
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      missing.push(missingEntry(itemField, 'must be a string', hint));
    } else if (item.trim() === '') {
      missing.push(missingEntry(itemField, 'must not be blank', hint));
    } else if (item.length > maxItem) {
      missing.push(
        missingEntry(itemField, `must be at most ${maxItem} characters`, hint),
      );
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      missing.push(
        missingEntry(itemField, 'must not contain control characters', hint),
      );
    } else {
      normalized.push(item.trim());
    }
  }
  return normalized;
}

export function validateSourceBot(
  input,
  missing,
  { exampleBot = 'ops-lead', checkOwnProperty = true } = {},
) {
  const hasSourceBot = checkOwnProperty
    ? Object.prototype.hasOwnProperty.call(input, 'source_bot')
    : input.source_bot !== undefined;
  const raw = hasSourceBot ? input.source_bot : input.source_agent;
  const field = hasSourceBot ? 'source_bot' : 'source_agent';
  if (raw === undefined || raw === null) {
    missing.push(
      missingEntry(
        'source_bot',
        'is required',
        'Provide source_bot (or the source_agent alias) identifying the producing bot/agent.',
      ),
    );
    return null;
  }
  if (typeof raw !== 'string') {
    missing.push(
      missingEntry(
        field,
        'must be a string',
        'Provide source_bot (or the source_agent alias) as a non-empty string.',
      ),
    );
    return null;
  }
  if (raw.trim() === '') {
    missing.push(
      missingEntry(
        field,
        'must not be blank',
        'Provide source_bot (or the source_agent alias) as a non-empty string.',
      ),
    );
    return null;
  }
  if (raw.length > MAX_SOURCE_BOT) {
    missing.push(
      missingEntry(
        field,
        'must be at most 64 characters',
        `Use a short bot/agent identifier such as "${exampleBot}".`,
      ),
    );
    return null;
  }
  if (SINGLE_LINE_CONTROL_RE.test(raw)) {
    missing.push(
      missingEntry(
        field,
        'must not contain control characters',
        'Use a plain bot/agent identifier.',
      ),
    );
    return null;
  }
  return raw.trim();
}

export function sanitizeDiagnostics(
  result,
  secrets,
  { redactTemplate = false } = {},
) {
  if (!result || typeof result !== 'object') return result;
  if (redactTemplate && typeof result.template === 'string') {
    result.template = sanitizeTemplateDiagnostic(result.template, secrets, 128);
  }
  if (Array.isArray(result.missing)) {
    result.missing = result.missing.map((entry) => ({
      ...entry,
      field: sanitizeTemplateDiagnostic(entry.field, secrets, 400),
      why: sanitizeTemplateDiagnostic(entry.why, secrets),
      hint: sanitizeTemplateDiagnostic(entry.hint, secrets),
    }));
  }
  if (Array.isArray(result.errors)) {
    result.errors = result.errors.map((entry) => ({
      ...entry,
      field: sanitizeTemplateDiagnostic(entry.field, secrets, 400),
      code: sanitizeTemplateDiagnostic(entry.code, secrets, 128),
      why: sanitizeTemplateDiagnostic(entry.why, secrets),
      hint: sanitizeTemplateDiagnostic(entry.hint, secrets),
    }));
  }
  return result;
}

export function resolveDefaultHeaderTemplate(request) {
  return headerTemplateFor(request);
}

export function buildCard(
  request,
  blocks,
  {
    titlePrefix,
    profile = FEISHU_CARD_V2_PROFILE,
    warnings = [],
    applyBudgetGuard = true,
    headerTemplate,
  },
) {
  const header = {
    title: {
      tag: 'plain_text',
      content: truncateText(
        `[${titlePrefix} · ${request.source_bot}] ${request.title}`,
        200,
      ),
    },
    template: headerTemplate ?? headerTemplateFor(request),
  };
  const config = { width_mode: 'fill', update_multi: true };
  const rendered = renderL4Blocks(blocks, {
    profile,
    warnings,
    header,
    config,
    applyBudgetGuard,
  });
  return {
    schema: '2.0',
    config,
    header,
    body: { elements: rendered.elements },
  };
}

export function compileError(
  templateName,
  secrets,
  why,
  code = 'COMPILE_ERROR',
  field = '$',
  options = {},
) {
  return sanitizeDiagnostics(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: templateName,
      missing: [],
      errors: [
        errorEntry(
          field,
          code,
          sanitizeTemplateDiagnostic(why, secrets),
          'Fix template input so it compiles within the safe semantic blocks limits.',
        ),
      ],
    },
    secrets,
    options,
  );
}

export function safeTechIdentifier(
  secrets,
  seeds,
  pattern,
  maxLength,
  prefix,
) {
  const picked = pickCandidate(seeds, secrets, { pattern, maxLength });
  return (
    picked ??
    generateCandidate(
      {
        pattern,
        alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789',
        length: Math.min(24, maxLength),
        minLength: 1,
        maxLength,
        prefix,
      },
      secrets,
    ) ??
    seeds[0]
  );
}

export function ensureTechText(container, field, max, secrets, candidates) {
  const value = container[field];
  if (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= max &&
    !CONTROL_CHAR_RE.test(value)
  ) {
    return;
  }
  const safe = safeText(secrets, candidates);
  if (safe) container[field] = safe.slice(0, max);
  else if (typeof value === 'string') container[field] = value.slice(0, max);
}

export function ensureTechOptionalText(container, field, max, secrets) {
  if (container[field] === undefined) return;
  const value = container[field];
  if (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= max &&
    !SINGLE_LINE_CONTROL_RE.test(value)
  ) {
    return;
  }
  const safe = safeText(secrets, [
    'Sanitized detail.',
    'Safe detail.',
    'Details omitted.',
  ]);
  if (safe) container[field] = safe.slice(0, max);
  else delete container[field];
}

export function repairTechStringList(
  container,
  field,
  maxItems,
  maxItem,
  secrets,
  fallbackText,
) {
  let list = container[field];
  if (!Array.isArray(list) || list.length === 0) {
    list = [safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.'];
  }
  const repaired = [];
  for (
    let index = 0;
    index < list.length && repaired.length < maxItems;
    index += 1
  ) {
    const item = list[index];
    if (
      typeof item === 'string' &&
      item.trim() !== '' &&
      item.length <= maxItem &&
      !SINGLE_LINE_CONTROL_RE.test(item)
    ) {
      repaired.push(item);
    } else {
      const safe =
        safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.';
      repaired.push(safe.slice(0, maxItem));
    }
  }
  if (repaired.length === 0) {
    const safe =
      safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.';
    repaired.push(safe.slice(0, maxItem));
  }
  container[field] = repaired;
}
