/**
 * `tech-decision` — Built-in PRD v2 high-frequency tech decision template.
 *
 * Validates alternatives and recommendation evidence with self-healing
 * missing/error envelopes, compiles deterministic safe semantic blocks and a
 * Card 2.0 with a comparison table, and normalizes an `agent_hitl_v1`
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

export const TECH_DECISION_TEMPLATE = 'tech-decision';
export const TECH_DECISION_SCHEMA_VERSION = '1.0';

export const DEFAULT_TECH_DECISION_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'approve_decision',
    label: '✅ 采纳推荐方案',
    style: 'primary',
  }),
  Object.freeze({
    id: 'revise_decision',
    label: '✏️ 补充论证',
    style: 'default',
  }),
  Object.freeze({
    id: 'reject_decision',
    label: '❌ 否决重选',
    style: 'danger',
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
const MAX_PROBLEM = 4000;
const MAX_ALTERNATIVES = 8;
const MIN_ALTERNATIVES = 2;
const MAX_ALT_NAME = 120;
const MAX_ALT_ITEMS = 10;
const MAX_ALT_ITEM = 500;
const MAX_ALT_SUMMARY = 1000;
const MAX_ALT_RISK_COST = 500;
const MAX_RECOMMENDATION = 4000;
const MAX_REVERSIBILITY = 2000;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM = 1000;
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
  'problem_statement',
  'alternatives',
  'recommended_option',
  'recommendation_rationale',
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
const ALTERNATIVE_FIELDS = Object.freeze([
  'name',
  'pros',
  'cons',
  'summary',
  'cost',
  'risk',
]);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const ALTERNATIVE_HINT = `Allowed alternative fields: ${ALTERNATIVE_FIELDS.join(', ')}.`;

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
    'problem_statement',
    'recommendation_rationale',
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
        'Use a short bot/agent identifier such as "tech-lead".',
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
  const nestedHint =
    'Provide decision: { id, title, revision?, url? }.';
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
          'is not part of tech-decision.decision',
          DECISION_HINT,
        ),
      );
    }
  }

  const id = requiredText(missing, decision.id, 'decision.id', {
    max: MAX_DECISION_ID,
    pattern: REQUEST_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: 'Provide decision.id as a stable decision identifier, e.g. "TD-001".',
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

function validateAlternativeList(alternatives, missing, errors) {
  const hint =
    'Provide alternatives as an array of 2-8 objects: { name, pros, cons, summary?, cost?, risk? }.';
  if (alternatives === undefined || alternatives === null) {
    missing.push(missingEntry('alternatives', 'is required', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  if (!Array.isArray(alternatives)) {
    missing.push(missingEntry('alternatives', 'must be an array', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  checkSparseArray(errors, alternatives, 'alternatives');
  if (
    alternatives.length < MIN_ALTERNATIVES ||
    alternatives.length > MAX_ALTERNATIVES
  ) {
    missing.push(
      missingEntry(
        'alternatives',
        `must contain ${MIN_ALTERNATIVES}-${MAX_ALTERNATIVES} alternatives`,
        hint,
      ),
    );
    return { list: [], names: [], namesComplete: false, structural: false };
  }

  const list = [];
  const names = [];
  const seenNames = new Set();
  let namesComplete = true;

  for (let index = 0; index < alternatives.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(alternatives, index)) {
      namesComplete = false;
      continue;
    }
    const prefix = `alternatives[${index}]`;
    const alt = alternatives[index];
    if (!isPlainObject(alt)) {
      errors.push(
        errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint),
      );
      namesComplete = false;
      continue;
    }
    for (const key of Object.keys(alt)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!ALTERNATIVE_FIELDS.includes(key)) {
        errors.push(
          errorEntry(
            prefix,
            'UNKNOWN_FIELD',
            'is not part of a tech-decision alternative',
            ALTERNATIVE_HINT,
          ),
        );
      }
    }

    let name = null;
    if (alt.name === undefined || alt.name === null) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'is required',
          'Provide alternatives[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (typeof alt.name !== 'string') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must be a string',
          'Provide alternatives[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (alt.name.trim() === '') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not be blank',
          'Provide alternatives[].name as a concise unique option name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (alt.name.length > MAX_ALT_NAME) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          `must be at most ${MAX_ALT_NAME} characters`,
          'Shorten the alternative name.',
        ),
      );
      namesComplete = false;
    } else if (SINGLE_LINE_CONTROL_RE.test(alt.name)) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not contain control characters',
          'Use a plain single-line alternative name.',
        ),
      );
      namesComplete = false;
    } else {
      name = alt.name.trim();
      if (seenNames.has(name)) {
        errors.push(
          errorEntry(
            `${prefix}.name`,
            'DUPLICATE_ALTERNATIVE_NAME',
            'alternative names must be unique',
            'Give each alternative a unique name.',
          ),
        );
      } else {
        seenNames.add(name);
      }
    }

    const pros = validateAlternativeItems(
      alt.pros,
      `${prefix}.pros`,
      'pros',
      missing,
      errors,
    );
    const cons = validateAlternativeItems(
      alt.cons,
      `${prefix}.cons`,
      'cons',
      missing,
      errors,
    );

    let summary;
    if (alt.summary !== undefined) {
      summary = optionalText(errors, alt.summary, `${prefix}.summary`, {
        max: MAX_ALT_SUMMARY,
        hint: 'Provide a concise alternative summary (max 1000 chars, single line).',
      });
    }
    let cost;
    if (alt.cost !== undefined) {
      cost = optionalText(errors, alt.cost, `${prefix}.cost`, {
        max: MAX_ALT_RISK_COST,
        hint: 'Provide a concise cost summary (max 500 chars, single line).',
      });
    }
    let risk;
    if (alt.risk !== undefined) {
      risk = optionalText(errors, alt.risk, `${prefix}.risk`, {
        max: MAX_ALT_RISK_COST,
        hint: 'Provide a concise risk summary (max 500 chars, single line).',
      });
    }

    if (name !== null) names.push(name);
    if (name !== null && pros !== null && cons !== null) {
      const entry = { name, pros, cons };
      if (summary !== null && summary !== undefined) entry.summary = summary;
      if (cost !== null && cost !== undefined) entry.cost = cost;
      if (risk !== null && risk !== undefined) entry.risk = risk;
      list.push(entry);
      const prosCell = pros.map((item) => `- ${item}`).join('\n');
      const consCell = cons.map((item) => `- ${item}`).join('\n');
      if (prosCell.length + consCell.length > MAX_TABLE_CELL_CHARS) {
        errors.push(
          errorEntry(
            'alternatives',
            'INVALID_LENGTH',
            'comparison table cells exceed safe table limits',
            'Shorten alternatives[].pros/cons values so the comparison table fits TableSpec limits.',
          ),
        );
      }
    }
  }

  return { list, names, namesComplete, structural: true };
}

function validateAlternativeItems(value, field, label, missing, errors) {
  const hint = `Provide alternatives[].${label} as 1-10 concise strings (each <= 500 chars).`;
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
  if (value.length > MAX_ALT_ITEMS) {
    errors.push(
      errorEntry(
        field,
        'INVALID_LENGTH',
        `must contain at most ${MAX_ALT_ITEMS} items`,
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
    } else if (item.length > MAX_ALT_ITEM) {
      errors.push(
        errorEntry(
          itemField,
          'INVALID_LENGTH',
          `must be at most ${MAX_ALT_ITEM} characters`,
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

function validateInternal(rawInput, secrets = []) {
  const missing = [];
  const errors = [];

  if (isPlainObject(rawInput)) {
    scanForbiddenKeys(rawInput, '$', errors);
  }
  const input = sanitizeInput(rawInput, secrets);

  if (!isPlainObject(input)) {
    const hint =
      'Provide a JSON object with request_id, source_bot (or source_agent), decision, problem_statement, alternatives, recommended_option, recommendation_rationale and reversibility.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: TECH_DECISION_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('decision', 'template input must be a plain object', hint),
        missingEntry('problem_statement', 'template input must be a plain object', hint),
        missingEntry('alternatives', 'template input must be a plain object', hint),
        missingEntry('recommended_option', 'template input must be a plain object', hint),
        missingEntry('recommendation_rationale', 'template input must be a plain object', hint),
        missingEntry('reversibility', 'template input must be a plain object', hint),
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
          'is not part of tech-decision',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_tech_decision_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_tech_decision_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_tech_decision_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_tech_decision_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_tech_decision_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_tech_decision_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const decision = validateDecision(input.decision, missing, errors);

  const problemStatement = requiredText(
    missing,
    input.problem_statement,
    'problem_statement',
    {
      max: MAX_PROBLEM,
      singleLine: false,
      multiline: true,
      hint: 'Describe the problem and context (max 4000 chars).',
    },
  );

  const altResult = validateAlternativeList(
    input.alternatives,
    missing,
    errors,
  );

  const recommendedHint =
    'Set recommended_option to one of the 2-8 alternative names.';
  let recommendedOption = null;
  if (
    input.recommended_option === undefined ||
    input.recommended_option === null ||
    typeof input.recommended_option !== 'string' ||
    input.recommended_option.trim() === '' ||
    input.recommended_option.length > MAX_ALT_NAME ||
    SINGLE_LINE_CONTROL_RE.test(input.recommended_option)
  ) {
    missing.push(
      missingEntry(
        'recommended_option',
        'must exactly match one alternatives[].name',
        recommendedHint,
      ),
    );
  } else {
    const candidate = input.recommended_option.trim();
    if (
      altResult.structural &&
      altResult.namesComplete &&
      !altResult.names.includes(candidate)
    ) {
      missing.push(
        missingEntry(
          'recommended_option',
          'must exactly match one alternatives[].name',
          recommendedHint,
        ),
      );
    } else {
      recommendedOption = candidate;
    }
  }

  const recommendationRationale = requiredText(
    missing,
    input.recommendation_rationale,
    'recommendation_rationale',
    {
      max: MAX_RECOMMENDATION,
      singleLine: false,
      multiline: true,
      hint: 'Explain why the recommended alternative was chosen (max 4000 chars).',
    },
  );
  const reversibility = requiredText(
    missing,
    input.reversibility,
    'reversibility',
    {
      max: MAX_REVERSIBILITY,
      singleLine: false,
      multiline: true,
      hint: 'Describe reversibility and migration implications (max 2000 chars).',
    },
  );

  let constraints = [];
  if (input.constraints !== undefined) {
    constraints = optionalStringList(
      errors,
      input.constraints,
      'constraints',
      {
        maxItems: MAX_LIST_ITEMS,
        maxItem: MAX_LIST_ITEM,
        hint: 'Provide up to 20 concise constraint strings (each <= 1000 chars).',
      },
    );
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
    request_id: requestId ?? 'req_tech_probe',
    source_bot: sourceBot ?? 'tech-probe',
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
      template: TECH_DECISION_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: TECH_DECISION_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_TECH_DECISION_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(`${decision.id}: ${decision.title}`, 200),
    summary: problemStatement,
    subject_id: `tech-decision:${decision.id}`,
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
      template: TECH_DECISION_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      decision,
      problemStatement,
      alternatives: altResult.list,
      recommendedOption,
      recommendationRationale,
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

export function validateTechDecisionInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  return {
    ok: true,
    template: TECH_DECISION_TEMPLATE,
    schema_version: TECH_DECISION_SCHEMA_VERSION,
  };
}

export function assertValidTechDecisionInput(input, context = {}) {
  const result = validateTechDecisionInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildComparisonTable(alternatives) {
  const hasSummary = alternatives.some((alt) => alt.summary !== undefined);
  const hasRiskCost = alternatives.some(
    (alt) => alt.risk !== undefined || alt.cost !== undefined,
  );
  const columns = [
    { name: 'option', display_name: '方案' },
  ];
  if (hasSummary) columns.push({ name: 'summary', display_name: '概述' });
  columns.push(
    { name: 'pros', display_name: '优点' },
    { name: 'cons', display_name: '缺点' },
  );
  if (hasRiskCost) columns.push({ name: 'risk_cost', display_name: '风险 / 成本' });
  const rows = alternatives.map((alt) => {
    const row = {
      option: alt.name,
      pros: alt.pros.map((item) => `- ${item}`).join('\n'),
      cons: alt.cons.map((item) => `- ${item}`).join('\n'),
    };
    if (hasSummary) row.summary = alt.summary ?? '';
    if (hasRiskCost) {
      const lines = [];
      if (alt.risk !== undefined) lines.push(`风险：${alt.risk}`);
      if (alt.cost !== undefined) lines.push(`成本：${alt.cost}`);
      row.risk_cost = lines.join('\n');
    }
    return row;
  });
  return {
    title: '方案对比',
    columns,
    rows,
  };
}

function buildBlocks(prepared) {
  const {
    decision,
    problemStatement,
    alternatives,
    recommendedOption,
    recommendationRationale,
    reversibility,
    constraints,
    risks,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const summaryLines = [
    `**Tech Decision · ${decision.id}** — ${decision.title}`,
  ];
  const detailParts = [];
  if (decision.revision !== undefined) {
    detailParts.push(`\`${decision.revision}\``);
  }
  if (decision.url !== undefined) {
    detailParts.push(`[查看决策](${decision.url})`);
  }
  if (detailParts.length > 0) summaryLines.push(detailParts.join(' · '));
  summaryLines.push('', problemStatement);
  blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

  blocks.push({
    type: 'callout',
    tone: 'success',
    title: '推荐方案',
    markdown: `**${recommendedOption}**\n\n${recommendationRationale}`,
  });

  blocks.push({
    type: 'table',
    table: buildComparisonTable(alternatives),
  });

  let reversibilityMarkdown = reversibility;
  if (constraints.length > 0) {
    reversibilityMarkdown += `\n\n约束：\n${constraints
      .map((item) => `- ${item}`)
      .join('\n')}`;
  }
  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '可逆性与约束',
    markdown: reversibilityMarkdown,
  });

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
          `[Tech Decision · ${request.source_bot}] ${request.title}`,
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
      template: TECH_DECISION_TEMPLATE,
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

export function compileTechDecisionInput(input, context = {}) {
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
          ? 'comparison table exceeds safe TableSpec limits; shorten alternatives values'
          : error instanceof Error
            ? error.message
            : 'card rendering failed',
        error?.code ?? 'COMPILE_ERROR',
        isTableError ? 'alternatives' : '$',
      );
    }
    const result = {
      ok: true,
      template: TECH_DECISION_TEMPLATE,
      schema_version: TECH_DECISION_SCHEMA_VERSION,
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

export const TECH_DECISION_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/tech-decision-v1.json',
  title: 'agent-lark-ui tech-decision template input',
  description:
    'Tech Decision approval template for PRD v2 high-frequency architecture decisions. Required evidence: request_id, source_bot (or source_agent), decision { id, title, revision?, url? }, problem_statement, alternatives (2-8 with pros/cons), recommended_option (exact alternative name), recommendation_rationale and reversibility. Defaults to approval buttons [approve_decision, revise_decision, reject_decision] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: [
    'request_id',
    'decision',
    'problem_statement',
    'alternatives',
    'recommended_option',
    'recommendation_rationale',
    'reversibility',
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
    problem_statement: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_PROBLEM,
      description: 'Problem and context; used as request.summary.',
    },
    alternatives: {
      type: 'array',
      minItems: MIN_ALTERNATIVES,
      maxItems: MAX_ALTERNATIVES,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'pros', 'cons'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: MAX_ALT_NAME },
          pros: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_ALT_ITEMS,
            items: { type: 'string', minLength: 1, maxLength: MAX_ALT_ITEM },
          },
          cons: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_ALT_ITEMS,
            items: { type: 'string', minLength: 1, maxLength: MAX_ALT_ITEM },
          },
          summary: { type: 'string', minLength: 1, maxLength: MAX_ALT_SUMMARY },
          cost: { type: 'string', minLength: 1, maxLength: MAX_ALT_RISK_COST },
          risk: { type: 'string', minLength: 1, maxLength: MAX_ALT_RISK_COST },
        },
      },
    },
    recommended_option: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ALT_NAME,
      description: 'Must exactly match one trimmed alternatives[].name.',
    },
    recommendation_rationale: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_RECOMMENDATION,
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
      default: DEFAULT_TECH_DECISION_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_decision, revise_decision, reject_decision]; explicit invalid options fail closed. allow_input defaults to false.',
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

export const TECH_DECISION_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_tech_decision_example_001',
  source_bot: 'tech-lead',
  decision: {
    id: 'TD-001',
    title: 'Adopt the shared domain-separated template sanitizer',
    revision: 'v1.0',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/blob/main/specs/features/scene-templates-and-external-loader/02-design.md',
  },
  problem_statement:
    'Template inputs, outputs and diagnostics must not leak credentials or control characters, while clean URLs and schema literals remain byte-identical.',
  alternatives: [
    {
      name: 'Domain-separated sanitizer',
      summary: 'Separate free-text, URL, schema-literal and diagnostic domains.',
      pros: [
        'Preserves clean URLs and $schema literals byte-identical',
        'Scrubs configured secrets before built-in patterns',
      ],
      cons: ['Requires every template and external boundary to pass active secrets'],
      risk: 'A missed call site could emit an unsanitized payload',
      cost: 'One shared module plus wiring across templates, CLI and MCP',
    },
    {
      name: 'Single blanket redactor',
      summary: 'Apply the existing redactor to every string.',
      pros: ['Simplest implementation'],
      cons: [
        'Destroys valid PR and schema URLs',
        'Cannot preserve clean pr-review output compatibility',
      ],
      risk: 'Breaks legitimate links in cards',
      cost: 'Low initial effort, high compatibility cost',
    },
  ],
  recommended_option: 'Domain-separated sanitizer',
  recommendation_rationale:
    'It keeps clean outputs byte-compatible while closing leak channels at all template boundaries and gives each domain precise rules.',
  reversibility:
    'Revert the sanitizer wiring commit and restore the previous template modules; no protocol or stored request migration is required.',
  constraints: [
    'Maintain unchanged pr-review exports and reference JSON schema',
    'Do not change package version or protocol fields',
  ],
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

function safeAlternativeName(secrets, used, index) {
  const seeds = [
    `Alternative ${String.fromCharCode(65 + (index % 26))}`,
    `Option ${String.fromCharCode(65 + (index % 26))}`,
  ];
  for (const seed of seeds) {
    if (
      seed.trim() !== '' &&
      seed.length <= MAX_ALT_NAME &&
      !SINGLE_LINE_CONTROL_RE.test(seed) &&
      !used.has(seed.trim()) &&
      pickCandidate([seed], secrets, { maxLength: MAX_ALT_NAME }) !== null
    ) {
      return seed.trim();
    }
  }
  const generated =
    generateCandidate(
      {
        alphabet: 'abcdefghijklmnopqrstuvwxyz',
        length: Math.min(16, MAX_ALT_NAME),
        minLength: 1,
        maxLength: MAX_ALT_NAME,
      },
      secrets,
    ) ?? `Option${index + 1}`;
  let candidate = generated;
  let suffix = 1;
  while (used.has(candidate) && candidate.length < MAX_ALT_NAME) {
    candidate = `${generated.slice(0, MAX_ALT_NAME - String(suffix).length)}${suffix}`;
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

function buildFallbackTechExample(secrets) {
  const first = safeAlternativeName(secrets, new Set(), 0);
  const second = safeAlternativeName(secrets, new Set([first]), 1);
  return {
    request_id: safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_tech_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['tech-lead', 'safe-bot', 'review-bot']) ?? 'bot',
    decision: {
      id: safeTechIdentifier(
        secrets,
        ['TD-001', 'TD-101', 'TD-EXAMPLE', 'DECISION-001'],
        REQUEST_ID_RE,
        MAX_DECISION_ID,
        'TD',
      ),
      title:
        safeText(secrets, [
          'Sanitized design decision',
          'Technical decision approval',
          'Safe decision title',
        ]) ?? 'Design decision',
      revision: safeTechIdentifier(
        secrets,
        ['v1.0', 'rev-1', 'revision-1'],
        REQUEST_ID_RE,
        MAX_DECISION_REVISION,
        'rev',
      ),
    },
    problem_statement:
      safeText(secrets, [
        'Sanitized problem statement.',
        'Safe problem statement.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    alternatives: [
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
    recommendation_rationale:
      safeText(secrets, [
        'Sanitized recommendation rationale.',
        'Safe rationale.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    reversibility:
      safeText(secrets, [
        'Sanitized reversibility statement.',
        'Safe reversibility.',
        'Details omitted.',
      ]) ?? 'Safe content.',
  };
}

function repairTechDecisionExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackTechExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_tech_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.decision)) return buildFallbackTechExample(secrets);
  const decision = sanitized.decision;
  if (
    typeof decision.id !== 'string' ||
    !REQUEST_ID_RE.test(decision.id) ||
    SINGLE_LINE_CONTROL_RE.test(decision.id)
  ) {
    decision.id = safeTechIdentifier(
      secrets,
      ['TD-001', 'TD-101', 'TD-EXAMPLE', 'DECISION-001'],
      REQUEST_ID_RE,
      MAX_DECISION_ID,
      'TD',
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
        'Sanitized design decision',
        'Technical decision approval',
        'Safe decision title',
      ]) ?? 'Design decision';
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
    'problem_statement',
    MAX_PROBLEM,
    secrets,
    ['Sanitized problem statement.', 'Safe problem statement.', 'Details omitted.'],
  );

  if (!Array.isArray(sanitized.alternatives)) {
    return buildFallbackTechExample(secrets);
  }
  const usedNames = new Set();
  sanitized.alternatives.forEach((alt, index) => {
    if (!isPlainObject(alt)) return;
    let name = alt.name;
    if (
      typeof name !== 'string' ||
      name.trim() === '' ||
      name.length > MAX_ALT_NAME ||
      SINGLE_LINE_CONTROL_RE.test(name)
    ) {
      name = safeAlternativeName(secrets, usedNames, index);
    } else {
      const trimmed = name.trim();
      if (usedNames.has(trimmed)) {
        name = safeAlternativeName(secrets, usedNames, index);
      } else {
        name = trimmed;
      }
    }
    alt.name = name;
    usedNames.add(name);
    repairTechStringList(
      alt,
      'pros',
      MAX_ALT_ITEMS,
      MAX_ALT_ITEM,
      secrets,
      'Safe benefit.',
    );
    repairTechStringList(
      alt,
      'cons',
      MAX_ALT_ITEMS,
      MAX_ALT_ITEM,
      secrets,
      'Safe trade-off.',
    );
    ensureTechOptionalText(alt, 'summary', MAX_ALT_SUMMARY, secrets);
    ensureTechOptionalText(alt, 'cost', MAX_ALT_RISK_COST, secrets);
    ensureTechOptionalText(alt, 'risk', MAX_ALT_RISK_COST, secrets);
  });

  const names = sanitized.alternatives
    .filter((alt) => isPlainObject(alt) && typeof alt.name === 'string')
    .map((alt) => alt.name.trim());
  const currentRecommendation =
    typeof sanitized.recommended_option === 'string'
      ? sanitized.recommended_option.trim()
      : '';
  if (
    typeof sanitized.recommended_option !== 'string' ||
    sanitized.recommended_option.length > MAX_ALT_NAME ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.recommended_option) ||
    currentRecommendation === '' ||
    !names.includes(currentRecommendation)
  ) {
    sanitized.recommended_option = names[0] ?? 'Alternative A';
  } else {
    sanitized.recommended_option = currentRecommendation;
  }

  ensureTechText(
    sanitized,
    'recommendation_rationale',
    MAX_RECOMMENDATION,
    secrets,
    ['Sanitized recommendation rationale.', 'Safe rationale.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'reversibility',
    MAX_REVERSIBILITY,
    secrets,
    ['Sanitized reversibility statement.', 'Safe reversibility.', 'Details omitted.'],
  );
  return sanitized;
}

function sanitizeTechDecisionExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairTechDecisionExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackTechExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getTechDecisionSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(TECH_DECISION_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(TECH_DECISION_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(TECH_DECISION_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeTechDecisionExample(
      JSON.parse(JSON.stringify(TECH_DECISION_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const techDecisionTemplate = Object.freeze({
  name: TECH_DECISION_TEMPLATE,
  version: TECH_DECISION_SCHEMA_VERSION,
  description:
    'Tech Decision approval template with alternatives comparison table, self-healing evidence validation and Card 2.0 blocks rendering.',
  validate: validateTechDecisionInput,
  compile: compileTechDecisionInput,
  getSchema: getTechDecisionSchema,
});
