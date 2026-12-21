/**
 * `contract-change` — Built-in PRD v2 high-frequency approval template.
 *
 * Single source of truth for Contract Change cards: required evidence and
 * self-healing validation, deterministic safe semantic blocks, a normalized
 * `agent_hitl_v1` DecisionRequest and a Card 2.0 renderer. All input and output
 * strings pass through the shared domain-separated sanitizer.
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

export const CONTRACT_CHANGE_TEMPLATE = 'contract-change';
export const CONTRACT_CHANGE_SCHEMA_VERSION = '1.0';

export const DEFAULT_CONTRACT_CHANGE_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'approve_contract',
    label: '✅ 批准契约',
    style: 'primary',
  }),
  Object.freeze({
    id: 'revise_contract',
    label: '✏️ 退回修订',
    style: 'default',
  }),
  Object.freeze({
    id: 'reject_contract',
    label: '❌ 拒绝契约',
    style: 'danger',
  }),
]);

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const FEATURE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_RE = /^[0-9a-fA-F]{7,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_MARKDOWN_URL_RE = /[\s()[\]<>`\\]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCK_MARKDOWN_CHUNK = MAX_BLOCK_MARKDOWN - 256;

const MAX_REQUEST_ID = 128;
const MAX_SOURCE_BOT = 64;
const MAX_PROJECT = 120;
const MAX_FEATURE = 64;
const MAX_TITLE = 300;
const MAX_PATH = 400;
const MAX_URL = 2000;
const MAX_LOCKED_DECISIONS = 4000;
const MAX_SCOPE_IMPACT = 2000;
const MAX_BREAKING = 20;
const MAX_BREAKING_ITEM = 1000;
const MAX_RISKS = 20;
const MAX_RISK_ITEM = 1000;
const MAX_ROLLBACK = 2000;
const MAX_EVIDENCE = 20_000;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'contract',
  'locked_decisions',
  'scope_impact',
  'breaking_changes',
  'risks',
  'rollback_notes',
  'evidence_markdown',
  'images',
  'tables',
  'options',
  'urgency',
  'expires_at',
  'allow_input',
]);
const CONTRACT_FIELDS = Object.freeze([
  'project',
  'feature',
  'title',
  'revision',
  'path',
  'url',
]);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const CONTRACT_HINT = `Allowed contract fields: ${CONTRACT_FIELDS.join(', ')}.`;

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
  if (isPlainObject(input.contract) && typeof rawInput.contract?.url === 'string') {
    input.contract.url = sanitizeTemplateUrl(rawInput.contract.url, secrets);
  }
  for (const field of [
    'locked_decisions',
    'scope_impact',
    'rollback_notes',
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
    minLength = 1,
  } = options;
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (minLength > 0 && value.trim() === '') {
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
        'Use a short bot/agent identifier such as "contract-writer".',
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

function validateContract(contract, missing, errors) {
  const nestedHint =
    'Provide contract: { project, feature, title, revision, path?, url? }.';
  if (contract === undefined || contract === null) {
    missing.push(missingEntry('contract', 'is required', nestedHint));
    missing.push(
      missingEntry('contract.project', 'is required', 'Provide contract.project.'),
    );
    missing.push(
      missingEntry('contract.feature', 'is required', 'Provide contract.feature.'),
    );
    missing.push(
      missingEntry('contract.title', 'is required', 'Provide contract.title.'),
    );
    missing.push(
      missingEntry('contract.revision', 'is required', 'Provide contract.revision.'),
    );
    return null;
  }
  if (!isPlainObject(contract)) {
    missing.push(missingEntry('contract', 'must be a plain object', nestedHint));
    missing.push(
      missingEntry('contract.project', 'is required', 'Provide contract.project.'),
    );
    missing.push(
      missingEntry('contract.feature', 'is required', 'Provide contract.feature.'),
    );
    missing.push(
      missingEntry('contract.title', 'is required', 'Provide contract.title.'),
    );
    missing.push(
      missingEntry('contract.revision', 'is required', 'Provide contract.revision.'),
    );
    return null;
  }
  for (const key of Object.keys(contract)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!CONTRACT_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          'contract',
          'UNKNOWN_FIELD',
          'is not part of contract-change.contract',
          CONTRACT_HINT,
        ),
      );
    }
  }

  const project = requiredText(missing, contract.project, 'contract.project', {
    max: MAX_PROJECT,
    pattern: PROJECT_RE,
    patternWhy: 'must be 1-120 chars of [A-Za-z0-9._/-] starting alphanumeric',
    hint: 'Provide contract.project as a repository/project id, e.g. "acme/service".',
  });
  const feature = requiredText(missing, contract.feature, 'contract.feature', {
    max: MAX_FEATURE,
    pattern: FEATURE_RE,
    patternWhy: 'must be 1-64 chars of [a-z0-9._-] starting lowercase alphanumeric',
    hint: 'Provide contract.feature as a lowercase feature slug, e.g. "scene-templates".',
  });
  const title = requiredText(missing, contract.title, 'contract.title', {
    max: MAX_TITLE,
    hint: 'Provide a concise contract title (max 300 chars).',
  });
  const revision = requiredText(missing, contract.revision, 'contract.revision', {
    max: 64,
    pattern: REVISION_RE,
    patternWhy: 'must be a 7-64 character hex contract/commit revision',
    hint: 'Provide contract.revision as the 7-64 character hex contract SHA or commit SHA.',
  });

  let path = null;
  if (contract.path !== undefined) {
    path = optionalText(errors, contract.path, 'contract.path', {
      max: MAX_PATH,
      hint: 'Provide contract.path as a relative path (max 400 chars, single line).',
    });
  }

  let url = null;
  if (contract.url !== undefined) {
    if (typeof contract.url !== 'string') {
      errors.push(
        errorEntry(
          'contract.url',
          'INVALID_TYPE',
          'must be a string',
          'Provide contract.url as an http(s) URL.',
        ),
      );
    } else if (!isHttpUrl(contract.url)) {
      errors.push(
        errorEntry(
          'contract.url',
          'INVALID_URL',
          'must be an http(s) URL',
          'Provide contract.url as a full http(s) URL (max 2000 chars).',
        ),
      );
    } else {
      url = contract.url.trim();
    }
  }

  if (project === null || feature === null || title === null || revision === null) {
    return null;
  }
  const normalized = { project, feature, title, revision };
  if (path !== null) normalized.path = path;
  if (url !== null) normalized.url = url;
  return normalized;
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
      'Provide a JSON object with request_id, source_bot (or source_agent), contract, locked_decisions and scope_impact.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: CONTRACT_CHANGE_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('contract', 'template input must be a plain object', hint),
        missingEntry('locked_decisions', 'template input must be a plain object', hint),
        missingEntry('scope_impact', 'template input must be a plain object', hint),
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
          'is not part of contract-change',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_contract_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_contract_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_contract_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_contract_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_contract_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_contract_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const contract = validateContract(input.contract, missing, errors);

  const lockedDecisions = requiredText(
    missing,
    input.locked_decisions,
    'locked_decisions',
    {
      max: MAX_LOCKED_DECISIONS,
      singleLine: false,
      multiline: true,
      hint: 'List the locked decisions that the approver is accepting (max 4000 chars).',
    },
  );
  const scopeImpact = requiredText(missing, input.scope_impact, 'scope_impact', {
    max: MAX_SCOPE_IMPACT,
    singleLine: false,
    multiline: true,
    hint: 'Describe scope boundaries and breaking/non-breaking impact (max 2000 chars).',
  });

  let breakingChanges = [];
  if (input.breaking_changes !== undefined) {
    breakingChanges = optionalStringList(
      errors,
      input.breaking_changes,
      'breaking_changes',
      {
        maxItems: MAX_BREAKING,
        maxItem: MAX_BREAKING_ITEM,
        hint: 'Provide up to 20 concise breaking-change strings (each <= 1000 chars).',
      },
    );
  }

  let risks = [];
  if (input.risks !== undefined) {
    risks = optionalStringList(errors, input.risks, 'risks', {
      maxItems: MAX_RISKS,
      maxItem: MAX_RISK_ITEM,
      hint: 'Provide up to 20 concise risk strings (each <= 1000 chars).',
    });
  }

  let rollbackNotes = null;
  if (input.rollback_notes !== undefined) {
    rollbackNotes = optionalText(errors, input.rollback_notes, 'rollback_notes', {
      max: MAX_ROLLBACK,
      singleLine: false,
      multiline: true,
      hint: 'Provide a concise rollback plan (max 2000 chars).',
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
    if (input[field] !== undefined && input[field] !== null) {
      if (!Array.isArray(input[field])) {
        errors.push(
          errorEntry(
            field,
            'INVALID_TYPE',
            'must be an array',
            protocolHint(field),
          ),
        );
      } else if (field === 'images' && input[field].length > MAX_IMAGES) {
        errors.push(
          errorEntry(
            field,
            'INVALID_LENGTH',
            'must contain at most 5 items',
            protocolHint('images'),
          ),
        );
      } else if (field === 'tables' && input[field].length > MAX_TABLES) {
        errors.push(
          errorEntry(
            field,
            'INVALID_LENGTH',
            'must contain at most 3 items',
            protocolHint('tables'),
          ),
        );
      }
    } else if (input[field] === null) {
      errors.push(
        errorEntry(field, 'INVALID_TYPE', 'must be an array', protocolHint(field)),
      );
    }
  }

  const probe = {
    request_id: requestId ?? 'req_contract_probe',
    source_bot: sourceBot ?? 'contract-probe',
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
      template: CONTRACT_CHANGE_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: CONTRACT_CHANGE_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_CONTRACT_CHANGE_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(
      `${contract.project}/${contract.feature}: ${contract.title}`,
      200,
    ),
    summary: lockedDecisions,
    subject_id: `contract:${contract.project}:${contract.feature}`,
    subject_revision: contract.revision,
    options,
    allow_input: input.allow_input !== undefined ? input.allow_input : false,
  };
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
      template: CONTRACT_CHANGE_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      contract,
      lockedDecisions,
      scopeImpact,
      breakingChanges,
      risks,
      rollbackNotes,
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

export function validateContractChangeInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  return {
    ok: true,
    template: CONTRACT_CHANGE_TEMPLATE,
    schema_version: CONTRACT_CHANGE_SCHEMA_VERSION,
  };
}

export function assertValidContractChangeInput(input, context = {}) {
  const result = validateContractChangeInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildBlocks(prepared) {
  const {
    contract,
    lockedDecisions,
    scopeImpact,
    breakingChanges,
    risks,
    rollbackNotes,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const linkParts = [`\`${contract.revision}\``];
  if (contract.url !== undefined) {
    linkParts.push(`[查看契约](${contract.url})`);
  } else if (contract.path !== undefined) {
    linkParts.push(`\`${contract.path}\``);
  }
  blocks.push({
    type: 'summary',
    markdown: [
      `**Contract · ${contract.project}/${contract.feature}** — ${contract.title}`,
      linkParts.join(' · '),
      '',
      lockedDecisions,
    ].join('\n'),
  });

  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '范围与影响',
    markdown: scopeImpact,
  });

  if (breakingChanges.length > 0) {
    const chunks = chunkMarkdown(
      breakingChanges.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'warning',
        title:
          chunks.length === 1
            ? '破坏性变更'
            : `破坏性变更 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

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

  if (rollbackNotes !== null) {
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '回滚预案',
      markdown: rollbackNotes,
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
          `[Contract Change · ${request.source_bot}] ${request.title}`,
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

function compileError(secrets, why, code = 'COMPILE_ERROR') {
  return sanitizeDiagnostics(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: CONTRACT_CHANGE_TEMPLATE,
      missing: [],
      errors: [
        errorEntry(
          '$',
          code,
          sanitizeTemplateDiagnostic(why, secrets),
          'Fix template input so it compiles within the safe semantic blocks limits.',
        ),
      ],
    },
    secrets,
  );
}

export function compileContractChangeInput(input, context = {}) {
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
      template: CONTRACT_CHANGE_TEMPLATE,
      schema_version: CONTRACT_CHANGE_SCHEMA_VERSION,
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

export const CONTRACT_CHANGE_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/contract-change-v1.json',
  title: 'agent-lark-ui contract-change template input',
  description:
    'Contract Change / Gate 1 approval template for PRD v2 high-frequency scene approval. Required evidence: request_id, source_bot (or source_agent), contract { project, feature, title, revision, path?, url? }, locked_decisions and scope_impact. Defaults to approval buttons [approve_contract, revise_contract, reject_contract] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: ['request_id', 'contract', 'locked_decisions', 'scope_impact'],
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
    contract: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'feature', 'title', 'revision'],
      properties: {
        project: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PROJECT,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$',
        },
        feature: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_FEATURE,
          pattern: '^[a-z0-9][a-z0-9._-]{0,63}$',
        },
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE },
        revision: {
          type: 'string',
          pattern: '^[0-9a-fA-F]{7,64}$',
        },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PATH,
          description: 'Optional single-line repository path.',
        },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
      },
    },
    locked_decisions: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_LOCKED_DECISIONS,
      description: 'Summary of locked decisions; used as request.summary.',
    },
    scope_impact: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_SCOPE_IMPACT,
      description: 'Scope boundaries plus breaking and non-breaking impact.',
    },
    breaking_changes: {
      type: 'array',
      maxItems: MAX_BREAKING,
      items: { type: 'string', minLength: 1, maxLength: MAX_BREAKING_ITEM },
    },
    risks: {
      type: 'array',
      maxItems: MAX_RISKS,
      items: { type: 'string', minLength: 1, maxLength: MAX_RISK_ITEM },
    },
    rollback_notes: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ROLLBACK,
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
      default: DEFAULT_CONTRACT_CHANGE_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_contract, revise_contract, reject_contract]; explicit invalid options fail closed. allow_input defaults to false.',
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

export const CONTRACT_CHANGE_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_contract_change_example_001',
  source_bot: 'contract-writer',
  contract: {
    project: 'JustinIanAI/agent-lark-ui',
    feature: 'scene-templates',
    title: 'Add built-in contract-change and tech-decision scene templates',
    revision:
      'd8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4',
    path: 'specs/features/scene-templates-and-external-loader/04-contract.md',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/blob/main/specs/features/scene-templates-and-external-loader/04-contract.md',
  },
  locked_decisions:
    'Adopt the frozen Slice 1 capsule contract: built-in scene templates, shared domain-separated sanitizer, and unchanged agent_hitl_v1 protocol semantics.',
  scope_impact:
    'Adds built-in templates and template discovery/schema integration. Existing pr-review behavior and protocol fields remain backward compatible.',
  rollback_notes:
    'Revert the Slice 1 template registration and docs commit; no store migration is required.',
});

function safeContractIdentifier(secrets, seeds, pattern, maxLength, prefix) {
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

function safeContractRevision(secrets) {
  return safeContractIdentifier(
    secrets,
    [
      '0123456789abcdef0123456789abcdef',
      'fedcba9876543210fedcba9876543210',
      'abcdefabcdefabcdefabcdefabcdefab',
    ],
    REVISION_RE,
    64,
    'abc123',
  );
}

function ensureContractExampleText(container, field, max, secrets, candidates) {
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
  if (safe) {
    container[field] = safe.slice(0, max);
  } else if (typeof value === 'string') {
    container[field] = value.slice(0, max);
  }
}

function buildFallbackContractExample(secrets) {
  return {
    request_id: safeContractIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_contract_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['contract-writer', 'safe-bot', 'review-bot']) ??
      'bot',
    contract: {
      project: safeContractIdentifier(
        secrets,
        [
          'example/project',
          'sample/project',
          'repo/service',
          'acme/service',
        ],
        PROJECT_RE,
        MAX_PROJECT,
        'example/',
      ),
      feature: safeContractIdentifier(
        secrets,
        ['example-feature', 'sample-feature', 'feature', 'sample'],
        FEATURE_RE,
        MAX_FEATURE,
        'feature',
      ),
      title:
        safeText(secrets, [
          'Sanitized contract change',
          'Contract change approval',
          'Safe contract title',
        ]) ?? 'Contract title',
      revision: safeContractRevision(secrets),
    },
    locked_decisions:
      safeText(secrets, [
        'Sanitized minimal example.',
        'Safe approved decisions.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    scope_impact:
      safeText(secrets, [
        'Sanitized scope impact.',
        'No unsafe impact details.',
        'Safe scope.',
      ]) ?? 'Safe content.',
  };
}

function repairContractChangeExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackContractExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id) ||
    !REQUEST_ID_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeContractIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_contract_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.contract)) return buildFallbackContractExample(secrets);
  const contract = sanitized.contract;
  if (
    typeof contract.project !== 'string' ||
    SINGLE_LINE_CONTROL_RE.test(contract.project) ||
    !PROJECT_RE.test(contract.project)
  ) {
    contract.project = safeContractIdentifier(
      secrets,
      ['example/project', 'sample/project', 'repo/service', 'acme/service'],
      PROJECT_RE,
      MAX_PROJECT,
      'example/',
    );
  }
  if (
    typeof contract.feature !== 'string' ||
    SINGLE_LINE_CONTROL_RE.test(contract.feature) ||
    !FEATURE_RE.test(contract.feature)
  ) {
    contract.feature = safeContractIdentifier(
      secrets,
      ['example-feature', 'sample-feature', 'feature', 'sample'],
      FEATURE_RE,
      MAX_FEATURE,
      'feature',
    );
  }
  if (
    typeof contract.title !== 'string' ||
    contract.title.trim() === '' ||
    contract.title.length > MAX_TITLE ||
    SINGLE_LINE_CONTROL_RE.test(contract.title)
  ) {
    contract.title =
      safeText(secrets, [
        'Sanitized contract change',
        'Contract change approval',
        'Safe contract title',
      ]) ?? 'Contract title';
  }
  if (
    typeof contract.revision !== 'string' ||
    SINGLE_LINE_CONTROL_RE.test(contract.revision) ||
    !REVISION_RE.test(contract.revision)
  ) {
    contract.revision = safeContractRevision(secrets);
  }
  if (contract.path !== undefined) {
    if (
      typeof contract.path !== 'string' ||
      contract.path.trim() === '' ||
      contract.path.length > MAX_PATH ||
      SINGLE_LINE_CONTROL_RE.test(contract.path)
    ) {
      delete contract.path;
    }
  }
  if (contract.url !== undefined && !isSafeHttpUrlValue(contract.url, secrets)) {
    const safeUrl = pickSafeUrl(secrets);
    if (safeUrl) contract.url = safeUrl;
    else delete contract.url;
  }
  ensureContractExampleText(
    sanitized,
    'locked_decisions',
    MAX_LOCKED_DECISIONS,
    secrets,
    ['Sanitized minimal example.', 'Safe approved decisions.', 'Details omitted.'],
  );
  ensureContractExampleText(
    sanitized,
    'scope_impact',
    MAX_SCOPE_IMPACT,
    secrets,
    ['Sanitized scope impact.', 'No unsafe impact details.', 'Safe scope.'],
  );
  return sanitized;
}

function sanitizeContractChangeExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairContractChangeExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackContractExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getContractChangeSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(CONTRACT_CHANGE_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(CONTRACT_CHANGE_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(CONTRACT_CHANGE_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeContractChangeExample(
      JSON.parse(JSON.stringify(CONTRACT_CHANGE_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const contractChangeTemplate = Object.freeze({
  name: CONTRACT_CHANGE_TEMPLATE,
  version: CONTRACT_CHANGE_SCHEMA_VERSION,
  description:
    'Contract Change / Gate 1 approval template with self-healing evidence validation and Card 2.0 blocks rendering.',
  validate: validateContractChangeInput,
  compile: compileContractChangeInput,
  getSchema: getContractChangeSchema,
});
