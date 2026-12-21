/**
 * `info-request` — Built-in PRD v2 §10.7 information-request template.
 *
 * Validates information request evidence with self-healing missing/error
 * envelopes, compiles deterministic safe semantic blocks and a Card 2.0
 * with candidate-choice callouts, and normalizes an `agent_hitl_v1`
 * DecisionRequest. Path 1 lock: `allow_input` defaults to `false`.
 * All strings use the shared domain-separated sanitizer.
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

export const INFO_REQUEST_TEMPLATE = 'info-request';
export const INFO_REQUEST_SCHEMA_VERSION = '1.0';

export const DEFAULT_INFO_REQUEST_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'choose_option_1',
    label: '\u{1F4A1} 选择候选 1',
    style: 'primary',
  }),
  Object.freeze({
    id: 'choose_option_2',
    label: '\u{1F4A1} 选择候选 2',
    style: 'default',
  }),
  Object.freeze({
    id: 'reply_in_chat',
    label: '\u{1F4AC} 直接在聊天/语音回复',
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
const MAX_QUESTION = 2000;
const MAX_MISSING_CONTEXT = 2000;
const MAX_USAGE_PURPOSE = 1000;
const MAX_EXISTING_INFO = 20;
const MAX_EXISTING_INFO_ITEM = 1000;
const MAX_DEFAULT_ASSUMPTION = 2000;
const MAX_EVIDENCE = 20_000;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;
const MAX_CANDIDATE_CHOICES = 8;
const MIN_CANDIDATE_CHOICES = 2;
const MAX_CHOICE_LABEL = 200;
const MAX_CHOICE_WHEN = 1000;

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'decision',
  'question',
  'missing_context',
  'usage_purpose',
  'candidate_choices',
  'existing_info',
  'default_assumption',
  'evidence_markdown',
  'images',
  'tables',
  'options',
  'urgency',
  'expires_at',
  'allow_input',
]);
const DECISION_FIELDS = Object.freeze(['id', 'title', 'revision', 'url']);
const CANDIDATE_CHOICE_FIELDS = Object.freeze(['label', 'when']);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const CANDIDATE_CHOICE_HINT = `Allowed candidate_choices fields: ${CANDIDATE_CHOICE_FIELDS.join(', ')}.`;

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
    'question',
    'missing_context',
    'usage_purpose',
    'default_assumption',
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
      return 'Use a boolean; defaults to false (Path 1); true opts into the remark form on desktop.';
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
      errorEntry(field, patternWhy ?? 'has an invalid format', hint),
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
        'Use a short bot/agent identifier such as "ops-lead".',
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
      errors.push(
        errorEntry(
          'decision',
          'UNKNOWN_FIELD',
          'is not part of info-request.decision',
          DECISION_HINT,
        ),
      );
    }
  }

  const id = requiredText(missing, decision.id, 'decision.id', {
    max: MAX_DECISION_ID,
    pattern: REQUEST_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: 'Provide decision.id as a stable decision identifier, e.g. "IR-001".',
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

function validateCandidateChoices(choices, missing, errors) {
  const hint =
    'Provide candidate_choices as an array of 2-8 objects: { label, when } with a concise unique label and when it applies.';
  if (choices === undefined || choices === null) {
    missing.push(missingEntry('candidate_choices', 'is required', hint));
    return { list: [], structural: false };
  }
  if (!Array.isArray(choices)) {
    missing.push(
      missingEntry('candidate_choices', 'must be an array', hint),
    );
    return { list: [], structural: false };
  }
  checkSparseArray(errors, choices, 'candidate_choices');
  if (
    choices.length < MIN_CANDIDATE_CHOICES ||
    choices.length > MAX_CANDIDATE_CHOICES
  ) {
    missing.push(
      missingEntry(
        'candidate_choices',
        `must contain ${MIN_CANDIDATE_CHOICES}-${MAX_CANDIDATE_CHOICES} choices`,
        hint,
      ),
    );
    return { list: [], structural: false };
  }

  const list = [];
  const seenLabels = new Set();
  let structural = true;

  for (let index = 0; index < choices.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(choices, index)) {
      structural = false;
      continue;
    }
    const prefix = `candidate_choices[${index}]`;
    const choice = choices[index];
    if (!isPlainObject(choice)) {
      errors.push(
        errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint),
      );
      structural = false;
      continue;
    }
    for (const key of Object.keys(choice)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!CANDIDATE_CHOICE_FIELDS.includes(key)) {
        errors.push(
          errorEntry(
            prefix,
            'UNKNOWN_FIELD',
            'is not part of an info-request candidate choice',
            CANDIDATE_CHOICE_HINT,
          ),
        );
      }
    }

    const label = requiredText(missing, choice.label, `${prefix}.label`, {
      max: MAX_CHOICE_LABEL,
      hint: 'Provide candidate_choices[].label as a concise unique choice label (1-200 chars).',
    });
    const when = requiredText(missing, choice.when, `${prefix}.when`, {
      max: MAX_CHOICE_WHEN,
      hint: 'Provide candidate_choices[].when as a single-line description of when the choice applies (1-1000 chars).',
    });

    if (label !== null && when !== null) {
      if (seenLabels.has(label)) {
        errors.push(
          errorEntry(
            `${prefix}.label`,
            'DUPLICATE_CHOICE_LABEL',
            'candidate choice labels must be unique',
            'Give each candidate choice a unique trimmed label.',
          ),
        );
      } else {
        seenLabels.add(label);
      }
      list.push({ label, when });
    }
  }
  return { list, structural };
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
      'Provide a JSON object with request_id, source_bot (or source_agent), decision { id, title }, question, missing_context, usage_purpose and candidate_choices.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: INFO_REQUEST_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('decision', 'template input must be a plain object', hint),
        missingEntry('decision.id', 'template input must be a plain object', hint),
        missingEntry('decision.title', 'template input must be a plain object', hint),
        missingEntry('question', 'template input must be a plain object', hint),
        missingEntry('missing_context', 'template input must be a plain object', hint),
        missingEntry('usage_purpose', 'template input must be a plain object', hint),
        missingEntry('candidate_choices', 'template input must be a plain object', hint),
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
          'is not part of info-request',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_info_request_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_info_request_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_info_request_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_info_request_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_info_request_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_info_request_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const decision = validateDecision(input.decision, missing, errors);

  const question = requiredText(missing, input.question, 'question', {
    max: MAX_QUESTION,
    singleLine: false,
    multiline: true,
    hint: 'Describe the concise question and missing-context summary (max 2000 chars).',
  });

  const missingContext = requiredText(missing, input.missing_context, 'missing_context', {
    max: MAX_MISSING_CONTEXT,
    singleLine: false,
    multiline: true,
    hint: 'Describe what information is needed and why the work is blocked (max 2000 chars).',
  });

  const usagePurpose = requiredText(missing, input.usage_purpose, 'usage_purpose', {
    max: MAX_USAGE_PURPOSE,
    singleLine: false,
    multiline: true,
    hint: 'Describe how the requested information will be used (max 1000 chars).',
  });

  const candidateChoices = validateCandidateChoices(
    input.candidate_choices,
    missing,
    errors,
  );

  const existingInfo =
    input.existing_info === undefined
      ? []
      : optionalStringList(errors, input.existing_info, 'existing_info', {
          maxItems: MAX_EXISTING_INFO,
          maxItem: MAX_EXISTING_INFO_ITEM,
          hint: 'Provide existing_info as a dense string array (each <= 1000 chars).',
        });

  const defaultAssumption =
    input.default_assumption === undefined
      ? null
      : optionalText(errors, input.default_assumption, 'default_assumption', {
          max: MAX_DEFAULT_ASSUMPTION,
          singleLine: false,
          multiline: true,
          hint: 'Provide default_assumption describing the assumption when no reply arrives (max 2000 chars).',
        });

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
    request_id: requestId ?? 'req_info_request_probe',
    source_bot: sourceBot ?? 'info-probe',
    kind: 'approval',
    title: 'probe',
    summary: question ?? 'probe',
    allow_input: typeof input.allow_input === 'boolean' ? input.allow_input : false,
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
      template: INFO_REQUEST_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: INFO_REQUEST_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_INFO_REQUEST_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(`${decision.id}: ${decision.title}`, 200),
    summary: question,
    subject_id: `info-request:${decision.id}`,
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
      template: INFO_REQUEST_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      decision,
      question,
      missingContext,
      usagePurpose,
      candidateChoices: candidateChoices.list,
      existingInfo,
      defaultAssumption,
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

export function validateInfoRequestInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  const sanitized = sanitizeTemplatePayload(
    {
      ok: true,
      template: INFO_REQUEST_TEMPLATE,
      schema_version: INFO_REQUEST_SCHEMA_VERSION,
    },
    secrets,
  );
  return {
    ok: true,
    template: sanitized.template,
    schema_version: sanitized.schema_version,
  };
}

export function assertValidInfoRequestInput(input, context = {}) {
  const result = validateInfoRequestInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildBlocks(prepared) {
  const {
    decision,
    question,
    missingContext,
    usagePurpose,
    candidateChoices,
    existingInfo,
    defaultAssumption,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const summaryLines = [
    `**Info Request · ${decision.id}** — ${decision.title}`,
  ];
  const detailParts = [];
  if (decision.revision !== undefined) {
    detailParts.push(`${decision.revision}`);
  }
  if (decision.url !== undefined) {
    detailParts.push(`[查看决策](${decision.url})`);
  }
  if (detailParts.length > 0) summaryLines.push(detailParts.join(' · '));
  summaryLines.push('', question);
  blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

  blocks.push({
    type: 'callout',
    tone: 'warning',
    title: '缺失信息',
    markdown: missingContext,
  });

  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '信息用途',
    markdown: usagePurpose,
  });

  if (existingInfo.length > 0) {
    const chunks = chunkMarkdown(
      existingInfo.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title:
          chunks.length === 1
            ? '已有信息'
            : `已有信息 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

  blocks.push({
    type: 'callout',
    tone: 'success',
    title: '候选选择',
    markdown: candidateChoices
      .map((choice) => `- **${choice.label}**：${choice.when}`)
      .join('\n'),
  });

  if (defaultAssumption !== null) {
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '默认假设',
      markdown: defaultAssumption,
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
          `[Info Request · ${request.source_bot}] ${request.title}`,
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
      template: INFO_REQUEST_TEMPLATE,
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

export function compileInfoRequestInput(input, context = {}) {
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
      return compileError(
        secrets,
        error instanceof Error ? error.message : 'card rendering failed',
        error?.code ?? 'COMPILE_ERROR',
      );
    }
    const result = {
      ok: true,
      template: INFO_REQUEST_TEMPLATE,
      schema_version: INFO_REQUEST_SCHEMA_VERSION,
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
    // The frozen sanitizer treats "info-request:" inside subject_id as an
    // embedded credential assignment and redacts it. That is a false positive
    // on protocol identity data: subject_id is not sensitive content and the
    // capsule locks its exact format. Re-bind the identity after outward
    // sanitization so the decision stays bound to its topic.
    const lockedSubjectId = `info-request:${prepared.decision.id}`;
    if (
      typeof sanitized.request?.subject_id === 'string' &&
      sanitized.request.subject_id !== lockedSubjectId
    ) {
      // Re-bind only when the sanitizer altered the locked binding (default
      // marker collision or prefix redaction). Detect marker collisions by
      // comparing against the locked binding, not by matching one marker: a
      // configured secret that replaces the default marker still triggers
      // re-binding instead of silently degrading subject_id.
      const safeRequestId = sanitizeTemplateText(
        prepared.decision.id,
        secrets,
      );
      if (safeRequestId !== prepared.decision.id) {
        return compileError(
          secrets,
          'decision.id must not contain configured secrets',
          'SECRET_IN_SUBJECT',
          'decision.id',
        );
      }
      // A configured secret overlapping the fixed prefix (e.g. "info-request:")
      // must never reach the outward result. The frozen sanitizer's built-in
      // assignment patterns redact the locked binding even with zero
      // configured secrets, so only fail closed when a configured secret
      // actually overlaps the assembled subject_id.
      const secretList = normalizeTemplateSecrets(secrets);
      const subjectOverlap = secretList.some((secret) =>
        lockedSubjectId.includes(secret),
      );
      if (subjectOverlap) {
        return compileError(
          secrets,
          'subject_id must not overlap configured secrets',
          'SECRET_IN_SUBJECT',
          'subject_id',
        );
      }
      sanitized.request.subject_id = lockedSubjectId;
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

export const INFO_REQUEST_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/info-request-v1.json',
  title: 'agent-lark-ui info-request template input',
  description:
    'Info Request approval template for PRD v2 §10.7 information gathering. Required evidence: request_id, source_bot (or source_agent), decision { id, title, revision?, url? }, question, missing_context, usage_purpose and candidate_choices (2-8 with unique labels). Defaults to approval buttons [choose_option_1, choose_option_2, reply_in_chat] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: [
    'request_id',
    'decision',
    'question',
    'missing_context',
    'usage_purpose',
    'candidate_choices',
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
    question: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_QUESTION,
      description: 'Concise question / missing-context summary; used as request.summary.',
    },
    missing_context: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_MISSING_CONTEXT,
    },
    usage_purpose: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_USAGE_PURPOSE,
    },
    candidate_choices: {
      type: 'array',
      minItems: MIN_CANDIDATE_CHOICES,
      maxItems: MAX_CANDIDATE_CHOICES,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'when'],
        properties: {
          label: { type: 'string', minLength: 1, maxLength: MAX_CHOICE_LABEL },
          when: { type: 'string', minLength: 1, maxLength: MAX_CHOICE_WHEN },
        },
      },
    },
    existing_info: {
      type: 'array',
      maxItems: MAX_EXISTING_INFO,
      items: { type: 'string', minLength: 1, maxLength: MAX_EXISTING_INFO_ITEM },
    },
    default_assumption: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_DEFAULT_ASSUMPTION,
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
      default: DEFAULT_INFO_REQUEST_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [choose_option_1, choose_option_2, reply_in_chat]; explicit invalid options fail closed. allow_input defaults to false.',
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
        'Defaults to false (Path 1: no remark form on desktop; free-text answers arrive through chat/voice via the reply_in_chat option); true opts into the remark form on desktop.',
    },
  },
});

export const INFO_REQUEST_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_info_request_example_001',
  source_bot: 'ops-lead',
  decision: {
    id: 'IR-001',
    title: 'Confirm production traffic-shaping policy for the new edge nodes',
    revision: 'v1.4',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/71',
  },
  question:
    'Which traffic-shaping policy should the new edge nodes run in production next quarter: strict rate limiting, adaptive shaping, or a staged rollout?',
  missing_context:
    'The policy choice needs the traffic forecast for the holiday window and the rollback runbook; both are unconfirmed and block the rollout plan.',
  usage_purpose:
    'The chosen policy drives the edge-node rollout plan and the capacity forecast for the holiday window.',
  candidate_choices: [
    {
      label: 'Strict rate limiting',
      when: 'Traffic forecast shows sharp holiday spikes; safety over throughput.',
    },
    {
      label: 'Adaptive shaping',
      when: 'Traffic is bursty but bounded; smooth shaping with feedback control.',
    },
    {
      label: 'Staged rollout',
      when: 'Forecast is uncertain; validate on a slice of nodes first.',
    },
  ],
  existing_info: [
    'Capacity forecast v3 draft (pending holiday numbers)',
    'Edge node rollout runbook v2',
  ],
  default_assumption:
    'If no reply arrives before the freeze, the new nodes ship with adaptive shaping and a staged canary slice.',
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

function safeChoiceLabel(secrets, used, index) {
  const seeds = [
    `Candidate ${String.fromCharCode(65 + (index % 26))}`,
    `Choice ${String.fromCharCode(65 + (index % 26))}`,
  ];
  for (const seed of seeds) {
    if (
      seed.trim() !== '' &&
      seed.length <= MAX_CHOICE_LABEL &&
      !SINGLE_LINE_CONTROL_RE.test(seed) &&
      !used.has(seed.trim()) &&
      pickCandidate([seed], secrets, { maxLength: MAX_CHOICE_LABEL }) !== null
    ) {
      return seed.trim();
    }
  }
  const generated =
    generateCandidate(
      {
        alphabet: 'abcdefghijklmnopqrstuvwxyz',
        length: Math.min(16, MAX_CHOICE_LABEL),
        minLength: 1,
        maxLength: MAX_CHOICE_LABEL,
      },
      secrets,
    ) ?? `Candidate${index + 1}`;
  let candidate = generated;
  let suffix = 1;
  while (used.has(candidate) && candidate.length < MAX_CHOICE_LABEL) {
    candidate = `${generated.slice(0, MAX_CHOICE_LABEL - String(suffix).length)}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function buildFallbackInfoRequestExample(secrets) {
  return {
    request_id: safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_info_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['ops-lead', 'safe-bot', 'info-bot']) ?? 'bot',
    decision: {
      id: safeTechIdentifier(
        secrets,
        ['IR-001', 'IR-101', 'IR-EXAMPLE', 'INFO-001'],
        REQUEST_ID_RE,
        MAX_DECISION_ID,
        'IR',
      ),
      title:
        safeText(secrets, [
          'Sanitized info request',
          'Info request approval',
          'Safe info title',
        ]) ?? 'Info request',
      revision: safeTechIdentifier(
        secrets,
        ['v1.0', 'rev-1', 'revision-1'],
        REQUEST_ID_RE,
        MAX_DECISION_REVISION,
        'rev',
      ),
    },
    question:
      safeText(secrets, [
        'Sanitized question.',
        'Safe question.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    missing_context:
      safeText(secrets, [
        'Sanitized missing context.',
        'Safe missing context.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    usage_purpose:
      safeText(secrets, [
        'Sanitized usage purpose.',
        'Safe usage purpose.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    candidate_choices: [
      {
        label: safeChoiceLabel(secrets, new Set(), 0),
        when:
          safeText(secrets, ['Sanitized when.', 'Safe when.', 'Details omitted.']) ??
          'Safe detail.',
      },
      {
        label: safeChoiceLabel(secrets, new Set([safeChoiceLabel(secrets, new Set(), 0)]), 1),
        when:
          safeText(secrets, ['Sanitized when.', 'Safe when.', 'Details omitted.']) ??
          'Safe detail.',
      },
    ],
  };
}

function repairInfoRequestExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackInfoRequestExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_info_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.decision)) {
    return buildFallbackInfoRequestExample(secrets);
  }
  const decision = sanitized.decision;
  if (
    typeof decision.id !== 'string' ||
    !REQUEST_ID_RE.test(decision.id) ||
    SINGLE_LINE_CONTROL_RE.test(decision.id)
  ) {
    decision.id = safeTechIdentifier(
      secrets,
      ['IR-001', 'IR-101', 'IR-EXAMPLE', 'INFO-001'],
      REQUEST_ID_RE,
      MAX_DECISION_ID,
      'IR',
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
        'Sanitized info request',
        'Info request approval',
        'Safe info title',
      ]) ?? 'Info request';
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
    'question',
    MAX_QUESTION,
    secrets,
    ['Sanitized question.', 'Safe question.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'missing_context',
    MAX_MISSING_CONTEXT,
    secrets,
    ['Sanitized missing context.', 'Safe missing context.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'usage_purpose',
    MAX_USAGE_PURPOSE,
    secrets,
    ['Sanitized usage purpose.', 'Safe usage purpose.', 'Details omitted.'],
  );
  repairTechStringList(
    sanitized,
    'existing_info',
    MAX_EXISTING_INFO,
    MAX_EXISTING_INFO_ITEM,
    secrets,
    'Safe info.',
  );
  if (sanitized.default_assumption !== undefined) {
    ensureTechText(
      sanitized,
      'default_assumption',
      MAX_DEFAULT_ASSUMPTION,
      secrets,
      ['Sanitized assumption.', 'Safe assumption.', 'Details omitted.'],
    );
  }

  if (!Array.isArray(sanitized.candidate_choices)) {
    return buildFallbackInfoRequestExample(secrets);
  }
  const usedLabels = new Set();
  sanitized.candidate_choices = sanitized.candidate_choices
    .filter((choice) => isPlainObject(choice))
    .slice(0, MAX_CANDIDATE_CHOICES);
  while (sanitized.candidate_choices.length < MIN_CANDIDATE_CHOICES) {
    sanitized.candidate_choices.push({ label: '', when: '' });
  }
  sanitized.candidate_choices.forEach((choice, index) => {
    let label = choice.label;
    if (
      typeof label !== 'string' ||
      label.trim() === '' ||
      label.length > MAX_CHOICE_LABEL ||
      SINGLE_LINE_CONTROL_RE.test(label)
    ) {
      label = safeChoiceLabel(secrets, usedLabels, index);
    } else {
      const trimmed = label.trim();
      if (usedLabels.has(trimmed)) {
        label = safeChoiceLabel(secrets, usedLabels, index);
      } else {
        label = trimmed;
      }
    }
    choice.label = label;
    usedLabels.add(label);
    ensureTechText(
      choice,
      'when',
      MAX_CHOICE_WHEN,
      secrets,
      ['Sanitized when.', 'Safe when.', 'Details omitted.'],
    );
  });

  if (sanitized.evidence_markdown !== undefined) {
    ensureTechText(
      sanitized,
      'evidence_markdown',
      MAX_EVIDENCE,
      secrets,
      ['Sanitized evidence.', 'Safe evidence.', 'Details omitted.'],
    );
  }
  return sanitized;
}

function sanitizeInfoRequestExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairInfoRequestExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackInfoRequestExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getInfoRequestSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(INFO_REQUEST_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(INFO_REQUEST_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(INFO_REQUEST_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeInfoRequestExample(
      JSON.parse(JSON.stringify(INFO_REQUEST_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const infoRequestTemplate = Object.freeze({
  name: INFO_REQUEST_TEMPLATE,
  version: INFO_REQUEST_SCHEMA_VERSION,
  description:
    'Info Request approval template with missing-context callouts, candidate choices and Card 2.0 blocks rendering; Path 1 allow_input false default.',
  validate: validateInfoRequestInput,
  compile: compileInfoRequestInput,
  getSchema: getInfoRequestSchema,
});
