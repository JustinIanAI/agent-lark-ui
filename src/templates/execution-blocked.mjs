/**
 * `execution-blocked` — Built-in PRD v2 §10.4 high-frequency engineering
 * operations template.
 *
 * Validates blocking evidence with self-healing missing/error envelopes,
 * compiles deterministic safe semantic blocks and a Card 2.0 with an
 * unblock-options comparison table, and normalizes an `agent_hitl_v1`
 * DecisionRequest. All strings use the shared domain-separated sanitizer.
 */

import {
  MAX_BLOCK_MARKDOWN,
  MAX_BLOCKS,
  validateBlocks,
} from '../blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks, sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import {
  HITL_PROTOCOL,
  validateDecisionRequest,
} from '../hitl-protocol.mjs';
import {
  generateCandidate,
  isSafeHttpUrlValue,
  pickCandidate,
  pickSafeUrl,
  safeText,
} from './example-safe.mjs';
import { TemplateValidationError } from './pr-review.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
  sanitizeTemplateUrl,
} from './sanitize.mjs';

export const EXECUTION_BLOCKED_TEMPLATE = 'execution-blocked';
export const EXECUTION_BLOCKED_SCHEMA_VERSION = '1.0';

export const DEFAULT_EXECUTION_BLOCKED_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'retry_execution',
    label: '🔁 重试执行',
    style: 'primary',
  }),
  Object.freeze({
    id: 'switch_approach',
    label: '🔀 更换方案',
    style: 'default',
  }),
  Object.freeze({
    id: 'escalate_manual',
    label: '📞 转人工处理',
    style: 'danger',
  }),
  Object.freeze({
    id: 'abort_operation',
    label: '⏹️ 终止当前操作',
    style: 'default',
  }),
]);

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_MARKDOWN_URL_RE = /[\s()[\]<>`\\]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCK_MARKDOWN_CHUNK = MAX_BLOCK_MARKDOWN - 256;

const MAX_REQUEST_ID = 128;
const MAX_SOURCE_BOT = 64;
const MAX_DECISION_ID = 128;
const MAX_DECISION_TITLE = 300;
const MAX_DECISION_REVISION = 128;
const MAX_URL = 2000;
const MAX_BLOCKER_SUMMARY = 4000;
const MAX_BLOCKED_STAGE = 300;
const MAX_ROOT_CAUSE = 4000;
const MAX_IMPACT = 2000;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM = 1000;
const MAX_OPTIONS = 8;
const MIN_OPTIONS = 2;
const MAX_OPTION_NAME = 120;
const MAX_OPTION_ITEMS = 10;
const MAX_OPTION_ITEM = 500;
const MAX_OPTION_SUMMARY = 1000;
const MAX_OPTION_RISK = 500;
const MAX_RECOMMENDED_OPTION = 120;
const MAX_REVERSIBILITY = 2000;
const MAX_EVIDENCE = 20_000;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;
const MAX_TABLE_CELL_CHARS = 10_000;

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'decision',
  'blocker_summary',
  'blocked_stage',
  'root_cause',
  'impact',
  'attempted_steps',
  'unblock_options',
  'recommended_option',
  'reversibility',
  'constraints',
  'risks',
  'evidence_markdown',
  'images',
  'tables',
  'options',
  'urgency',
  'expires_at',
  'allow_input',
]);
const DECISION_FIELDS = Object.freeze(['id', 'title', 'revision', 'url']);
const UNBLOCK_OPTION_FIELDS = Object.freeze([
  'name',
  'pros',
  'cons',
  'summary',
  'risk',
]);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const UNBLOCK_OPTION_HINT = `Allowed unblock_options fields: ${UNBLOCK_OPTION_FIELDS.join(', ')}.`;

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function missingEntry(field, why, hint) {
  return { field, why, hint };
}

function errorEntry(field, code, why, hint) {
  return { field, code, why, hint };
}

function contextSecrets(context) {
  if (
    typeof context !== 'object' ||
    context === null ||
    !Object.prototype.hasOwnProperty.call(context, 'secrets')
  ) {
    return [];
  }
  return normalizeTemplateSecrets(context.secrets);
}

function truncateText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function chunkMarkdown(text, limit) {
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

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (
    value.trim() === '' ||
    value.trim() !== value ||
    value.length > MAX_URL ||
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

function sanitizeInputValue(value, secrets) {
  if (typeof value === 'string') {
    return sanitizeTemplateText(value, secrets);
  }
  if (Array.isArray(value)) {
    const cloned = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (Object.prototype.hasOwnProperty.call(value, index)) {
        cloned[index] = sanitizeInputValue(value[index], secrets);
      }
    }
    return cloned;
  }
  if (isPlainObject(value)) {
    const cloned = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(cloned, key, {
        value: sanitizeInputValue(value[key], secrets),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return cloned;
  }
  return value;
}

function normalizeMultiline(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function sanitizeInput(rawInput, secrets) {
  if (!isPlainObject(rawInput)) return rawInput;
  const input = sanitizeInputValue(rawInput, secrets);
  if (isPlainObject(input.decision) && typeof rawInput.decision?.url === 'string') {
    input.decision.url = sanitizeTemplateUrl(rawInput.decision.url, secrets);
  }
  for (const field of [
    'blocker_summary',
    'root_cause',
    'impact',
    'reversibility',
    'evidence_markdown',
  ]) {
    if (typeof input[field] === 'string') {
      input[field] = normalizeMultiline(input[field]);
    }
  }
  return input;
}

function scanForbiddenKeys(value, path, errors, seen = new WeakSet()) {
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
    scanForbiddenKeys(value[key], path === '$' ? key : `${path}.${key}`, errors, seen);
  }
}

function checkSparseArray(errors, value, field) {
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

function protocolHint(field) {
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
      return 'Use a boolean; true opts into the remark form on desktop.';
    default:
      return `Fix the field to satisfy ${HITL_PROTOCOL}.`;
  }
}

function requiredText(missing, value, field, options) {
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

function optionalText(errors, value, field, options) {
  const {
    max,
    hint,
    singleLine = true,
    multiline = false,
    pattern,
    patternWhy,
  } = options;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (value.trim() === '') {
    errors.push(errorEntry(field, 'INVALID_CONTENT', 'must not be blank', hint));
    return null;
  }
  if (value.length > max) {
    errors.push(
      errorEntry(field, 'INVALID_LENGTH', `must be at most ${max} characters`, hint),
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
      errorEntry(field, 'INVALID_CONTENT', 'must not contain control characters', hint),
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

function optionalStringList(errors, value, field, options) {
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
  checkSparseArray(errors, value, field);
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) continue;
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      errors.push(errorEntry(itemField, 'INVALID_TYPE', 'must be a string', hint));
    } else if (item.trim() === '') {
      errors.push(errorEntry(itemField, 'INVALID_CONTENT', 'must not be blank', hint));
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

function requiredStringList(missing, errors, value, field, options) {
  const { maxItems, maxItem, hint } = options;
  if (!Array.isArray(value)) {
    missing.push(missingEntry(field, 'must be an array', hint));
    return [];
  }
  checkSparseArray(errors, value, field);
  if (value.length > maxItems) {
    missing.push(
      missingEntry(
        field,
        `must contain at most ${maxItems} items`,
        hint,
      ),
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
        missingEntry(
          itemField,
          `must be at most ${maxItem} characters`,
          hint,
        ),
      );
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      missing.push(
        missingEntry(
          itemField,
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

function validateSourceBot(input, missing) {
  const hasOwnSourceBot = Object.prototype.hasOwnProperty.call(
    input,
    'source_bot',
  );
  const raw = hasOwnSourceBot ? input.source_bot : input.source_agent;
  const field = hasOwnSourceBot ? 'source_bot' : 'source_agent';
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
        'Use a short bot/agent identifier such as "deploy-bot".',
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

function validateDecision(decision, missing, errors) {
  const nestedHint = 'Provide decision: { id, title, revision?, url? }.';
  if (decision === undefined || decision === null) {
    missing.push(missingEntry('decision', 'is required', nestedHint));
    missing.push(
      missingEntry('decision.id', 'is required', 'Provide decision.id.'),
    );
    missing.push(
      missingEntry('decision.title', 'is required', 'Provide decision.title.'),
    );
    return null;
  }
  if (!isPlainObject(decision)) {
    missing.push(missingEntry('decision', 'must be a plain object', nestedHint));
    missing.push(
      missingEntry('decision.id', 'is required', 'Provide decision.id.'),
    );
    missing.push(
      missingEntry('decision.title', 'is required', 'Provide decision.title.'),
    );
    return null;
  }
  for (const key of Object.keys(decision)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!DECISION_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          'decision',
          'UNKNOWN_FIELD',
          'is not part of execution-blocked.decision',
          DECISION_HINT,
        ),
      );
    }
  }

  const id = requiredText(missing, decision.id, 'decision.id', {
    max: MAX_DECISION_ID,
    pattern: REQUEST_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: 'Provide decision.id as a stable decision identifier, e.g. "EB-001".',
  });
  const title = requiredText(missing, decision.title, 'decision.title', {
    max: MAX_DECISION_TITLE,
    hint: 'Provide a concise decision title (max 300 chars).',
  });

  let revision;
  if (decision.revision !== undefined) {
    revision = optionalText(errors, decision.revision, 'decision.revision', {
      max: MAX_DECISION_REVISION,
      pattern: REQUEST_ID_RE,
      patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
      hint: 'Provide decision.revision as a short revision identifier (max 128 chars).',
    });
  }

  let url;
  if (decision.url !== undefined) {
    if (typeof decision.url !== 'string') {
      errors.push(
        errorEntry(
          'decision.url',
          'INVALID_TYPE',
          'must be a string',
          'Provide decision.url as an http(s) URL.',
        ),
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

function validateUnblockOptionItems(value, field, label, missing, errors) {
  const hint = `Provide unblock_options[].${label} as 1-10 concise strings (each <= 500 chars).`;
  if (value === undefined || value === null) {
    missing.push(missingEntry(field, 'is required', hint));
    return null;
  }
  if (!Array.isArray(value)) {
    missing.push(
      missingEntry(field, 'must be an array of strings', hint),
    );
    return null;
  }
  if (value.length === 0) {
    missing.push(
      missingEntry(field, 'must contain at least one item', hint),
    );
    return null;
  }
  checkSparseArray(errors, value, field);
  if (value.length > MAX_OPTION_ITEMS) {
    errors.push(
      errorEntry(
        field,
        'INVALID_LENGTH',
        `must contain at most ${MAX_OPTION_ITEMS} items`,
        hint,
      ),
    );
  }
  const normalized = [];
  let valid = true;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      valid = false;
      continue;
    }
    const item = value[index];
    const itemField = `${field}[${index}]`;
    if (typeof item !== 'string') {
      errors.push(errorEntry(itemField, 'INVALID_TYPE', 'must be a string', hint));
      valid = false;
    } else if (item.trim() === '') {
      errors.push(
        errorEntry(itemField, 'INVALID_CONTENT', 'must not be blank', hint),
      );
      valid = false;
    } else if (item.length > MAX_OPTION_ITEM) {
      errors.push(
        errorEntry(
          itemField,
          'INVALID_LENGTH',
          `must be at most ${MAX_OPTION_ITEM} characters`,
          hint,
        ),
      );
      valid = false;
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      errors.push(
        errorEntry(
          itemField,
          'INVALID_CONTENT',
          'must not contain control characters',
          hint,
        ),
      );
      valid = false;
    } else {
      normalized.push(item.trim());
    }
  }
  return valid ? normalized : null;
}

function validateUnblockOptions(options, missing, errors) {
  const hint =
    'Provide unblock_options as an array of 2-8 objects: { name, pros, cons, summary?, risk? } with a unique name and a recommended_option matching one of them.';
  if (options === undefined || options === null) {
    missing.push(missingEntry('unblock_options', 'is required', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  if (!Array.isArray(options)) {
    missing.push(missingEntry('unblock_options', 'must be an array', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  checkSparseArray(errors, options, 'unblock_options');
  if (
    options.length < MIN_OPTIONS ||
    options.length > MAX_OPTIONS
  ) {
    missing.push(
      missingEntry(
        'unblock_options',
        `must contain ${MIN_OPTIONS}-${MAX_OPTIONS} options`,
        hint,
      ),
    );
    return { list: [], names: [], namesComplete: false, structural: false };
  }

  const list = [];
  const names = [];
  const seenNames = new Set();
  let namesComplete = true;

  for (let index = 0; index < options.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(options, index)) {
      namesComplete = false;
      continue;
    }
    const prefix = `unblock_options[${index}]`;
    const option = options[index];
    if (!isPlainObject(option)) {
      errors.push(
        errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint),
      );
      namesComplete = false;
      continue;
    }
    for (const key of Object.keys(option)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!UNBLOCK_OPTION_FIELDS.includes(key)) {
        errors.push(
          errorEntry(
            prefix,
            'UNKNOWN_FIELD',
            'is not part of an execution-blocked unblock option',
            UNBLOCK_OPTION_HINT,
          ),
        );
      }
    }

    let name = null;
    if (option.name === undefined || option.name === null) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'is required',
          'Provide unblock_options[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (typeof option.name !== 'string') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must be a string',
          'Provide unblock_options[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (option.name.trim() === '') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not be blank',
          'Provide unblock_options[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (option.name.length > MAX_OPTION_NAME) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          `must be at most ${MAX_OPTION_NAME} characters`,
          'Shorten the unblock option name.',
        ),
      );
      namesComplete = false;
    } else if (SINGLE_LINE_CONTROL_RE.test(option.name)) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not contain control characters',
          'Use a plain single-line unblock option name.',
        ),
      );
      namesComplete = false;
    } else {
      name = option.name.trim();
      if (seenNames.has(name)) {
        errors.push(
          errorEntry(
            `${prefix}.name`,
            'DUPLICATE_ALTERNATIVE_NAME',
            'unblock option names must be unique',
            'Give each unblock option a unique name.',
          ),
        );
      } else {
        seenNames.add(name);
      }
    }

    const pros = validateUnblockOptionItems(
      option.pros,
      `${prefix}.pros`,
      'pros',
      missing,
      errors,
    );
    const cons = validateUnblockOptionItems(
      option.cons,
      `${prefix}.cons`,
      'cons',
      missing,
      errors,
    );

    let summary;
    if (option.summary !== undefined) {
      summary = optionalText(errors, option.summary, `${prefix}.summary`, {
        max: MAX_OPTION_SUMMARY,
        hint: 'Provide a concise option summary (max 1000 chars, single line).',
      });
    }
    let risk;
    if (option.risk !== undefined) {
      risk = optionalText(errors, option.risk, `${prefix}.risk`, {
        max: MAX_OPTION_RISK,
        hint: 'Provide a concise risk summary (max 500 chars, single line).',
      });
    }

    if (name !== null) names.push(name);
    if (name !== null && pros !== null && cons !== null) {
      const entry = { name, pros, cons };
      if (summary !== null && summary !== undefined) entry.summary = summary;
      if (risk !== null && risk !== undefined) entry.risk = risk;
      list.push(entry);
      const prosCell = pros.map((item) => `- ${item}`).join('\n');
      const consCell = cons.map((item) => `- ${item}`).join('\n');
      if (prosCell.length + consCell.length > MAX_TABLE_CELL_CHARS) {
        errors.push(
          errorEntry(
            'unblock_options',
            'INVALID_LENGTH',
            'comparison table cells exceed safe table limits',
            'Shorten unblock_options[].pros/cons values so the comparison table fits TableSpec limits.',
          ),
        );
      }
    }
  }

  return { list, names, namesComplete, structural: true };
}

function validateInternal(rawInput, secrets = []) {
  const missing = [];
  const errors = [];

  if (isPlainObject(rawInput)) {
    scanForbiddenKeys(rawInput, '$', errors);
  }
  const input = sanitizeInput(rawInput, secrets);

  if (!isPlainObject(input)) {
    const hint =
      'Provide a JSON object with request_id, source_bot (or source_agent), decision, blocker_summary, blocked_stage, root_cause, impact, attempted_steps, unblock_options and recommended_option.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: EXECUTION_BLOCKED_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('decision', 'template input must be a plain object', hint),
        missingEntry('blocker_summary', 'template input must be a plain object', hint),
        missingEntry('blocked_stage', 'template input must be a plain object', hint),
        missingEntry('root_cause', 'template input must be a plain object', hint),
        missingEntry('impact', 'template input must be a plain object', hint),
        missingEntry('attempted_steps', 'template input must be a plain object', hint),
        missingEntry('unblock_options', 'template input must be a plain object', hint),
        missingEntry('recommended_option', 'template input must be a plain object', hint),
      ],
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  for (const key of Object.keys(input)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!TOP_LEVEL_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          '$',
          'UNKNOWN_FIELD',
          'is not part of execution-blocked',
          TOP_LEVEL_HINT,
        ),
      );
    }
  }

  let requestId = null;
  if (input.request_id === undefined || input.request_id === null) {
    missing.push(
      missingEntry(
        'request_id',
        'is required',
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_execution_blocked_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_execution_blocked_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_execution_blocked_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_execution_blocked_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_execution_blocked_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_execution_blocked_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const decision = validateDecision(input.decision, missing, errors);

  const blockerSummary = requiredText(
    missing,
    input.blocker_summary,
    'blocker_summary',
    {
      max: MAX_BLOCKER_SUMMARY,
      singleLine: false,
      multiline: true,
      hint: 'Summarize the blocking problem and context (max 4000 chars).',
    },
  );

  const blockedStage = requiredText(missing, input.blocked_stage, 'blocked_stage', {
    max: MAX_BLOCKED_STAGE,
    hint: 'Name the blocked task/stage (max 300 chars, single line).',
  });

  const rootCause = requiredText(missing, input.root_cause, 'root_cause', {
    max: MAX_ROOT_CAUSE,
    singleLine: false,
    multiline: true,
    hint: 'Describe the root cause / error evidence (max 4000 chars).',
  });

  const impact = requiredText(missing, input.impact, 'impact', {
    max: MAX_IMPACT,
    singleLine: false,
    multiline: true,
    hint: 'Describe blast radius, timeout risk and affected scope (max 2000 chars).',
  });

  const attemptedStepsHint =
    'Provide attempted_steps as up to 20 concise single-line strings (each <= 1000 chars) describing recovery steps already tried.';
  let attemptedSteps = [];
  if (input.attempted_steps === undefined || input.attempted_steps === null) {
    missing.push(
      missingEntry('attempted_steps', 'is required', attemptedStepsHint),
    );
  } else if (!Array.isArray(input.attempted_steps)) {
    // Required array: wrong type is required evidence missing per frozen contract.
    missing.push(
      missingEntry('attempted_steps', 'must be an array', attemptedStepsHint),
    );
  } else {
    attemptedSteps = requiredStringList(
      missing,
      errors,
      input.attempted_steps,
      'attempted_steps',
      {
        maxItems: MAX_LIST_ITEMS,
        maxItem: MAX_LIST_ITEM,
        hint: attemptedStepsHint,
      },
    );
    if (
      input.attempted_steps !== undefined &&
      input.attempted_steps !== null &&
      attemptedSteps.length === 0 &&
      Array.isArray(input.attempted_steps) &&
      input.attempted_steps.length > 0
    ) {
      // every item invalid: keep missing entries pushed by requiredStringList
    }
  }

  const optionResult = validateUnblockOptions(
    input.unblock_options,
    missing,
    errors,
  );

  const recommendedHint =
    'Set recommended_option to one of the 2-8 unblock option names.';
  let recommendedOption = null;
  if (
    input.recommended_option === undefined ||
    input.recommended_option === null ||
    typeof input.recommended_option !== 'string' ||
    input.recommended_option.trim() === '' ||
    input.recommended_option.length > MAX_OPTION_NAME ||
    SINGLE_LINE_CONTROL_RE.test(input.recommended_option)
  ) {
    missing.push(
      missingEntry(
        'recommended_option',
        'must exactly match one unblock_options[].name',
        recommendedHint,
      ),
    );
  } else {
    const candidate = input.recommended_option.trim();
    if (
      optionResult.structural &&
      optionResult.namesComplete &&
      !optionResult.names.includes(candidate)
    ) {
      missing.push(
        missingEntry(
          'recommended_option',
          'must exactly match one unblock_options[].name',
          recommendedHint,
        ),
      );
    } else {
      recommendedOption = candidate;
    }
  }

  const reversibilityHint =
    'Describe reversibility and migration implications (max 2000 chars).';
  let reversibility = null;
  if (input.reversibility !== undefined) {
    reversibility = optionalText(
      errors,
      input.reversibility,
      'reversibility',
      {
        max: MAX_REVERSIBILITY,
        singleLine: false,
        multiline: true,
        hint: reversibilityHint,
      },
    );
  }

  let constraints = [];
  if (input.constraints !== undefined) {
    constraints = optionalStringList(errors, input.constraints, 'constraints', {
      maxItems: MAX_LIST_ITEMS,
      maxItem: MAX_LIST_ITEM,
      hint: 'Provide up to 20 concise constraint strings (each <= 1000 chars).',
    });
  }

  let risks = [];
  if (input.risks !== undefined) {
    risks = optionalStringList(errors, input.risks, 'risks', {
      maxItems: MAX_LIST_ITEMS,
      maxItem: MAX_LIST_ITEM,
      hint: 'Provide up to 20 concise risk strings (each <= 1000 chars).',
    });
  }

  let evidenceMarkdown = null;
  if (input.evidence_markdown !== undefined) {
    evidenceMarkdown = optionalText(
      errors,
      input.evidence_markdown,
      'evidence_markdown',
      {
        max: MAX_EVIDENCE,
        singleLine: false,
        multiline: true,
        hint: 'Provide markdown evidence (max 20000 chars).',
      },
    );
  }

  for (const field of ['images', 'tables', 'options']) {
    checkSparseArray(errors, input[field], field);
    if (input[field] === null) {
      errors.push(
        errorEntry(field, 'INVALID_TYPE', 'must be an array', protocolHint(field)),
      );
    } else if (input[field] !== undefined && !Array.isArray(input[field])) {
      errors.push(
        errorEntry(field, 'INVALID_TYPE', 'must be an array', protocolHint(field)),
      );
    } else if (field === 'images' && input[field]?.length > MAX_IMAGES) {
      errors.push(
        errorEntry(
          field,
          'INVALID_LENGTH',
          'must contain at most 5 items',
          protocolHint('images'),
        ),
      );
    } else if (field === 'tables' && input[field]?.length > MAX_TABLES) {
      errors.push(
        errorEntry(
          field,
          'INVALID_LENGTH',
          'must contain at most 3 items',
          protocolHint('tables'),
        ),
      );
    }
  }

  const probe = {
    request_id: requestId ?? 'req_execution_blocked_probe',
    source_bot: sourceBot ?? 'exec-probe',
    kind: 'approval',
    title: 'probe',
    summary: 'probe',
    allow_input:
      typeof input.allow_input === 'boolean' ? input.allow_input : false,
  };
  if (input.options !== undefined && input.options !== null) {
    probe.options = input.options;
  }
  if (input.images !== undefined && input.images !== null) {
    probe.images = input.images;
  }
  if (input.tables !== undefined && input.tables !== null) {
    probe.tables = input.tables;
  }
  if (input.goal_id !== undefined) probe.goal_id = input.goal_id;
  if (input.item_id !== undefined) probe.item_id = input.item_id;
  if (input.urgency !== undefined) probe.urgency = input.urgency;
  if (input.expires_at !== undefined) probe.expires_at = input.expires_at;
  if (input.allow_input !== undefined) probe.allow_input = input.allow_input;

  const probeResult = validateDecisionRequest(probe);
  if (!probeResult.ok) {
    for (const entry of probeResult.errors) {
      const diagnostic = sanitizeProtocolDiagnostic(entry);
      const topField =
        diagnostic.field === '$'
          ? '$'
          : diagnostic.field.split('.')[0].split('[')[0];
      errors.push(
        errorEntry(
          diagnostic.field,
          diagnostic.code,
          diagnostic.why,
          protocolHint(topField),
        ),
      );
    }
  }

  if (missing.length > 0) {
    const result = {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: EXECUTION_BLOCKED_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: EXECUTION_BLOCKED_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_EXECUTION_BLOCKED_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(`${decision.id}: ${decision.title}`, 200),
    summary: blockerSummary,
    subject_id: `execution-blocked:${decision.id}`,
    options,
    allow_input: input.allow_input !== undefined ? input.allow_input : false,
  };
  if (decision.revision !== undefined) {
    candidate.subject_revision = decision.revision;
  }
  if (input.goal_id !== undefined) candidate.goal_id = input.goal_id;
  if (input.item_id !== undefined) candidate.item_id = input.item_id;
  if (input.urgency !== undefined) candidate.urgency = input.urgency;
  if (input.expires_at !== undefined) candidate.expires_at = input.expires_at;
  if (input.images !== undefined) candidate.images = input.images;
  if (input.tables !== undefined) candidate.tables = input.tables;

  const protocolResult = validateDecisionRequest(candidate);
  if (!protocolResult.ok) {
    const protocolErrors = [];
    for (const entry of protocolResult.errors) {
      const diagnostic = sanitizeProtocolDiagnostic(entry);
      const topField =
        diagnostic.field === '$'
          ? '$'
          : diagnostic.field.split('.')[0].split('[')[0];
      protocolErrors.push(
        errorEntry(
          diagnostic.field,
          diagnostic.code,
          diagnostic.why,
          protocolHint(topField),
        ),
      );
    }
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: EXECUTION_BLOCKED_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      decision,
      blockerSummary,
      blockedStage,
      rootCause,
      impact,
      attemptedSteps,
      options: optionResult.list,
      recommendedOption,
      reversibility,
      constraints,
      risks,
      evidenceMarkdown,
      request: protocolResult.request,
    },
  };
}

function sanitizeDiagnostics(result, secrets) {
  if (!result || typeof result !== 'object') return result;
  if (typeof result.template === 'string') {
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

export function validateExecutionBlockedInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  const sanitized = sanitizeTemplatePayload(
    {
      ok: true,
      template: EXECUTION_BLOCKED_TEMPLATE,
      schema_version: EXECUTION_BLOCKED_SCHEMA_VERSION,
    },
    secrets,
  );
  return {
    ok: true,
    template: sanitized.template,
    schema_version: sanitized.schema_version,
  };
}

export function assertValidExecutionBlockedInput(input, context = {}) {
  const result = validateExecutionBlockedInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildComparisonTable(options) {
  const hasSummary = options.some((option) => option.summary !== undefined);
  const hasRisk = options.some((option) => option.risk !== undefined);
  const columns = [{ name: 'option', display_name: '方案' }];
  if (hasSummary) columns.push({ name: 'summary', display_name: '概述' });
  columns.push(
    { name: 'pros', display_name: '优点' },
    { name: 'cons', display_name: '缺点' },
  );
  if (hasRisk) columns.push({ name: 'risk', display_name: '风险' });
  const rows = options.map((option) => {
    const row = {
      option: option.name,
      pros: option.pros.map((item) => `- ${item}`).join('\n'),
      cons: option.cons.map((item) => `- ${item}`).join('\n'),
    };
    if (hasSummary) row.summary = option.summary ?? '';
    if (hasRisk) row.risk = option.risk ?? '';
    return row;
  });
  return {
    title: '解除阻塞方案对比',
    columns,
    rows,
  };
}

function buildBlocks(prepared) {
  const {
    decision,
    blockerSummary,
    blockedStage,
    rootCause,
    impact,
    attemptedSteps,
    options,
    recommendedOption,
    reversibility,
    constraints,
    risks,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const summaryLines = [
    `**Execution Blocked · ${decision.id}** — ${decision.title}`,
  ];
  const detailParts = [];
  if (decision.revision !== undefined) {
    detailParts.push(`\`${decision.revision}\``);
  }
  if (decision.url !== undefined) {
    detailParts.push(`[查看决策](${decision.url})`);
  }
  if (detailParts.length > 0) summaryLines.push(detailParts.join(' · '));
  summaryLines.push('', blockerSummary);
  blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

  blocks.push({
    type: 'callout',
    tone: 'warning',
    title: '阻塞环节',
    markdown: blockedStage,
  });

  blocks.push({
    type: 'callout',
    tone: 'danger',
    title: '根因与错误证据',
    markdown: rootCause,
  });

  blocks.push({
    type: 'callout',
    tone: 'warning',
    title: '影响与超时风险',
    markdown: impact,
  });

  if (attemptedSteps.length > 0) {
    const chunks = chunkMarkdown(
      attemptedSteps.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title:
          chunks.length === 1
            ? '已尝试的恢复步骤'
            : `已尝试的恢复步骤 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

  if (reversibility !== null) {
    let reversibilityMarkdown = reversibility;
    if (constraints.length > 0) {
      reversibilityMarkdown += `\n\n约束：\n${constraints
        .map((item) => `- ${item}`)
        .join('\n')}`;
    }
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '可逆性',
      markdown: reversibilityMarkdown,
    });
  }

  blocks.push({ type: 'table', table: buildComparisonTable(options) });

  if (risks.length > 0) {
    const chunks = chunkMarkdown(
      risks.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'warning',
        title:
          chunks.length === 1 ? '风险提示' : `风险提示 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

  if (evidenceMarkdown !== null) {
    const chunks = chunkMarkdown(evidenceMarkdown, BLOCK_MARKDOWN_CHUNK);
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'collapsible',
        title:
          chunks.length === 1
            ? '查看完整证据'
            : `查看完整证据 (${index + 1}/${chunks.length})`,
        expanded: false,
        markdown,
      });
    });
  }

  for (const image of request.images) {
    const block = { type: 'image', img_key: image.img_key };
    if (image.alt !== undefined) block.alt = image.alt;
    blocks.push(block);
  }

  for (const table of request.tables) {
    blocks.push({ type: 'table', table });
  }

  blocks.push({ type: 'actions', request });
  return blocks;
}

function buildCard(request, blocks, context = {}) {
  const {
    profile = FEISHU_CARD_V2_PROFILE,
    warnings = [],
    applyBudgetGuard = true,
  } = context;
  const header = {
      title: {
        tag: 'plain_text',
        content: truncateText(
          `[Execution Blocked · ${request.source_bot}] ${request.title}`,
          200,
        ),
      },
      template: headerTemplateFor(request),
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

function compileError(secrets, why, code = 'COMPILE_ERROR', field = '$') {
  return sanitizeDiagnostics(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: EXECUTION_BLOCKED_TEMPLATE,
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
  );
}

export function compileExecutionBlockedInput(input, context = {}) {
  const secrets = contextSecrets(context);
  try {
    const validated = validateInternal(input, secrets);
    if (!validated.ok) return sanitizeDiagnostics(validated, secrets);
    const { prepared } = validated;
    const blocks = buildBlocks(prepared);
    if (blocks.length > MAX_BLOCKS) {
      return compileError(
        secrets,
        `compiled card exceeds the maximum of ${MAX_BLOCKS} blocks`,
        'MAX_BLOCKS_EXCEEDED',
      );
    }
    const guardWarnings = [];
    const activeProfile =
      context.capabilityProfile === undefined
        ? context.profile === undefined
          ? FEISHU_CARD_V2_PROFILE
          : context.profile
        : context.capabilityProfile;
    let card;
    try {
      card = buildCard(prepared.request, blocks, {
        profile: activeProfile,
        warnings: guardWarnings,
      });
    } catch (error) {
      const isTableError =
        error?.name === 'TableSpecError' ||
        error?.name === 'BlocksValidationError' ||
        /table/i.test(error?.message ?? '');
      return compileError(
        secrets,
        isTableError
          ? 'comparison table exceeds safe TableSpec limits; shorten unblock option values'
          : error instanceof Error
            ? error.message
            : 'card rendering failed',
        error?.code ?? 'COMPILE_ERROR',
        isTableError ? 'unblock_options' : '$',
      );
    }
    const result = {
      ok: true,
      template: EXECUTION_BLOCKED_TEMPLATE,
      schema_version: EXECUTION_BLOCKED_SCHEMA_VERSION,
      request: prepared.request,
      blocks,
      elements: card.body.elements,
      card,
    };
    if (guardWarnings.length > 0) {
      result.warnings = sanitizeL4Warnings(guardWarnings);
    }
    const sanitized = sanitizeTemplatePayload(result, secrets);
    const blockCheck = validateBlocks(sanitized.blocks);
    if (!blockCheck.ok) {
      return compileError(
        secrets,
        'sanitized output exceeds safe semantic block bounds',
        'SANITIZED_BOUNDS_ERROR',
      );
    }
    const requestCheck = validateDecisionRequest(sanitized.request);
    if (!requestCheck.ok) {
      return compileError(
        secrets,
        'sanitized request exceeds agent_hitl_v1 bounds',
        'SANITIZED_BOUNDS_ERROR',
      );
    }
    if (
      !sanitized.card ||
      sanitized.card.schema !== '2.0' ||
      sanitized.card.header?.title?.content?.length > 200
    ) {
      return compileError(
        secrets,
        'sanitized card violates Card 2.0 bounds',
        'SANITIZED_BOUNDS_ERROR',
      );
    }
    return sanitized;
  } catch (error) {
    return compileError(
      secrets,
      error instanceof Error ? error.message : 'template compilation failed',
      error?.code ?? 'COMPILE_ERROR',
    );
  }
}

export const EXECUTION_BLOCKED_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/execution-blocked-v1.json',
  title: 'agent-lark-ui execution-blocked template input',
  description:
    'Execution Blocked approval template for PRD v2 §10.4 engineering operations. Required evidence: request_id, source_bot (or source_agent), decision { id, title, revision?, url? }, blocker_summary, blocked_stage, root_cause, impact, attempted_steps, unblock_options (2-8 with pros/cons) and recommended_option (exact option name). Defaults to approval buttons [retry_execution, switch_approach, escalate_manual, abort_operation] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: [
    'request_id',
    'decision',
    'blocker_summary',
    'blocked_stage',
    'root_cause',
    'impact',
    'attempted_steps',
    'unblock_options',
    'recommended_option',
  ],
  anyOf: [{ required: ['source_bot'] }, { required: ['source_agent'] }],
  properties: {
    request_id: {
      type: 'string',
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
    },
    source_bot: { type: 'string', minLength: 1, maxLength: 64 },
    source_agent: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: 'Alias for source_bot.',
    },
    goal_id: { type: ['string', 'null'] },
    item_id: { type: ['string', 'number', 'null'] },
    decision: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
        },
        title: { type: 'string', minLength: 1, maxLength: MAX_DECISION_TITLE },
        revision: {
          type: 'string',
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
        },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
      },
    },
    blocker_summary: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_BLOCKER_SUMMARY,
      description: 'Blocking problem summary; used as request.summary.',
    },
    blocked_stage: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_BLOCKED_STAGE,
    },
    root_cause: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ROOT_CAUSE,
    },
    impact: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_IMPACT,
    },
    attempted_steps: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
    },
    unblock_options: {
      type: 'array',
      minItems: MIN_OPTIONS,
      maxItems: MAX_OPTIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'pros', 'cons'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: MAX_OPTION_NAME },
          pros: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_OPTION_ITEMS,
            items: { type: 'string', minLength: 1, maxLength: MAX_OPTION_ITEM },
          },
          cons: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_OPTION_ITEMS,
            items: { type: 'string', minLength: 1, maxLength: MAX_OPTION_ITEM },
          },
          summary: { type: 'string', minLength: 1, maxLength: MAX_OPTION_SUMMARY },
          risk: { type: 'string', minLength: 1, maxLength: MAX_OPTION_RISK },
        },
      },
    },
    recommended_option: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_OPTION_NAME,
      description: 'Must exactly match one trimmed unblock_options[].name.',
    },
    reversibility: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_REVERSIBILITY,
    },
    constraints: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
    },
    risks: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
    },
    evidence_markdown: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_EVIDENCE,
      description: 'Rendered inside a collapsed collapsible block.',
    },
    images: {
      type: 'array',
      maxItems: MAX_IMAGES,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['img_key'],
        properties: {
          img_key: {
            type: 'string',
            pattern: '^img_[A-Za-z0-9._-]{1,252}$',
            maxLength: 256,
          },
          alt: { type: 'string', maxLength: 200 },
        },
      },
    },
    tables: {
      type: 'array',
      maxItems: MAX_TABLES,
      items: { type: 'object' },
    },
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 4,
      default: DEFAULT_EXECUTION_BLOCKED_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default four buttons [retry_execution, switch_approach, escalate_manual, abort_operation]; explicit invalid options fail closed. allow_input defaults to false.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'label'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 64 },
          label: { type: 'string', minLength: 1, maxLength: 200 },
          style: { enum: ['primary', 'danger', 'default'] },
          payload: {},
          description: { type: 'string', minLength: 1, maxLength: 1000 },
          button_label: { type: 'string', minLength: 1, maxLength: 32 },
          recommended: { type: 'boolean' },
        },
      },
    },
    urgency: { enum: ['normal', 'warning', 'critical'] },
    expires_at: { type: 'string', format: 'date-time' },
    allow_input: {
      type: 'boolean',
      default: false,
      description:
        'Defaults to false (one-click mobile approval buttons); true opts into the remark form on desktop.',
    },
  },
});

export const EXECUTION_BLOCKED_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_execution_blocked_example_001',
  source_bot: 'deploy-bot',
  decision: {
    id: 'EB-001',
    title: 'Deploy pipeline blocked on missing database migration',
    revision: 'v2.3.1',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/42',
  },
  blocker_summary:
    'The deploy pipeline fails at the database migration step: the migration file is missing from the release artifact, so the release cannot proceed.',
  blocked_stage: 'Database migration / release deploy',
  root_cause:
    'The migration file was excluded from the release artifact by the build script; the pipeline aborts before applying migrations.',
  impact:
    'Two downstream services stay on the old schema; the release window closes in 4 hours; the staging environment is unaffected.',
  attempted_steps: [
    'Re-ran the build twice and reproduced the same failure',
    'Verified the migration file exists in the source tree but is absent from the artifact',
  ],
  unblock_options: [
    {
      name: 'Rebuild artifact with migration',
      summary: 'Fix the build script and rerun the pipeline',
      pros: ['Restores the release in this window', 'Keeps the schema evolving on schedule'],
      cons: ['Needs a build-script fix and re-verification'],
      risk: 'New build may surface other missing files',
    },
    {
      name: 'Roll back the release',
      summary: 'Ship without the migration this cycle',
      pros: ['Unblocks downstream consumers immediately', 'Zero new schema risk'],
      cons: ['Breaks the release cadence', 'Tech debt accumulates'],
    },
  ],
  recommended_option: 'Rebuild artifact with migration',
  reversibility:
    'Rolling back the release is fully reversible; the migration file can be re-added next cycle without data loss.',
  constraints: [
    'Do not change the protocol or stored request schema',
    'Keep the release window discipline',
  ],
  risks: ['A second missing file could block the rebuild'],
});

function safeTechIdentifier(secrets, seeds, pattern, maxLength, prefix) {
  return (
    pickCandidate(seeds, secrets, { pattern, maxLength }) ??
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

function ensureTechText(container, field, max, secrets, candidates) {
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

function safeOptionName(secrets, used, index) {
  const seeds = [
    `Option ${String.fromCharCode(65 + (index % 26))}`,
    `Unblock ${String.fromCharCode(65 + (index % 26))}`,
  ];
  for (const seed of seeds) {
    if (
      seed.trim() !== '' &&
      seed.length <= MAX_OPTION_NAME &&
      !SINGLE_LINE_CONTROL_RE.test(seed) &&
      !used.has(seed.trim()) &&
      pickCandidate([seed], secrets, { maxLength: MAX_OPTION_NAME }) !== null
    ) {
      return seed.trim();
    }
  }
  const generated =
    generateCandidate(
      {
        alphabet: 'abcdefghijklmnopqrstuvwxyz',
        length: Math.min(16, MAX_OPTION_NAME),
        minLength: 1,
        maxLength: MAX_OPTION_NAME,
      },
      secrets,
    ) ?? `Option${index + 1}`;
  let candidate = generated;
  let suffix = 1;
  while (used.has(candidate) && candidate.length < MAX_OPTION_NAME) {
    candidate = `${generated.slice(0, MAX_OPTION_NAME - String(suffix).length)}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function repairTechStringList(container, field, maxItems, maxItem, secrets, fallbackText) {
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

function ensureTechOptionalText(container, field, max, secrets) {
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
  const safe = safeText(secrets, ['Sanitized detail.', 'Safe detail.', 'Details omitted.']);
  if (safe) container[field] = safe.slice(0, max);
  else delete container[field];
}

function buildFallbackExecutionBlockedExample(secrets) {
  const first = safeOptionName(secrets, new Set(), 0);
  const second = safeOptionName(secrets, new Set([first]), 1);
  return {
    request_id: safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_execution_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['deploy-bot', 'safe-bot', 'ops-bot']) ?? 'bot',
    decision: {
      id: safeTechIdentifier(
        secrets,
        ['EB-001', 'EB-101', 'EB-EXAMPLE', 'BLOCKED-001'],
        REQUEST_ID_RE,
        MAX_DECISION_ID,
        'EB',
      ),
      title:
        safeText(secrets, [
          'Sanitized blocked operation',
          'Execution blocked approval',
          'Safe blocked title',
        ]) ?? 'Blocked operation',
      revision: safeTechIdentifier(
        secrets,
        ['v1.0', 'rev-1', 'revision-1'],
        REQUEST_ID_RE,
        MAX_DECISION_REVISION,
        'rev',
      ),
    },
    blocker_summary:
      safeText(secrets, [
        'Sanitized blocker summary.',
        'Safe blocker summary.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    blocked_stage:
      safeText(secrets, ['Sanitized stage.', 'Safe stage.', 'Details omitted.']) ??
      'Safe stage.',
    root_cause:
      safeText(secrets, [
        'Sanitized root cause.',
        'Safe root cause.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    impact:
      safeText(secrets, [
        'Sanitized impact.',
        'Safe impact.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    attempted_steps: [
      safeText(secrets, ['Safe step.', 'Sanitized step.']) ?? 'Safe detail.',
    ],
    unblock_options: [
      {
        name: first,
        summary:
          safeText(secrets, ['Sanitized summary.', 'Safe summary.']) ??
          'Safe summary.',
        pros: [
          safeText(secrets, ['Safe benefit.', 'Sanitized benefit.']) ??
            'Safe detail.',
        ],
        cons: [
          safeText(secrets, ['Safe trade-off.', 'Sanitized trade-off.']) ??
            'Safe detail.',
        ],
      },
      {
        name: second,
        summary:
          safeText(secrets, ['Sanitized summary.', 'Safe summary.']) ??
          'Safe summary.',
        pros: [
          safeText(secrets, ['Safe benefit.', 'Sanitized benefit.']) ??
            'Safe detail.',
        ],
        cons: [
          safeText(secrets, ['Safe trade-off.', 'Sanitized trade-off.']) ??
            'Safe detail.',
        ],
      },
    ],
    recommended_option: first,
    reversibility:
      safeText(secrets, [
        'Sanitized reversibility statement.',
        'Safe reversibility.',
        'Details omitted.',
      ]) ?? 'Safe content.',
  };
}

function repairExecutionBlockedExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackExecutionBlockedExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_execution_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.decision)) return buildFallbackExecutionBlockedExample(secrets);
  const decision = sanitized.decision;
  if (
    typeof decision.id !== 'string' ||
    !REQUEST_ID_RE.test(decision.id) ||
    SINGLE_LINE_CONTROL_RE.test(decision.id)
  ) {
    decision.id = safeTechIdentifier(
      secrets,
      ['EB-001', 'EB-101', 'EB-EXAMPLE', 'BLOCKED-001'],
      REQUEST_ID_RE,
      MAX_DECISION_ID,
      'EB',
    );
  }
  if (
    typeof decision.title !== 'string' ||
    decision.title.trim() === '' ||
    decision.title.length > MAX_DECISION_TITLE ||
    SINGLE_LINE_CONTROL_RE.test(decision.title)
  ) {
    decision.title =
      safeText(secrets, [
        'Sanitized blocked operation',
        'Execution blocked approval',
        'Safe blocked title',
      ]) ?? 'Blocked operation';
  }
  if (decision.revision !== undefined) {
    if (
      typeof decision.revision !== 'string' ||
      !REQUEST_ID_RE.test(decision.revision) ||
      SINGLE_LINE_CONTROL_RE.test(decision.revision)
    ) {
      decision.revision = safeTechIdentifier(
        secrets,
        ['v1.0', 'rev-1', 'revision-1'],
        REQUEST_ID_RE,
        MAX_DECISION_REVISION,
        'rev',
      );
    }
  }
  if (decision.url !== undefined && !isSafeHttpUrlValue(decision.url, secrets)) {
    const safeUrl = pickSafeUrl(secrets);
    if (safeUrl) decision.url = safeUrl;
    else delete decision.url;
  }

  ensureTechText(
    sanitized,
    'blocker_summary',
    MAX_BLOCKER_SUMMARY,
    secrets,
    ['Sanitized blocker summary.', 'Safe blocker summary.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'blocked_stage',
    MAX_BLOCKED_STAGE,
    secrets,
    ['Sanitized stage.', 'Safe stage.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'root_cause',
    MAX_ROOT_CAUSE,
    secrets,
    ['Sanitized root cause.', 'Safe root cause.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'impact',
    MAX_IMPACT,
    secrets,
    ['Sanitized impact.', 'Safe impact.', 'Details omitted.'],
  );
  repairTechStringList(
    sanitized,
    'attempted_steps',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe step.',
  );

  if (!Array.isArray(sanitized.unblock_options)) {
    return buildFallbackExecutionBlockedExample(secrets);
  }
  const usedNames = new Set();
  sanitized.unblock_options.forEach((option, index) => {
    if (!isPlainObject(option)) return;
    let name = option.name;
    if (
      typeof name !== 'string' ||
      name.trim() === '' ||
      name.length > MAX_OPTION_NAME ||
      SINGLE_LINE_CONTROL_RE.test(name)
    ) {
      name = safeOptionName(secrets, usedNames, index);
    } else {
      const trimmed = name.trim();
      if (usedNames.has(trimmed)) {
        name = safeOptionName(secrets, usedNames, index);
      } else {
        name = trimmed;
      }
    }
    option.name = name;
    usedNames.add(name);
    repairTechStringList(
      option,
      'pros',
      MAX_OPTION_ITEMS,
      MAX_OPTION_ITEM,
      secrets,
      'Safe benefit.',
    );
    repairTechStringList(
      option,
      'cons',
      MAX_OPTION_ITEMS,
      MAX_OPTION_ITEM,
      secrets,
      'Safe trade-off.',
    );
    ensureTechOptionalText(option, 'summary', MAX_OPTION_SUMMARY, secrets);
    ensureTechOptionalText(option, 'risk', MAX_OPTION_RISK, secrets);
  });

  const names = sanitized.unblock_options
    .filter((option) => isPlainObject(option) && typeof option.name === 'string')
    .map((option) => option.name.trim());
  const currentRecommendation =
    typeof sanitized.recommended_option === 'string'
      ? sanitized.recommended_option.trim()
      : '';
  if (
    typeof sanitized.recommended_option !== 'string' ||
    sanitized.recommended_option.length > MAX_OPTION_NAME ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.recommended_option) ||
    currentRecommendation === '' ||
    !names.includes(currentRecommendation)
  ) {
    sanitized.recommended_option = names[0] ?? 'Option A';
  } else {
    sanitized.recommended_option = currentRecommendation;
  }

  ensureTechText(
    sanitized,
    'reversibility',
    MAX_REVERSIBILITY,
    secrets,
    ['Sanitized reversibility statement.', 'Safe reversibility.', 'Details omitted.'],
  );
  return sanitized;
}

function sanitizeExecutionBlockedExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairExecutionBlockedExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackExecutionBlockedExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getExecutionBlockedSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(EXECUTION_BLOCKED_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(EXECUTION_BLOCKED_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(EXECUTION_BLOCKED_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeExecutionBlockedExample(
      JSON.parse(JSON.stringify(EXECUTION_BLOCKED_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const executionBlockedTemplate = Object.freeze({
  name: EXECUTION_BLOCKED_TEMPLATE,
  version: EXECUTION_BLOCKED_SCHEMA_VERSION,
  description:
    'Execution Blocked approval template with unblock options comparison table, self-healing evidence validation and Card 2.0 blocks rendering.',
  validate: validateExecutionBlockedInput,
  compile: compileExecutionBlockedInput,
  getSchema: getExecutionBlockedSchema,
});
