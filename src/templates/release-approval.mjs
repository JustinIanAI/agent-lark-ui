/**
 * `release-approval` — Built-in PRD v2 §10.6 release gating template.
 *
 * Validates release evidence with self-healing missing/error envelopes,
 * compiles deterministic safe semantic blocks and a Card 2.0 with a
 * verification-gates table and release context, and normalizes an
 * `agent_hitl_v1` DecisionRequest with auto-bound subject identity.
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

export const RELEASE_APPROVAL_TEMPLATE = 'release-approval';
export const RELEASE_APPROVAL_SCHEMA_VERSION = '1.0';

export const DEFAULT_RELEASE_APPROVAL_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'approve_release',
    label: '✅ 放行发布',
    style: 'primary',
  }),
  Object.freeze({
    id: 'hold_release',
    label: '⏸️ 暂缓发布',
    style: 'default',
  }),
  Object.freeze({
    id: 'rollback_release',
    label: '⏪ 回滚版本',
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
const MAX_PROJECT = 120;
const MAX_VERSION = 64;
const MAX_RELEASE_TITLE = 300;
const MAX_REVISION_HEX = 64;
const MAX_URL = 2000;
const MAX_RELEASE_SUMMARY = 4000;
const MAX_RELEASE_PATH = 400;
const MAX_GATE_NAME = 120;
const MAX_GATE_EVIDENCE = 1000;
const MAX_ROLLOUT_PLAN = 2000;
const MAX_ROLLBACK_PLAN = 4000;
const MAX_ACCEPTANCE_EVIDENCE = 4000;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM = 1000;
const MAX_GATES = 8;
const MIN_GATES = 2;
const MAX_EVIDENCE = 20_000;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;
const MAX_TABLE_CELL_CHARS = 10_000;
const GATE_STATUS_LOCALIZED = Object.freeze({
  pass: '通过',
  fail: '未通过',
  pending: '待验证',
});

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'release',
  'verification_gates',
  'rollout_plan',
  'breaking_changes',
  'unresolved_issues',
  'rollback_plan',
  'acceptance_evidence',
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
const RELEASE_FIELDS = Object.freeze([
  'project',
  'version',
  'title',
  'revision',
  'summary',
  'path',
  'url',
]);
const GATE_FIELDS = Object.freeze(['name', 'status', 'evidence']);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const RELEASE_HINT = `Allowed release fields: ${RELEASE_FIELDS.join(', ')}.`;
const GATE_HINT = `Allowed verification_gates fields: ${GATE_FIELDS.join(', ')}.`;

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
  if (isPlainObject(input.release) && typeof rawInput.release?.url === 'string') {
    input.release.url = sanitizeTemplateUrl(rawInput.release.url, secrets);
  }
  for (const field of [
    'rollout_plan',
    'rollback_plan',
    'acceptance_evidence',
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
        'Use a short bot/agent identifier such as "release-bot".',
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

function validateRelease(release, missing, errors) {
  const nestedHint =
    'Provide release: { project, version, title, revision, summary, path?, url? } with revision as a 7-64 hex string.';
  if (release === undefined || release === null) {
    missing.push(missingEntry('release', 'is required', nestedHint));
    missing.push(
      missingEntry('release.project', 'is required', 'Provide release.project.'),
    );
    missing.push(
      missingEntry('release.version', 'is required', 'Provide release.version.'),
    );
    missing.push(
      missingEntry('release.title', 'is required', 'Provide release.title.'),
    );
    missing.push(
      missingEntry('release.revision', 'is required', 'Provide release.revision.'),
    );
    missing.push(
      missingEntry('release.summary', 'is required', 'Provide release.summary.'),
    );
    return null;
  }
  if (!isPlainObject(release)) {
    missing.push(missingEntry('release', 'must be a plain object', nestedHint));
    missing.push(
      missingEntry('release.project', 'is required', 'Provide release.project.'),
    );
    missing.push(
      missingEntry('release.version', 'is required', 'Provide release.version.'),
    );
    missing.push(
      missingEntry('release.title', 'is required', 'Provide release.title.'),
    );
    missing.push(
      missingEntry('release.revision', 'is required', 'Provide release.revision.'),
    );
    missing.push(
      missingEntry('release.summary', 'is required', 'Provide release.summary.'),
    );
    return null;
  }
  for (const key of Object.keys(release)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!RELEASE_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          'release',
          'UNKNOWN_FIELD',
          'is not part of release-approval.release',
          RELEASE_HINT,
        ),
      );
    }
  }

  const project = requiredText(missing, release.project, 'release.project', {
    max: MAX_PROJECT,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/,
    patternWhy: 'must be 1-120 chars of [A-Za-z0-9._/-] starting alphanumeric (no colon/space)',
    hint: 'Provide release.project as a repo/project id, e.g. "agent-lark-ui".',
  });
  const version = requiredText(missing, release.version, 'release.version', {
    max: MAX_VERSION,
    pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
    patternWhy: 'must be 1-64 chars of [A-Za-z0-9._-] starting alphanumeric',
    hint: 'Provide release.version, e.g. "0.8.0".',
  });
  const title = requiredText(missing, release.title, 'release.title', {
    max: MAX_RELEASE_TITLE,
    hint: 'Provide a human release title (max 300 chars).',
  });
  const revision = requiredText(missing, release.revision, 'release.revision', {
    max: MAX_REVISION_HEX,
    pattern: /^[0-9a-fA-F]{7,64}$/,
    patternWhy: 'must be a 7-64 hex string (commit SHA or tag digest)',
    hint: 'Provide release.revision as a commit SHA or tag digest.',
  });
  const summary = requiredText(missing, release.summary, 'release.summary', {
    max: MAX_RELEASE_SUMMARY,
    singleLine: false,
    multiline: true,
    hint: 'Provide release notes / delivery summary (max 4000 chars).',
  });

  let path;
  if (release.path !== undefined) {
    path = optionalText(errors, release.path, 'release.path', {
      max: MAX_RELEASE_PATH,
      hint: 'Provide an optional file path (max 400 chars, single line).',
    });
  }

  let url;
  if (release.url !== undefined) {
    if (typeof release.url !== 'string') {
      errors.push(
      errorEntry(
        'release.url',
        'INVALID_TYPE',
        'must be a string',
        'Provide release.url as an http(s) URL.',
      ),
    );
    } else if (!isHttpUrl(release.url)) {
      errors.push(
        errorEntry(
          'release.url',
          'INVALID_URL',
          'must be an http(s) URL',
          'Provide release.url as a full http(s) URL (max 2000 chars).',
        ),
      );
    } else {
      url = release.url.trim();
    }
  }

  if (
    project === null ||
    version === null ||
    title === null ||
    revision === null ||
    summary === null
  ) {
    return null;
  }
  return { project, version, title, revision, summary, ...(path !== null && path !== undefined ? { path } : {}), ...(url !== undefined ? { url } : {}) };
}

function validateVerificationGates(gates, missing, errors) {
  const hint =
    'Provide verification_gates as an array of 2-8 objects: { name, status, evidence? } with status pass|fail|pending and unique trimmed names.';
  if (gates === undefined || gates === null) {
    missing.push(missingEntry('verification_gates', 'is required', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  if (!Array.isArray(gates)) {
    missing.push(missingEntry('verification_gates', 'must be an array', hint));
    return { list: [], names: [], namesComplete: false, structural: false };
  }
  checkSparseArray(errors, gates, 'verification_gates');
  if (gates.length < MIN_GATES || gates.length > MAX_GATES) {
    missing.push(
      missingEntry(
        'verification_gates',
        `must contain ${MIN_GATES}-${MAX_GATES} gates`,
        hint,
      ),
    );
    return { list: [], names: [], namesComplete: false, structural: false };
  }

  const list = [];
  const names = [];
  const seenNames = new Set();
  let namesComplete = true;

  for (let index = 0; index < gates.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(gates, index)) {
      namesComplete = false;
      continue;
    }
    const prefix = `verification_gates[${index}]`;
    const gate = gates[index];
    if (!isPlainObject(gate)) {
      errors.push(
        errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint),
      );
      namesComplete = false;
      continue;
    }
    for (const key of Object.keys(gate)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!GATE_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          prefix,
          'UNKNOWN_FIELD',
          'is not part of a release-approval verification gate',
          GATE_HINT,
        ),
      );
      }
    }

    let name = null;
    if (gate.name === undefined || gate.name === null) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'is required',
          'Provide verification_gates[].name as a concise unique gate name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (typeof gate.name !== 'string') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must be a string',
          'Provide verification_gates[].name as a concise unique gate name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (gate.name.trim() === '') {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not be blank',
          'Provide verification_gates[].name as a concise unique gate name (1-120 chars).',
        ),
      );
      namesComplete = false;
    } else if (gate.name.length > MAX_GATE_NAME) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          `must be at most ${MAX_GATE_NAME} characters`,
          'Shorten the gate name.',
        ),
      );
      namesComplete = false;
    } else if (SINGLE_LINE_CONTROL_RE.test(gate.name)) {
      missing.push(
        missingEntry(
          `${prefix}.name`,
          'must not contain control characters',
          'Use a plain single-line gate name.',
        ),
      );
      namesComplete = false;
    } else {
      name = gate.name.trim();
      if (seenNames.has(name)) {
      errors.push(
        errorEntry(
          `${prefix}.name`,
          'DUPLICATE_GATE_NAME',
          'gate names must be unique',
          'Give each verification gate a unique name.',
        ),
      );
      } else {
        seenNames.add(name);
      }
    }

    let status = null;
    if (gate.status === undefined || gate.status === null) {
      missing.push(
      missingEntry(
        `${prefix}.status`,
        'is required',
        'Use one of pass, fail, pending.',
      ),
    );
      namesComplete = false;
    } else if (typeof gate.status !== 'string') {
      missing.push(
      missingEntry(
        `${prefix}.status`,
        'must be a string',
        'Use one of pass, fail, pending.',
      ),
    );
      namesComplete = false;
    } else if (!['pass', 'fail', 'pending'].includes(gate.status)) {
      missing.push(
      missingEntry(
        `${prefix}.status`,
        'must be one of pass, fail, pending',
        'Use one of pass, fail, pending.',
      ),
    );
      namesComplete = false;
    } else {
      status = gate.status;
    }

    let evidence;
    if (gate.evidence !== undefined) {
      evidence = optionalText(errors, gate.evidence, `${prefix}.evidence`, {
          max: MAX_GATE_EVIDENCE,
          hint: 'Provide gate evidence (max 1000 chars, single line).',
        });
    }

    if (name !== null) names.push(name);
    if (name !== null && status !== null) {
      const entry = { name, status };
      if (evidence !== null && evidence !== undefined) entry.evidence = evidence;
      list.push(entry);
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
      'Provide a JSON object with request_id, source_bot (or source_agent), release { project, version, title, revision, summary }, verification_gates (2-8), rollout_plan and breaking_changes.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: RELEASE_APPROVAL_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('release', 'template input must be a plain object', hint),
        missingEntry('verification_gates', 'template input must be a plain object', hint),
        missingEntry('rollout_plan', 'template input must be a plain object', hint),
        missingEntry('breaking_changes', 'template input must be a plain object', hint),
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
          'is not part of release-approval',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_release_approval_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_release_approval_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_release_approval_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_release_approval_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_release_approval_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_release_approval_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const release = validateRelease(input.release, missing, errors);
  const gateResult = validateVerificationGates(
    input.verification_gates,
    missing,
    errors,
  );

  const rolloutPlan = requiredText(
    missing,
    input.rollout_plan,
    'rollout_plan',
    {
      max: MAX_ROLLOUT_PLAN,
      singleLine: false,
      multiline: true,
      hint: 'Describe the rollout plan (max 2000 chars).',
    },
  );

  const breakingHint =
    'Provide breaking_changes as up to 20 concise single-line strings (each <= 1000 chars) describing breaking changes or disclosures.';
  let breakingChanges = [];
  if (input.breaking_changes === undefined || input.breaking_changes === null) {
    missing.push(
      missingEntry('breaking_changes', 'is required', breakingHint),
    );
  } else if (!Array.isArray(input.breaking_changes)) {
    // Required array: wrong type is required evidence missing per frozen contract.
    missing.push(
      missingEntry('breaking_changes', 'must be an array', breakingHint),
    );
  } else {
    breakingChanges = requiredStringList(
      missing,
      errors,
      input.breaking_changes,
      'breaking_changes',
      {
        maxItems: MAX_LIST_ITEMS,
        maxItem: MAX_LIST_ITEM,
        hint: breakingHint,
      },
    );
  }

  let unresolvedIssues = [];
  if (input.unresolved_issues !== undefined) {
    unresolvedIssues = optionalStringList(
      errors,
      input.unresolved_issues,
      'unresolved_issues',
      {
        maxItems: MAX_LIST_ITEMS,
        maxItem: MAX_LIST_ITEM,
        hint: 'Provide up to 20 concise unresolved issue strings (each <= 1000 chars).',
      },
    );
  }

  let rollbackPlan = null;
  if (input.rollback_plan !== undefined) {
    rollbackPlan = optionalText(
      errors,
      input.rollback_plan,
      'rollback_plan',
      {
        max: MAX_ROLLBACK_PLAN,
        singleLine: false,
        multiline: true,
        hint: 'Describe the rollback plan (max 4000 chars).',
      },
    );
  }

  let acceptanceEvidence = null;
  if (input.acceptance_evidence !== undefined) {
    acceptanceEvidence = optionalText(
      errors,
      input.acceptance_evidence,
      'acceptance_evidence',
      {
        max: MAX_ACCEPTANCE_EVIDENCE,
        singleLine: false,
        multiline: true,
        hint: 'Provide acceptance evidence (max 4000 chars).',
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
    request_id: requestId ?? 'req_release_approval_probe',
    source_bot: sourceBot ?? 'release-probe',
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
      template: RELEASE_APPROVAL_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: RELEASE_APPROVAL_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_RELEASE_APPROVAL_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(
      `${release.project}@${release.version}: ${release.title}`,
      200,
    ),
    summary: release.summary,
    subject_id: `release:${release.project}@${release.version}`,
    subject_revision: release.revision,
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
      template: RELEASE_APPROVAL_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      release,
      gates: gateResult.list,
      rolloutPlan,
      breakingChanges,
      unresolvedIssues,
      rollbackPlan,
      acceptanceEvidence,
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

export function validateReleaseApprovalInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  const sanitized = sanitizeTemplatePayload(
    {
      ok: true,
      template: RELEASE_APPROVAL_TEMPLATE,
      schema_version: RELEASE_APPROVAL_SCHEMA_VERSION,
    },
    secrets,
  );
  return {
    ok: true,
    template: sanitized.template,
    schema_version: sanitized.schema_version,
  };
}

export function assertValidReleaseApprovalInput(input, context = {}) {
  const result = validateReleaseApprovalInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildBlocks(prepared) {
  const {
    release,
    gates,
    rolloutPlan,
    breakingChanges,
    unresolvedIssues,
    rollbackPlan,
    acceptanceEvidence,
    constraints,
    risks,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const summaryLines = [
    `**Release · ${release.project}@${release.version}** — ${release.title}`,
  ];
  const detailParts = [];
  detailParts.push(`\`${release.revision}\``);
  if (release.url !== undefined) {
    detailParts.push(`[查看发布](${release.url})`);
  } else if (release.path !== undefined) {
    detailParts.push(`\`${release.path}\``);
  }
  summaryLines.push(detailParts.join(' · '));
  summaryLines.push('', release.summary);
  blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

  const hasEvidence = gates.some((gate) => gate.evidence !== undefined);
  const columns = [
    { name: 'gate', display_name: '门禁' },
    { name: 'status', display_name: '状态' },
  ];
  if (hasEvidence) columns.push({ name: 'evidence', display_name: '证据' });
  const rows = gates.map((gate) => {
    const row = {
      gate: gate.name,
      status: GATE_STATUS_LOCALIZED[gate.status],
    };
    if (hasEvidence) row.evidence = gate.evidence ?? '';
    return row;
  });
  blocks.push({
    type: 'table',
    table: {
      title: '验证门禁',
      columns,
      rows,
    },
  });

  if (unresolvedIssues.length > 0) {
    const chunks = chunkMarkdown(
      unresolvedIssues.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'warning',
        title:
          chunks.length === 1
            ? '未解决问题'
            : `未解决问题 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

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
            ? '破坏性变更 / 披露'
            : `破坏性变更 / 披露 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '发布计划',
    markdown: rolloutPlan,
  });

  if (rollbackPlan !== null) {
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '回滚方案',
      markdown: rollbackPlan,
    });
  }

  if (acceptanceEvidence !== null) {
    blocks.push({
      type: 'callout',
      tone: 'success',
      title: '验收证据',
      markdown: acceptanceEvidence,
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
          `[Release Approval · ${request.source_bot}] ${request.title}`,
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
      template: RELEASE_APPROVAL_TEMPLATE,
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

export function compileReleaseApprovalInput(input, context = {}) {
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
      template: RELEASE_APPROVAL_TEMPLATE,
      schema_version: RELEASE_APPROVAL_SCHEMA_VERSION,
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

export const RELEASE_APPROVAL_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/release-approval-v1.json',
  title: 'agent-lark-ui release-approval template input',
  description:
    'Release Approval approval template for PRD v2 §10.6 release gating. Required evidence: request_id, source_bot (or source_agent), release { project, version, title, revision (7-64 hex), summary, path?, url? }, verification_gates (2-8 with status pass|fail|pending), rollout_plan and breaking_changes. subject_id auto-binds to release:<project>@<version> and subject_revision always binds revision. Defaults to approval buttons [approve_release, hold_release, rollback_release] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: [
    'request_id',
    'release',
    'verification_gates',
    'rollout_plan',
    'breaking_changes',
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
    release: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'version', 'title', 'revision', 'summary'],
      properties: {
        project: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_PROJECT,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$',
        },
        version: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_VERSION,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
        },
        title: { type: 'string', minLength: 1, maxLength: MAX_RELEASE_TITLE },
        revision: {
          type: 'string',
          minLength: 7,
          maxLength: MAX_REVISION_HEX,
          pattern: '^[0-9a-fA-F]{7,64}$',
        },
        summary: { type: 'string', minLength: 1, maxLength: MAX_RELEASE_SUMMARY },
        path: { type: 'string', minLength: 1, maxLength: MAX_RELEASE_PATH },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
      },
    },
    verification_gates: {
      type: 'array',
      minItems: MIN_GATES,
      maxItems: MAX_GATES,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'status'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: MAX_GATE_NAME },
          status: { enum: ['pass', 'fail', 'pending'] },
          evidence: { type: 'string', minLength: 1, maxLength: MAX_GATE_EVIDENCE },
        },
      },
    },
    rollout_plan: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ROLLOUT_PLAN,
    },
    breaking_changes: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
    },
    unresolved_issues: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
    },
    rollback_plan: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ROLLBACK_PLAN,
    },
    acceptance_evidence: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ACCEPTANCE_EVIDENCE,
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
      default: DEFAULT_RELEASE_APPROVAL_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_release, hold_release, rollback_release]; explicit invalid options fail closed. allow_input defaults to false.',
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

export const RELEASE_APPROVAL_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_release_approval_example_001',
  source_bot: 'release-bot',
  release: {
    project: 'agent-lark-ui',
    version: '0.8.0',
    title: 'Add the three high-urgency engineering operations templates',
    revision: 'a1b2c3d4e5f6',
    summary:
      'Slice 1 lands the execution-blocked, risk-authorization and release-approval built-in templates with drift-locked skill references and CLI/MCP discovery sync.',
    path: 'src/templates/index.mjs',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/releases/tag/v0.8.0',
  },
  verification_gates: [
    { name: 'CI pipeline', status: 'pass', evidence: 'All 704 tests green in both timezones' },
    { name: 'Security scan', status: 'pass', evidence: '142 files scanned, 0 findings' },
    { name: 'Packaging check', status: 'pending', evidence: 'npm pack dry-run pending' },
  ],
  rollout_plan:
    'Merge Slice 1, tag v0.8.0, and roll docs/SKILL references to the six-template platform.',
  breaking_changes: [],
  unresolved_issues: ['External template collision list grows from 3 to 6 reserved names'],
  rollback_plan:
    'Revert the merge; the three existing built-ins stay byte-compatible and the registry shrinks back to three names.',
  acceptance_evidence: 'Slice 1 gate: both timezone test runs green, leak scan 0 findings.',
  constraints: ['Do not change the protocol or stored request schema'],
  risks: ['A stale hardcoded test list could fail full npm test'],
});

function safeTechIdentifier(secrets, seeds, pattern, maxLength, prefix) {
  return (
    pickCandidate(secrets, seeds, { pattern, maxLength }) ??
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

function buildFallbackReleaseApprovalExample(secrets) {
  return {
    request_id: safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_release_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['release-bot', 'safe-bot', 'ship-bot']) ?? 'bot',
    release: {
      project: safeTechIdentifier(
        secrets,
        ['agent-lark-ui', 'project-x', 'EXAMPLE-PROJECT'],
        /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/,
        MAX_PROJECT,
        'proj',
      ),
      version:
        safeText(secrets, ['0.8.0', 'v1.0.0', 'EXAMPLE-VERSION']) ?? '0.8.0',
      title:
        safeText(secrets, [
          'Sanitized release',
          'Release approval example',
          'Safe release title',
        ]) ?? 'Release example',
      revision: safeTechIdentifier(
        secrets,
        ['a1b2c3d4e5f6', 'deadbeef01', 'EXAMPLE-REV'],
        /^[0-9a-fA-F]{7,64}$/,
        MAX_REVISION_HEX,
        'rev',
      ),
      summary:
        safeText(secrets, [
          'Sanitized release summary.',
          'Safe release summary.',
          'Details omitted.',
        ]) ?? 'Safe content.',
    },
    verification_gates: [
      {
        name:
          safeTechIdentifier(
            secrets,
            ['CI pipeline', 'EXAMPLE-GATE-1'],
            /^.{1,120}$/,
            MAX_GATE_NAME,
            'gate',
          ) ?? 'CI pipeline',
        status: 'pass',
      },
      {
        name:
          safeTechIdentifier(
            secrets,
            ['Security scan', 'EXAMPLE-GATE-2'],
            /^.{1,120}$/,
            MAX_GATE_NAME,
            'gate',
          ) ?? 'Security scan',
        status: 'pass',
      },
    ],
    rollout_plan:
      safeText(secrets, [
        'Sanitized rollout plan.',
        'Safe rollout plan.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    breaking_changes: [
      safeText(secrets, ['Safe disclosure.', 'Sanitized disclosure.']) ??
        'Safe detail.',
    ],
  };
}

function repairReleaseApprovalExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackReleaseApprovalExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_release_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.release)) {
    return buildFallbackReleaseApprovalExample(secrets);
  }
  const release = sanitized.release;
  const projectPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
  if (
    typeof release.project !== 'string' ||
    !projectPattern.test(release.project) ||
    SINGLE_LINE_CONTROL_RE.test(release.project)
  ) {
    release.project = safeTechIdentifier(
      secrets,
      ['agent-lark-ui', 'project-x', 'EXAMPLE-PROJECT'],
      projectPattern,
      MAX_PROJECT,
      'proj',
    );
  }
  if (
    typeof release.version !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(release.version) ||
    SINGLE_LINE_CONTROL_RE.test(release.version)
  ) {
    release.version =
      safeText(secrets, ['0.8.0', 'v1.0.0', 'EXAMPLE-VERSION']) ?? '0.8.0';
  }
  if (
    typeof release.title !== 'string' ||
    release.title.trim() === '' ||
    release.title.length > MAX_RELEASE_TITLE ||
    SINGLE_LINE_CONTROL_RE.test(release.title)
  ) {
    release.title =
      safeText(secrets, [
        'Sanitized release',
        'Release approval example',
        'Safe release title',
      ]) ?? 'Release example';
  }
  const revisionPattern = /^[0-9a-fA-F]{7,64}$/;
  if (
    typeof release.revision !== 'string' ||
    !revisionPattern.test(release.revision) ||
    SINGLE_LINE_CONTROL_RE.test(release.revision)
  ) {
    release.revision = safeTechIdentifier(
      secrets,
      ['a1b2c3d4e5f6', 'deadbeef01', 'EXAMPLE-REV'],
      revisionPattern,
      MAX_REVISION_HEX,
      'rev',
    );
  }
  if (
    typeof release.summary !== 'string' ||
    release.summary.trim() === '' ||
    release.summary.length > MAX_RELEASE_SUMMARY ||
    CONTROL_CHAR_RE.test(release.summary)
  ) {
    release.summary =
      safeText(secrets, [
        'Sanitized release summary.',
        'Safe release summary.',
        'Details omitted.',
      ]) ?? 'Safe content.';
  }
  if (release.path !== undefined) {
    ensureTechText(
      release,
      'path',
      MAX_RELEASE_PATH,
      secrets,
      ['Sanitized path.', 'Safe path.', 'Details omitted.'],
    );
  }
  if (release.url !== undefined && !isSafeHttpUrlValue(release.url, secrets)) {
    const safeUrl = pickSafeUrl(secrets);
    if (safeUrl) release.url = safeUrl;
    else delete release.url;
  }

  if (!Array.isArray(sanitized.verification_gates)) {
    return buildFallbackReleaseApprovalExample(secrets);
  }
  const usedNames = new Set();
  sanitized.verification_gates.forEach((gate, index) => {
    if (!isPlainObject(gate)) return;
    let name = gate.name;
    if (
      typeof name !== 'string' ||
      name.trim() === '' ||
      name.length > MAX_GATE_NAME ||
      SINGLE_LINE_CONTROL_RE.test(name)
    ) {
      name =
        safeTechIdentifier(
          secrets,
          [`EXAMPLE-GATE-${index + 1}`],
          /^.{1,120}$/,
          MAX_GATE_NAME,
          'gate',
        ) ?? `Gate ${index + 1}`;
    } else {
      const trimmed = name.trim();
      if (usedNames.has(trimmed)) {
        name =
          safeTechIdentifier(
            secrets,
            [`EXAMPLE-GATE-${index + 1}`],
            /^.{1,120}$/,
            MAX_GATE_NAME,
            'gate',
          ) ?? `Gate ${index + 1}`;
      } else {
        name = trimmed;
      }
    }
    gate.name = name;
    usedNames.add(name);
    if (gate.status !== 'pass' && gate.status !== 'fail' && gate.status !== 'pending') {
      gate.status = 'pending';
    }
    if (gate.evidence !== undefined) {
      ensureTechText(
        gate,
        'evidence',
        MAX_GATE_EVIDENCE,
        secrets,
        ['Sanitized evidence.', 'Safe evidence.', 'Details omitted.'],
      );
    }
  });

  ensureTechText(
    sanitized,
    'rollout_plan',
    MAX_ROLLOUT_PLAN,
    secrets,
    ['Sanitized rollout plan.', 'Safe rollout plan.', 'Details omitted.'],
  );
  repairTechStringList(
    sanitized,
    'breaking_changes',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe disclosure.',
  );
  repairTechStringList(
    sanitized,
    'unresolved_issues',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe issue.',
  );
  ensureTechText(
    sanitized,
    'rollback_plan',
    MAX_ROLLBACK_PLAN,
    secrets,
    ['Sanitized rollback plan.', 'Safe rollback plan.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'acceptance_evidence',
    MAX_ACCEPTANCE_EVIDENCE,
    secrets,
    ['Sanitized acceptance evidence.', 'Safe acceptance evidence.', 'Details omitted.'],
  );
  repairTechStringList(
    sanitized,
    'constraints',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe constraint.',
  );
  repairTechStringList(
    sanitized,
    'risks',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe risk.',
  );
  return sanitized;
}

function sanitizeReleaseApprovalExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairReleaseApprovalExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackReleaseApprovalExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getReleaseApprovalSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(RELEASE_APPROVAL_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(RELEASE_APPROVAL_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(RELEASE_APPROVAL_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeReleaseApprovalExample(
      JSON.parse(JSON.stringify(RELEASE_APPROVAL_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const releaseApprovalTemplate = Object.freeze({
  name: RELEASE_APPROVAL_TEMPLATE,
  version: RELEASE_APPROVAL_SCHEMA_VERSION,
  description:
    'Release Approval approval template with verification gates table, release identity auto-binding and Card 2.0 blocks rendering.',
  validate: validateReleaseApprovalInput,
  compile: compileReleaseApprovalInput,
  getSchema: getReleaseApprovalSchema,
});
