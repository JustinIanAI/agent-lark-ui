/**
 * Package-internal shared helpers for built-in and external templates.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). All exports are plain functions with explicit option
 * flags where template implementations currently diverge.
 */

import { MAX_BLOCK_MARKDOWN } from '../blocks.mjs';
import { deepFreeze, isHttpUrl, isPlainObject } from '../internal/utils.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks } from '../l4-pipeline.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import { HITL_PROTOCOL } from '../hitl-protocol.mjs';
import { generateCandidate, pickCandidate, safeText } from './example-safe.mjs';
import { chunkMarkdown } from './markdown-chunk.mjs';
import { normalizeTemplateSecrets, sanitizeTemplateDiagnostic, sanitizeTemplateText } from './sanitize.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SOURCE_BOT = 64;
const DEFAULT_BLOCK_MARKDOWN_CHUNK = MAX_BLOCK_MARKDOWN - 256;
const DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DECISION_FIELDS = Object.freeze(['id', 'title', 'revision', 'url']);
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const MAX_DECISION_ID = 128;
const MAX_DECISION_TITLE = 300;
const MAX_DECISION_REVISION = 128;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export { deepFreeze, isHttpUrl, isPlainObject };

export class TemplateValidationError extends Error {
  constructor(result) {
    const detail =
      Array.isArray(result?.missing) && result.missing.length > 0
        ? result.missing.map((entry) => `${entry.field}: ${entry.why}`).join('; ')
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

export function missingEntry(field, why, hint, code) {
  return code === undefined ? { field, why, hint } : { field, code, why, hint };
}

export function errorEntry(field, code, why, hint) {
  return { field, code, why, hint };
}

export function readOwnData(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.hasOwn(desc, 'value')) {
    return { present: true, accessor: true, value: undefined };
  }
  return { present: true, accessor: false, value: desc.value };
}

export function contextSecrets(context) {
  if (context === null || typeof context !== 'object') return [];
  const desc = Object.getOwnPropertyDescriptor(context, 'secrets');
  if (!desc || !Object.hasOwn(desc, 'value')) return [];
  return normalizeTemplateSecrets(desc.value);
}

export function truncateText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

export function normalizeMultiline(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export { MIN_CHUNK_LIMIT, chunkMarkdown } from './markdown-chunk.mjs';

export function sanitizeInputValue(value, secrets, options = {}) {
  const { sanitizeKeys = false } = options;
  if (typeof value === 'string') {
    return sanitizeTemplateText(value, secrets);
  }
  if (Array.isArray(value)) {
    const cloned = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (Object.hasOwn(value, index)) {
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

function childPathSafe(base, key) {
  if (typeof key === 'string' && SAFE_PATH_SEGMENT_RE.test(key)) return `${base}.${key}`;
  return `${base}.[?]`;
}

export function scanForbiddenKeys(value, path, errors, seen = new WeakSet(), options = {}) {
  const {
    includeNonEnumerable = false,
    ownDataOnly = false,
    maxDepth = Number.POSITIVE_INFINITY,
    safePath = false,
    why = 'forbidden key is not allowed',
    hint = 'Remove forbidden keys from template input.',
    stopOnFirst = false,
    throwOnProxyError = false,
    backtrackSeen = false,
  } = options;
  const state = { found: false, tooDeep: false, path };

  function walk(current, currentPath, depth) {
    if (current === null || typeof current !== 'object') return;
    if (depth > maxDepth) {
      state.tooDeep = true;
      return;
    }
    if ((stopOnFirst && state.found) || state.tooDeep) return;
    if (seen.has(current)) return;
    seen.add(current);

    if (includeNonEnumerable) {
      let names;
      try {
        names = Object.getOwnPropertyNames(current);
      } catch (error) {
        if (backtrackSeen) seen.delete(current);
        if (throwOnProxyError) throw error;
        return;
      }
      for (const name of names) {
        if (Array.isArray(current) && name === 'length') continue;
        if (FORBIDDEN_KEYS.has(name)) {
          state.found = true;
          state.path = currentPath;
          if (errors) errors.push(errorEntry(currentPath, 'FORBIDDEN_KEY', why, hint));
          if (stopOnFirst) {
            if (backtrackSeen) seen.delete(current);
            return;
          }
          continue;
        }
        let nextValue;
        if (ownDataOnly) {
          const desc = Object.getOwnPropertyDescriptor(current, name);
          if (!desc || !Object.hasOwn(desc, 'value')) continue;
          nextValue = desc.value;
        } else {
          nextValue = current[name];
        }
        const nextPath = Array.isArray(current)
          ? `${currentPath}[${name}]`
          : safePath
            ? childPathSafe(currentPath, name)
            : currentPath === '$'
              ? name
              : `${currentPath}.${name}`;
        walk(nextValue, nextPath, depth + 1);
        if ((stopOnFirst && state.found) || state.tooDeep) break;
      }
      if (backtrackSeen) seen.delete(current);
      return;
    }

    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index += 1) {
        if (!Object.hasOwn(current, index)) continue;
        let itemValue;
        if (ownDataOnly) {
          const desc = Object.getOwnPropertyDescriptor(current, String(index));
          if (!desc || !Object.hasOwn(desc, 'value')) continue;
          itemValue = desc.value;
        } else {
          itemValue = current[index];
        }
        walk(itemValue, `${currentPath}[${index}]`, depth + 1);
        if ((stopOnFirst && state.found) || state.tooDeep) break;
      }
      if (backtrackSeen) seen.delete(current);
      return;
    }

    if (!isPlainObject(current)) {
      if (backtrackSeen) seen.delete(current);
      return;
    }
    for (const key of Object.keys(current)) {
      if (FORBIDDEN_KEYS.has(key)) {
        state.found = true;
        state.path = currentPath;
        if (errors) errors.push(errorEntry(currentPath, 'FORBIDDEN_KEY', why, hint));
        if (stopOnFirst) {
          if (backtrackSeen) seen.delete(current);
          return;
        }
        continue;
      }
      let nextValue;
      if (ownDataOnly) {
        const desc = Object.getOwnPropertyDescriptor(current, key);
        if (!desc || !Object.hasOwn(desc, 'value')) continue;
        nextValue = desc.value;
      } else {
        nextValue = current[key];
      }
      const nextPath = safePath ? childPathSafe(currentPath, key) : currentPath === '$' ? key : `${currentPath}.${key}`;
      walk(nextValue, nextPath, depth + 1);
      if ((stopOnFirst && state.found) || state.tooDeep) break;
    }
    if (backtrackSeen) seen.delete(current);
  }

  walk(value, path, 0);
  return state;
}

export function isDenseArray(value, { rejectAccessors = false } = {}) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
    if (rejectAccessors) {
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (!desc || !Object.hasOwn(desc, 'value')) {
        return false;
      }
    }
  }
  return true;
}

export function checkSparseArray(errors, value, field) {
  if (!Array.isArray(value)) return;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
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
    optionsHint = 'Provide 2-4 approval options with unique ids, non-blank labels and style primary|danger|default.',
  } = {},
) {
  switch (field) {
    case 'options':
      return optionsHint;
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
  const { max, hint, pattern, patternWhy, singleLine = true, multiline = false, trim = true } = options;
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
    missing.push(missingEntry(field, `must be at most ${max} characters`, hint));
    return null;
  }
  const hasControl = singleLine
    ? SINGLE_LINE_CONTROL_RE.test(value)
    : multiline
      ? CONTROL_CHAR_RE.test(value)
      : SINGLE_LINE_CONTROL_RE.test(value);
  if (hasControl) {
    missing.push(missingEntry(field, 'must not contain control characters', hint));
    return null;
  }
  if (pattern && !pattern.test(value)) {
    missing.push(missingEntry(field, patternWhy ?? 'has an invalid format', hint));
    return null;
  }
  return trim ? value.trim() : value;
}

export function optionalText(errors, value, field, options) {
  const { max, hint, singleLine = true, multiline = false, minLength = 1, pattern, patternWhy } = options;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (minLength > 0 && value.trim() === '') {
    errors.push(errorEntry(field, 'INVALID_CONTENT', 'must not be blank', hint));
    return null;
  }
  if (value.length > max) {
    errors.push(errorEntry(field, 'INVALID_LENGTH', `must be at most ${max} characters`, hint));
    return null;
  }
  const hasControl = singleLine
    ? SINGLE_LINE_CONTROL_RE.test(value)
    : multiline
      ? CONTROL_CHAR_RE.test(value)
      : SINGLE_LINE_CONTROL_RE.test(value);
  if (hasControl) {
    errors.push(errorEntry(field, 'INVALID_CONTENT', 'must not contain control characters', hint));
    return null;
  }
  if (pattern && !pattern.test(value)) {
    errors.push(errorEntry(field, 'INVALID_CONTENT', patternWhy ?? 'has an invalid format', hint));
    return null;
  }
  return value.trim();
}

export function optionalStringList(errors, value, field, options) {
  const { maxItems, maxItem, hint } = options;
  if (!Array.isArray(value)) {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be an array of strings', hint));
    return [];
  }
  checkSparseArray(errors, value, field);
  if (value.length > maxItems) {
    errors.push(errorEntry(field, 'INVALID_LENGTH', `must contain at most ${maxItems} items`, hint));
  }
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) continue;
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      errors.push(errorEntry(itemField, 'INVALID_TYPE', 'must be a string', hint));
    } else if (item.trim() === '') {
      errors.push(errorEntry(itemField, 'INVALID_CONTENT', 'must not be blank', hint));
    } else if (item.length > maxItem) {
      errors.push(errorEntry(itemField, 'INVALID_LENGTH', `must be at most ${maxItem} characters`, hint));
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      errors.push(errorEntry(itemField, 'INVALID_CONTENT', 'must not contain control characters', hint));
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
    missing.push(missingEntry(field, `must contain at most ${maxItems} items`, hint));
    return [];
  }
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) continue;
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      missing.push(missingEntry(itemField, 'must be a string', hint));
    } else if (item.trim() === '') {
      missing.push(missingEntry(itemField, 'must not be blank', hint));
    } else if (item.length > maxItem) {
      missing.push(missingEntry(itemField, `must be at most ${maxItem} characters`, hint));
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      missing.push(missingEntry(itemField, 'must not contain control characters', hint));
    } else {
      normalized.push(item.trim());
    }
  }
  return normalized;
}

/**
 * @param {Record<string, any>} input
 * @param {object[]} missing
 * @param {{ exampleBot?: string, checkOwnProperty?: boolean, code?: string }} [options]
 * @returns {string | null}
 */
export function validateSourceBot(
  input,
  missing,
  { exampleBot = 'ops-lead', checkOwnProperty = true, code = undefined } = {},
) {
  const hasSourceBot = checkOwnProperty ? Object.hasOwn(input, 'source_bot') : input.source_bot !== undefined;
  const raw = hasSourceBot ? input.source_bot : input.source_agent;
  const field = hasSourceBot ? 'source_bot' : 'source_agent';
  if (raw === undefined || raw === null) {
    missing.push(
      missingEntry(
        'source_bot',
        'is required',
        'Provide source_bot (or the source_agent alias) identifying the producing bot/agent.',
        code,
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
        code,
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
        code,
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
        code,
      ),
    );
    return null;
  }
  if (SINGLE_LINE_CONTROL_RE.test(raw)) {
    missing.push(missingEntry(field, 'must not contain control characters', 'Use a plain bot/agent identifier.', code));
    return null;
  }
  return raw.trim();
}

export function sanitizeDiagnostics(result, secrets, { redactTemplate = false } = {}) {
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
    headerTemplate = undefined,
    folded = undefined,
  },
) {
  const header = {
    title: {
      tag: 'plain_text',
      content: truncateText(`[${titlePrefix} · ${request.source_bot}] ${request.title}`, 200),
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
    ...(folded !== undefined ? { folded } : {}),
  });
  return {
    schema: '2.0',
    config,
    header,
    body: { elements: rendered.elements },
  };
}

export function compileError(templateName, secrets, why, code = 'COMPILE_ERROR', field = '$', options = {}) {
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
          options.hint ?? 'Fix template input so it compiles within the safe semantic blocks limits.',
        ),
      ],
    },
    secrets,
    options,
  );
}

export function safeTechIdentifier(secrets, seeds, pattern, maxLength, prefix) {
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
  if (typeof value === 'string' && value.trim() !== '' && value.length <= max && !CONTROL_CHAR_RE.test(value)) {
    return;
  }
  const safe = safeText(secrets, candidates);
  if (safe) container[field] = safe.slice(0, max);
  else if (typeof value === 'string') container[field] = value.slice(0, max);
}

export function ensureTechOptionalText(container, field, max, secrets) {
  if (container[field] === undefined) return;
  const value = container[field];
  if (typeof value === 'string' && value.trim() !== '' && value.length <= max && !SINGLE_LINE_CONTROL_RE.test(value)) {
    return;
  }
  const safe = safeText(secrets, ['Sanitized detail.', 'Safe detail.', 'Details omitted.']);
  if (safe) container[field] = safe.slice(0, max);
  else delete container[field];
}

export function repairTechStringList(container, field, maxItems, maxItem, secrets, fallbackText) {
  let list = container[field];
  if (!Array.isArray(list) || list.length === 0) {
    list = [safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.'];
  }
  const repaired = [];
  for (let index = 0; index < list.length && repaired.length < maxItems; index += 1) {
    const item = list[index];
    if (
      typeof item === 'string' &&
      item.trim() !== '' &&
      item.length <= maxItem &&
      !SINGLE_LINE_CONTROL_RE.test(item)
    ) {
      repaired.push(item);
    } else {
      const safe = safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.';
      repaired.push(safe.slice(0, maxItem));
    }
  }
  if (repaired.length === 0) {
    const safe = safeText(secrets, [fallbackText, 'Safe detail.']) ?? 'Safe detail.';
    repaired.push(safe.slice(0, maxItem));
  }
  container[field] = repaired;
}

/**
 * @param {any} decision
 * @param {object[]} missing
 * @param {object[]} errors
 * @param {{ templateName?: string, exampleId?: string }} [options]
 */
export function validateDecision(decision, missing, errors, { templateName = 'template', exampleId = 'DEC-001' } = {}) {
  const nestedHint = 'Provide decision: { id, title, revision?, url? }.';
  if (decision === undefined || decision === null) {
    missing.push(missingEntry('decision', 'is required', nestedHint));
    missing.push(missingEntry('decision.id', 'is required', 'Provide decision.id.'));
    missing.push(missingEntry('decision.title', 'is required', 'Provide decision.title.'));
    return null;
  }
  if (!isPlainObject(decision)) {
    missing.push(missingEntry('decision', 'must be a plain object', nestedHint));
    missing.push(missingEntry('decision.id', 'is required', 'Provide decision.id.'));
    missing.push(missingEntry('decision.title', 'is required', 'Provide decision.title.'));
    return null;
  }
  for (const key of Object.keys(decision)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!DECISION_FIELDS.includes(key)) {
      errors.push(errorEntry('decision', 'UNKNOWN_FIELD', `is not part of ${templateName}.decision`, DECISION_HINT));
    }
  }

  const id = requiredText(missing, decision.id, 'decision.id', {
    max: MAX_DECISION_ID,
    pattern: DECISION_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: `Provide decision.id as a stable decision identifier, e.g. "${exampleId}".`,
  });
  const title = requiredText(missing, decision.title, 'decision.title', {
    max: MAX_DECISION_TITLE,
    hint: 'Provide a concise decision title (max 300 chars).',
  });

  let revision;
  if (decision.revision !== undefined) {
    revision = optionalText(errors, decision.revision, 'decision.revision', {
      max: MAX_DECISION_REVISION,
      pattern: DECISION_ID_RE,
      patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
      hint: 'Provide decision.revision as a short revision identifier (max 128 chars).',
    });
  }

  let url;
  if (decision.url !== undefined) {
    if (typeof decision.url !== 'string') {
      errors.push(
        errorEntry('decision.url', 'INVALID_TYPE', 'must be a string', 'Provide decision.url as an http(s) URL.'),
      );
    } else if (!isHttpUrl(decision.url)) {
      errors.push(
        errorEntry(
          'decision.url',
          'INVALID_URL',
          'must be an http(s) URL',
          'Provide decision.url as a full http(s) URL (max 2000 chars).',
        ),
      );
    } else {
      url = decision.url.trim();
    }
  }

  if (id === null || title === null) return null;
  const normalized = { id, title };
  if (revision !== null && revision !== undefined) normalized.revision = revision;
  if (url !== undefined) normalized.url = url;
  return normalized;
}

/**
 * @param {object[]} blocks
 * @param {{ evidenceMarkdown?: string | null, request?: { images?: any[], tables?: any[] } | null, chunkLimit?: number }} [options]
 */
export function appendTrailingBlocks(
  blocks,
  { evidenceMarkdown = null, request = null, chunkLimit = DEFAULT_BLOCK_MARKDOWN_CHUNK } = {},
) {
  if (evidenceMarkdown !== null && evidenceMarkdown !== undefined) {
    const chunks = chunkMarkdown(evidenceMarkdown, chunkLimit);
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'collapsible',
        title: chunks.length === 1 ? '查看完整证据' : `查看完整证据 (${index + 1}/${chunks.length})`,
        expanded: false,
        markdown,
      });
    });
  }

  if (Array.isArray(request?.images)) {
    for (const image of request.images) {
      const block = { type: 'image', img_key: image.img_key };
      if (image.alt !== undefined) block.alt = image.alt;
      blocks.push(block);
    }
  }

  if (Array.isArray(request?.tables)) {
    for (const table of request.tables) {
      blocks.push({ type: 'table', table });
    }
  }

  return blocks;
}

/**
 * @param {readonly string[]} secrets
 * @param {Set<string>} used
 * @param {number} index
 * @param {{ seedPrefixes?: readonly string[], fallbackPrefix?: string, maxLength?: number }} [options]
 */
export function safeUniqueOptionName(
  secrets,
  used,
  index,
  { seedPrefixes = ['Option'], fallbackPrefix = 'Option', maxLength = 120 } = {},
) {
  const letter = String.fromCharCode(65 + (index % 26));
  const seeds = seedPrefixes.map((prefix) => `${prefix} ${letter}`);
  for (const seed of seeds) {
    if (
      seed.trim() !== '' &&
      seed.length <= maxLength &&
      !SINGLE_LINE_CONTROL_RE.test(seed) &&
      !used.has(seed.trim()) &&
      pickCandidate([seed], secrets, { maxLength }) !== null
    ) {
      return seed.trim();
    }
  }
  const generated =
    generateCandidate(
      {
        alphabet: 'abcdefghijklmnopqrstuvwxyz',
        length: Math.min(16, maxLength),
        minLength: 1,
        maxLength,
      },
      secrets,
    ) ?? `${fallbackPrefix}${index + 1}`;
  let candidate = generated;
  let suffix = 1;
  while (used.has(candidate) && candidate.length < maxLength) {
    candidate = `${generated.slice(0, maxLength - String(suffix).length)}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * @param {readonly any[]} items
 * @param {{ title?: string, includeCost?: boolean }} [options]
 */
export function buildComparisonTable(items, { title = '方案对比', includeCost = false } = {}) {
  const hasSummary = items.some((item) => item.summary !== undefined);
  const hasRiskCol = includeCost
    ? items.some((item) => item.risk !== undefined || item.cost !== undefined)
    : items.some((item) => item.risk !== undefined);
  const columns = [{ name: 'option', display_name: '方案' }];
  if (hasSummary) columns.push({ name: 'summary', display_name: '概述' });
  columns.push({ name: 'pros', display_name: '优点' }, { name: 'cons', display_name: '缺点' });
  if (hasRiskCol) {
    columns.push(
      includeCost ? { name: 'risk_cost', display_name: '风险 / 成本' } : { name: 'risk', display_name: '风险' },
    );
  }
  const rows = items.map((item) => {
    const row = {
      option: item.name,
      pros: item.pros.map((entry) => `- ${entry}`).join('\n'),
      cons: item.cons.map((entry) => `- ${entry}`).join('\n'),
    };
    if (hasSummary) row.summary = item.summary ?? '';
    if (hasRiskCol) {
      if (includeCost) {
        const lines = [];
        if (item.risk !== undefined) lines.push(`风险：${item.risk}`);
        if (item.cost !== undefined) lines.push(`成本：${item.cost}`);
        row.risk_cost = lines.join('\n');
      } else {
        row.risk = item.risk ?? '';
      }
    }
    return row;
  });
  return {
    title,
    columns,
    rows,
  };
}
