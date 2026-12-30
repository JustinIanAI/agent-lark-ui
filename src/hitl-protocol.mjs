/**
 * `agent_hitl_v1` — the unified human-in-the-loop decision protocol.
 *
 * One canonical `DecisionRequest` is produced by any AI agent runtime,
 * rendered into a Feishu/Lark Card 2.0, and answered through a
 * `card.action.trigger` callback carrying a structured `action_value`.
 *
 * Outbound cards and events emit `agent_hitl_v1` by default. Incoming
 * callbacks accept both `agent_hitl_v1` and the legacy `orca_hitl_v1` alias so
 * existing cards keep working.
 *
 * Pure functions only: no I/O, no credentials.
 */

import { FEISHU_OPEN_ID_RE, SAFE_ID_RE } from './internal/identifiers.mjs';
import { checkString, isPlainObject, isValidImageKey, issue } from './internal/utils.mjs';
import { normalizeTableSpec } from './table-spec.mjs';

export const PROTOCOL_VERSION = 'agent_hitl_v1';
export const LEGACY_PROTOCOL_VERSION = 'orca_hitl_v1';
export const HITL_PROTOCOL = PROTOCOL_VERSION;
export const SUPPORTED_PROTOCOLS = new Set([PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION]);

export const DECISION_KINDS = Object.freeze(['approval', 'single_choice', 'action_trigger']);

export const URGENCIES = Object.freeze(['normal', 'warning', 'critical']);
export const BUTTON_STYLES = Object.freeze(['primary', 'danger', 'default']);

export const DEFAULT_APPROVAL_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve', label: '✅ 批准', style: 'primary' }),
  Object.freeze({ id: 'reject', label: '❌ 拒绝', style: 'danger' }),
]);

export const REQUEST_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'goal_id',
  'item_id',
  'kind',
  'title',
  'summary',
  'detail_markdown',
  'urgency',
  'expires_at',
  'allow_input',
  'options',
  'images',
  'tables',
  'subject_id',
  'subject_revision',
  'allowed_approvers',
]);

const OPTION_FIELDS = Object.freeze(['id', 'label', 'style', 'payload', 'description', 'button_label', 'recommended']);
const IMAGE_FIELDS = Object.freeze(['img_key', 'alt']);
export const MAX_OPTIONS = 10;
const MAX_APPROVAL_OPTIONS = 4;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;
const MAX_ALLOWED_APPROVERS = 32;

export const REQUEST_ID_RE = SAFE_ID_RE;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

export const LIMITS = Object.freeze({
  source_bot: 64,
  title: 200,
  summary: 4000,
  detail: 20_000,
  optionId: 64,
  optionLabel: 200,
  optionDescription: 1000,
  optionButtonLabel: 32,
  imageKey: 256,
  imageAlt: 200,
  subjectId: 200,
  subjectRevision: 200,
});

export class HitlProtocolError extends Error {
  /**
   * @param {{code: string, path: string, message: string}[]} errors
   */
  constructor(errors) {
    super(`${PROTOCOL_VERSION} validation failed: ${errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')}`);
    this.name = 'HitlProtocolError';
    this.errors = errors;
  }
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string' || !ISO_8601_RE.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function normalizeOptions(errors, request) {
  const { kind, options } = request;

  if (options === undefined || options === null) {
    if (kind === 'approval') {
      return DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option }));
    }
    errors.push(issue('MISSING_OPTIONS', '$.options', `options is required when kind is ${kind}`));
    return [];
  }

  if (!Array.isArray(options)) {
    errors.push(issue('INVALID_TYPE', '$.options', 'must be an array'));
    return [];
  }
  if (options.length === 0) {
    errors.push(issue('INVALID_LENGTH', '$.options', 'must contain at least one option'));
    return [];
  }
  const max = kind === 'approval' ? MAX_APPROVAL_OPTIONS : MAX_OPTIONS;
  if (options.length > max) {
    errors.push(issue('INVALID_LENGTH', '$.options', `must contain at most ${max} options`));
  }
  if (kind === 'approval' && options.length < 2) {
    errors.push(issue('INVALID_LENGTH', '$.options', 'approval requires at least two options'));
  }

  const seen = new Set();
  const normalized = [];
  for (let index = 0; index < options.length; index += 1) {
    const path = `$.options[${index}]`;
    if (!Object.hasOwn(options, index)) {
      errors.push(issue('SPARSE_ARRAY', path, 'sparse array holes are not allowed'));
      continue;
    }
    const option = options[index];
    if (!isPlainObject(option, { allowNullPrototype: false })) {
      errors.push(issue('INVALID_TYPE', path, 'must be an object'));
      continue;
    }
    for (const key of Object.keys(option)) {
      if (!OPTION_FIELDS.includes(key)) {
        errors.push(issue('UNKNOWN_FIELD', `${path}.${key}`, `is not part of ${PROTOCOL_VERSION}`));
      }
    }
    const idValid = checkString(errors, option.id, `${path}.id`, {
      max: LIMITS.optionId,
    });
    if (idValid && option.id.trim() !== option.id) {
      errors.push(issue('INVALID_CONTENT', `${path}.id`, 'must not have surrounding spaces'));
    }
    if (idValid) {
      if (seen.has(option.id)) {
        errors.push(issue('DUPLICATE_OPTION_ID', `${path}.id`, `duplicate option id "${option.id}"`));
      }
      seen.add(option.id);
    }
    checkString(errors, option.label, `${path}.label`, {
      max: LIMITS.optionLabel,
    });
    if (option.style !== undefined && !BUTTON_STYLES.includes(option.style)) {
      errors.push(issue('INVALID_OPTION_STYLE', `${path}.style`, `must be one of ${BUTTON_STYLES.join(', ')}`));
    }
    if (option.description !== undefined) {
      checkString(errors, option.description, `${path}.description`, {
        max: LIMITS.optionDescription,
      });
      if (
        typeof option.description === 'string' &&
        option.description.trim() !== '' &&
        option.description.trim() !== option.description
      ) {
        errors.push(issue('INVALID_CONTENT', `${path}.description`, 'must not have surrounding spaces'));
      }
    }
    if (option.button_label !== undefined) {
      checkString(errors, option.button_label, `${path}.button_label`, {
        max: LIMITS.optionButtonLabel,
      });
      if (
        typeof option.button_label === 'string' &&
        option.button_label.trim() !== '' &&
        option.button_label.trim() !== option.button_label
      ) {
        errors.push(issue('INVALID_CONTENT', `${path}.button_label`, 'must not have surrounding spaces'));
      }
    }
    if (option.recommended !== undefined && typeof option.recommended !== 'boolean') {
      errors.push(issue('INVALID_TYPE', `${path}.recommended`, 'must be a boolean'));
    }

    const entry = {
      id: option.id,
      label: option.label,
      style: option.style ?? 'default',
    };
    if (option.payload !== undefined) entry.payload = option.payload;
    if (option.description !== undefined) {
      entry.description = option.description;
    }
    if (option.button_label !== undefined) {
      entry.button_label = option.button_label;
    }
    if (option.recommended === true) entry.recommended = true;
    normalized.push(entry);
  }

  return normalized;
}

/**
 * Validate and normalize optional Card 2.0 image references.
 *
 * @param {object[]} errors
 * @param {object} input
 * @returns {Array<{img_key: string, alt?: string}>}
 */
function normalizeImages(errors, input) {
  if (!('images' in input) || input.images === null || input.images === undefined) {
    return [];
  }

  const images = input.images;
  if (!Array.isArray(images)) {
    errors.push(issue('INVALID_TYPE', '$.images', 'must be an array'));
    return [];
  }
  if (images.length > MAX_IMAGES) {
    errors.push(issue('INVALID_LENGTH', '$.images', `must contain at most ${MAX_IMAGES} images`));
  }

  const normalized = [];
  for (let index = 0; index < images.length; index += 1) {
    const path = `$.images[${index}]`;
    if (!Object.hasOwn(images, index)) {
      errors.push(issue('SPARSE_ARRAY', path, 'sparse array holes are not allowed'));
      continue;
    }
    const image = images[index];
    if (!isPlainObject(image, { allowNullPrototype: false })) {
      errors.push(issue('INVALID_TYPE', path, 'must be an object'));
      continue;
    }
    for (const key of Object.keys(image)) {
      if (!IMAGE_FIELDS.includes(key)) {
        errors.push(issue('UNKNOWN_FIELD', `${path}.${key}`, `is not part of ${PROTOCOL_VERSION}`));
      }
    }

    if (!('img_key' in image)) {
      errors.push(issue('MISSING_FIELD', `${path}.img_key`, 'is required'));
    } else {
      const validString = checkString(errors, image.img_key, `${path}.img_key`, {
        max: LIMITS.imageKey,
      });
      if (validString && !isValidImageKey(image.img_key)) {
        errors.push(
          issue(
            'INVALID_IMAGE_KEY',
            `${path}.img_key`,
            'must start with "img_" and contain only [A-Za-z0-9._-] (no "..")',
          ),
        );
      }
    }

    const entry = { img_key: image.img_key };
    if (image.alt !== undefined) {
      // Normalize exactly like the renderer: trim first, then validate and
      // store the trimmed value so `normalizeDecisionRequest()` and
      // `buildImageElement()` always agree.
      const altValue = typeof image.alt === 'string' ? image.alt.trim() : image.alt;
      if (checkString(errors, altValue, `${path}.alt`, { max: LIMITS.imageAlt })) {
        entry.alt = altValue;
      }
    }
    normalized.push(entry);
  }

  return normalized;
}

/**
 * Validate and normalize optional Card 2.0 table specs.
 *
 * @param {object[]} errors
 * @param {object} input
 * @returns {object[]}
 */
function normalizeTables(errors, input) {
  if (!('tables' in input) || input.tables === null || input.tables === undefined) {
    return [];
  }

  const tables = input.tables;
  if (!Array.isArray(tables)) {
    errors.push(issue('INVALID_TYPE', '$.tables', 'must be an array'));
    return [];
  }
  if (tables.length > MAX_TABLES) {
    errors.push(issue('INVALID_LENGTH', '$.tables', `must contain at most ${MAX_TABLES} tables`));
  }

  const normalized = [];
  for (let index = 0; index < tables.length; index += 1) {
    const prefix = `$.tables[${index}]`;
    if (!Object.hasOwn(tables, index)) {
      errors.push(issue('SPARSE_ARRAY', prefix, 'sparse array holes are not allowed'));
      continue;
    }
    const table = tables[index];
    try {
      normalized.push(normalizeTableSpec(table));
    } catch (error) {
      if (Array.isArray(error?.errors)) {
        for (const entry of error.errors) {
          const path =
            typeof entry.path === 'string' && entry.path.startsWith('$')
              ? `${prefix}${entry.path.slice(1)}`
              : `${prefix}`;
          errors.push(issue(entry.code, path, entry.message));
        }
      } else {
        errors.push(issue('INVALID_TABLE', prefix, error?.message ?? 'is not a valid TableSpec'));
      }
    }
  }
  return normalized;
}

function normalizeSubjectField(errors, value, path, max) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    errors.push(issue('INVALID_TYPE', path, 'must be a string'));
    return undefined;
  }
  if (SINGLE_LINE_CONTROL_CHAR_RE.test(value)) {
    errors.push(issue('INVALID_CONTENT', path, 'must not contain control characters'));
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    errors.push(issue('INVALID_CONTENT', path, 'must not be blank'));
    return undefined;
  }
  if (trimmed.length > max) {
    errors.push(issue('INVALID_LENGTH', path, `must be at most ${max} characters`));
    return undefined;
  }
  return trimmed;
}

/**
 * Validate and normalize the optional card-level `allowed_approvers`
 * allowlist (REQ-RA-008). Omitted/`undefined` means open-chat approval (no
 * field on the normalized request); an explicit `[]` is rejected
 * fail-closed; items are trimmed, deduplicated, order of first occurrence
 * preserved, bounded to MAX_ALLOWED_APPROVERS, each matching
 * `^ou_[A-Za-z0-9_-]{6,64}$` and control-char free.
 *
 * @param {object[]} errors
 * @param {unknown} value
 * @param {((approverId: string) => boolean) | null} [validateApproverId]
 * @returns {string[] | undefined} normalized array, or undefined when absent
 */
function normalizeAllowedApprovers(errors, value, validateApproverId = null) {
  // BLOCK-2 (Codex R1): ONLY `undefined` is omitted. Explicit `null`,
  // non-arrays and empty arrays fail closed — never silently fall back to
  // open-chat approval.
  if (value === undefined) return undefined;
  if (value === null || !Array.isArray(value)) {
    errors.push(issue('INVALID_TYPE', '$.allowed_approvers', 'must be an array'));
    return undefined;
  }
  if (value.length === 0) {
    errors.push(
      issue('INVALID_REQUEST', '$.allowed_approvers', 'must not be empty; omit the field to allow open-chat approval'),
    );
    return undefined;
  }
  if (value.length > MAX_ALLOWED_APPROVERS) {
    errors.push(
      issue('INVALID_LENGTH', '$.allowed_approvers', `must contain at most ${MAX_ALLOWED_APPROVERS} open ids`),
    );
  }
  const hasCustomValidator = typeof validateApproverId === 'function';
  const normalized = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const path = `$.allowed_approvers[${index}]`;
    if (!Object.hasOwn(value, index)) {
      errors.push(issue('SPARSE_ARRAY', path, 'sparse array holes are not allowed'));
      continue;
    }
    const item = value[index];
    if (typeof item !== 'string') {
      errors.push(issue('INVALID_TYPE', path, 'must be a string'));
      continue;
    }
    const trimmed = item.trim();
    if (SINGLE_LINE_CONTROL_CHAR_RE.test(item) || trimmed === '') {
      errors.push(
        issue(
          'INVALID_CONTENT',
          path,
          hasCustomValidator
            ? 'must be a non-blank approver id without control characters'
            : 'must be a Feishu open_id matching ^ou_[A-Za-z0-9_-]{6,64}$',
        ),
      );
      continue;
    }
    if (hasCustomValidator) {
      let valid = false;
      try {
        valid = validateApproverId(trimmed) === true;
      } catch {
        valid = false;
      }
      if (!valid) {
        errors.push(issue('INVALID_CONTENT', path, 'is not a valid approver id for the active channel'));
        continue;
      }
    } else if (!FEISHU_OPEN_ID_RE.test(trimmed)) {
      errors.push(issue('INVALID_CONTENT', path, 'must be a Feishu open_id matching ^ou_[A-Za-z0-9_-]{6,64}$'));
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Validate and normalize one DecisionRequest.
 *
 * Approval requests may omit `options` (defaults to approve/reject); every
 * other kind requires an explicit non-empty options array.
 *
 * @param {unknown} input
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null }} [options]
 * @returns {{ok: boolean, errors: object[], request: object|null}}
 */
export function validateDecisionRequest(input, options = {}) {
  const validateApproverId = typeof options?.validateApproverId === 'function' ? options.validateApproverId : null;
  const errors = [];
  if (!isPlainObject(input, { allowNullPrototype: false })) {
    return {
      ok: false,
      errors: [issue('INVALID_TYPE', '$', 'DecisionRequest must be a plain object')],
      request: null,
    };
  }

  for (const key of Object.keys(input)) {
    if (!REQUEST_FIELDS.includes(key)) {
      errors.push(issue('UNKNOWN_FIELD', `$.${key}`, `is not part of ${PROTOCOL_VERSION}`));
    }
  }

  if (!('request_id' in input)) {
    errors.push(issue('MISSING_FIELD', '$.request_id', 'is required'));
  } else if (typeof input.request_id !== 'string' || !REQUEST_ID_RE.test(input.request_id)) {
    errors.push(
      issue('INVALID_REQUEST_ID', '$.request_id', 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric'),
    );
  }

  if (!('source_bot' in input)) {
    errors.push(issue('MISSING_FIELD', '$.source_bot', 'is required'));
  } else {
    checkString(errors, input.source_bot, '$.source_bot', {
      max: LIMITS.source_bot,
    });
  }

  if ('goal_id' in input && input.goal_id !== null && input.goal_id !== undefined) {
    if (typeof input.goal_id !== 'string' || input.goal_id.trim() === '') {
      errors.push(issue('INVALID_TYPE', '$.goal_id', 'must be a non-empty string or null'));
    } else if (CONTROL_CHAR_RE.test(input.goal_id)) {
      errors.push(issue('INVALID_CONTENT', '$.goal_id', 'must not contain control characters'));
    }
  }

  if ('item_id' in input && input.item_id !== null && input.item_id !== undefined) {
    if (typeof input.item_id !== 'string' && typeof input.item_id !== 'number') {
      errors.push(issue('INVALID_TYPE', '$.item_id', 'must be a string, number or null'));
    } else if (typeof input.item_id === 'string' && CONTROL_CHAR_RE.test(input.item_id)) {
      errors.push(issue('INVALID_CONTENT', '$.item_id', 'must not contain control characters'));
    }
  }

  if (!('kind' in input)) {
    errors.push(issue('MISSING_FIELD', '$.kind', 'is required'));
  } else if (!DECISION_KINDS.includes(input.kind)) {
    errors.push(issue('INVALID_KIND', '$.kind', `must be one of ${DECISION_KINDS.join(', ')}`));
  }

  if (!('title' in input)) {
    errors.push(issue('MISSING_FIELD', '$.title', 'is required'));
  } else {
    checkString(errors, input.title, '$.title', { max: LIMITS.title });
  }

  if (!('summary' in input)) {
    errors.push(issue('MISSING_FIELD', '$.summary', 'is required'));
  } else {
    checkString(errors, input.summary, '$.summary', { max: LIMITS.summary });
  }

  if ('detail_markdown' in input && input.detail_markdown !== null && input.detail_markdown !== undefined) {
    checkString(errors, input.detail_markdown, '$.detail_markdown', {
      max: LIMITS.detail,
      allowEmpty: true,
    });
  }

  if ('urgency' in input && !URGENCIES.includes(input.urgency)) {
    errors.push(issue('INVALID_URGENCY', '$.urgency', `must be one of ${URGENCIES.join(', ')}`));
  }

  if (
    'expires_at' in input &&
    input.expires_at !== null &&
    input.expires_at !== undefined &&
    !isIsoTimestamp(input.expires_at)
  ) {
    errors.push(issue('INVALID_TIMESTAMP', '$.expires_at', 'must be an ISO-8601 timestamp'));
  }

  if ('allow_input' in input && typeof input.allow_input !== 'boolean') {
    errors.push(issue('INVALID_TYPE', '$.allow_input', 'must be a boolean'));
  }

  if (
    DECISION_KINDS.includes(input.kind) &&
    (errors.length === 0 || !errors.some((entry) => entry.path === '$.kind'))
  ) {
    normalizeOptions(errors, input);
  }

  normalizeImages(errors, input);
  normalizeTables(errors, input);

  const subjectId = normalizeSubjectField(errors, input.subject_id, '$.subject_id', LIMITS.subjectId);
  const subjectRevision = normalizeSubjectField(
    errors,
    input.subject_revision,
    '$.subject_revision',
    LIMITS.subjectRevision,
  );

  const allowedApprovers = normalizeAllowedApprovers(errors, input.allowed_approvers, validateApproverId);

  if (errors.length > 0) {
    errors.sort((left, right) => left.path.localeCompare(right.path) || left.code.localeCompare(right.code));
    return { ok: false, errors, request: null };
  }

  const request = {
    request_id: input.request_id,
    source_bot: input.source_bot,
    goal_id: input.goal_id ?? null,
    item_id: input.item_id ?? null,
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    detail_markdown: input.detail_markdown ?? null,
    urgency: input.urgency ?? 'normal',
    expires_at: input.expires_at ?? null,
    // Path 1 default: plain one-click approval buttons on mobile. Callers
    // that want the remark `form` must opt in with `allow_input: true`.
    allow_input: input.allow_input ?? false,
    options: normalizeOptions([], input),
    images: normalizeImages([], input),
    tables: normalizeTables([], input),
  };
  if (subjectId !== undefined) request.subject_id = subjectId;
  if (subjectRevision !== undefined) {
    request.subject_revision = subjectRevision;
  }
  if (allowedApprovers !== undefined) {
    request.allowed_approvers = allowedApprovers;
  }

  return { ok: true, errors: [], request };
}

/**
 * @param {unknown} input
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null }} [options]
 * @returns {object} normalized DecisionRequest
 * @throws {HitlProtocolError}
 */
export function assertValidDecisionRequest(input, options) {
  const result = validateDecisionRequest(input, options);
  if (!result.ok) throw new HitlProtocolError(result.errors);
  return result.request;
}

/**
 * @param {unknown} input
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null }} [options]
 * @returns {object} normalized DecisionRequest
 */
export function normalizeDecisionRequest(input, options) {
  return assertValidDecisionRequest(input, options);
}

/**
 * Structured callback value embedded in every button.
 *
 * @param {object} request normalized DecisionRequest
 * @param {string} choiceId
 */
export function buildActionValue(request, choiceId) {
  const value = {
    protocol: HITL_PROTOCOL,
    request_id: request.request_id,
    choice_id: choiceId,
    source_bot: request.source_bot,
  };
  if (request.item_id !== null && request.item_id !== undefined) {
    value.item_id = request.item_id;
  }
  if (request.goal_id) value.goal_id = request.goal_id;
  if (request.subject_revision) {
    value.subject_revision = request.subject_revision;
  }
  return value;
}

/**
 * Parse an inbound card action value (button or `select_static` form submit).
 * Returns null when it is not ours or malformed.
 *
 * @param {unknown} value
 * @returns {null | {protocol: string, request_id: string, choice_id?: string, select_field?: string, kind?: string, source_bot: string, item_id: any, goal_id: any, subject_revision?: string}}
 */
export function parseActionValue(value) {
  if (!isPlainObject(value, { allowNullPrototype: false })) return null;
  if (!SUPPORTED_PROTOCOLS.has(value.protocol)) return null;
  if (typeof value.request_id !== 'string' || !REQUEST_ID_RE.test(value.request_id)) {
    return null;
  }
  const hasChoiceId = value.choice_id !== undefined;
  const hasSelectField = value.select_field !== undefined;
  if (!hasChoiceId && !hasSelectField) {
    return null;
  }
  if (hasChoiceId && (typeof value.choice_id !== 'string' || value.choice_id.trim() === '')) {
    return null;
  }
  if (hasSelectField && (typeof value.select_field !== 'string' || value.select_field.trim() === '')) {
    return null;
  }
  /** @type {{protocol: string, request_id: string, choice_id?: string, select_field?: string, kind?: string, source_bot: string, item_id: any, goal_id: any, subject_revision?: string}} */
  const parsed = {
    protocol: value.protocol,
    request_id: value.request_id,
    source_bot: typeof value.source_bot === 'string' ? value.source_bot : '',
    item_id: value.item_id ?? null,
    goal_id: value.goal_id ?? null,
  };
  if (hasChoiceId) {
    parsed.choice_id = value.choice_id;
  }
  if (hasSelectField) {
    parsed.select_field = value.select_field.trim();
  }
  if (typeof value.kind === 'string' && value.kind.trim() !== '') {
    parsed.kind = value.kind.trim();
  }
  if (typeof value.subject_revision === 'string' && value.subject_revision.trim() !== '') {
    parsed.subject_revision = value.subject_revision.trim();
  }
  return parsed;
}
