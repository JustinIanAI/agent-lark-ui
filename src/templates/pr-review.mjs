/**
 * `pr-review` — first-class PR Review / Gate 2 approval template.
 *
 * This module is the single source of truth for the PR Review card contract:
 *   - required evidence (PR identity, verdict, CI state) and optional evidence
 *     slots (review, checks, risks, diff/evidence markdown, images, tables)
 *   - fail-closed, self-healing validation that returns structured
 *     `MISSING_REQUIRED_EVIDENCE` JSON so an agent knows exactly what to gather
 *   - compilation to the safe semantic `blocks[]` IR and a Card 2.0 with the
 *     shared three-tier adaptive button renderer
 *   - a normalized `DecisionRequest` compatible with `HitlRequestStore` and
 *     the existing `agent_hitl_v1` callback handler
 *   - a self-describing JSON Schema + minimal example via `getSchema()`
 */

import {
  validateBlocks,
} from '../blocks.mjs';
import { fitsCardBudget } from '../card-budget.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks, sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import {
  HITL_PROTOCOL,
  validateDecisionRequest,
} from '../hitl-protocol.mjs';
import {
  ComposerError,
  composeDecisionSurface,
  composeDecisionSurfaceSync,
} from '../ui-composer.mjs';
import {
  generateCandidate,
  isSafeHttpUrlValue,
  pickCandidate,
  pickSafeUrl,
  safeText,
} from './example-safe.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
  sanitizeTemplateUrl,
} from './sanitize.mjs';

export const PR_REVIEW_TEMPLATE = 'pr-review';
export const PR_REVIEW_SCHEMA_VERSION = '1.0';

export const PR_CI_STATES = Object.freeze([
  'passed',
  'failed',
  'pending',
  'unknown',
]);
export const PR_REVIEW_STATES = Object.freeze([
  'approved',
  'changes_requested',
  'commented',
  'pending',
]);

export const DEFAULT_PR_REVIEW_OPTIONS = Object.freeze([
  Object.freeze({ id: 'approve_merge', label: '✅ 批准合并', style: 'primary' }),
  Object.freeze({ id: 'hold', label: '⏸️ 暂缓合并', style: 'danger' }),
]);

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEAD_SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_MARKDOWN_URL_RE = /[\s()[\]<>`\\]/;

const MAX_VERDICT_SUMMARY = 4000;
const MAX_PR_TITLE = 300;
const MAX_URL = 2000;
const MAX_CI_SUMMARY = 1000;
const MAX_REVIEW_SUMMARY = 2000;
const MAX_CHECK_NAME = 200;
const MAX_CHECK_STATUS = 64;
const MAX_CHECK_DETAIL = 2000;
const MAX_CHECKS = 50;
const MAX_RISKS = 20;
const MAX_RISK_TEXT = 2000;
// Fair-share risk preservation (Slice 2): when the combined risk text is
// large, cap each risk item to an equal share of a safe markdown budget so a
// single huge risk cannot starve later risk items before the budget guard runs.
// Byte-based (UTF-8 JSON bytes — the measure card_byte_limit uses) so
// multi-byte risks (CJK/emoji) cannot silently overflow the byte budget.
const RISKS_FAIR_SHARE_THRESHOLD = 12_000;
const RISKS_FAIR_SHARE_BUDGET = 24_000;
const MAX_EVIDENCE = 20_000;
const MAX_PLAN_SUMMARY = 4000;
const MAX_CHANGE_HIGHLIGHTS = 20;
const MAX_HIGHLIGHT_MODULE = 200;
const MAX_HIGHLIGHT_SUMMARY = 1000;
const MAX_HIGHLIGHT_FILES = 20;
const MAX_HIGHLIGHT_FILE = 500;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'pr',
  'verdict_summary',
  'ci_status',
  'options',
  'review',
  'checks',
  'risks',
  'diff_summary',
  'evidence_markdown',
  'images',
  'tables',
  'urgency',
  'expires_at',
  'allow_input',
  'review_bug_matrix',
  'review_links',
  'review_rounds',
  'plan_summary',
  'change_highlights',
]);

const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;

const CI_TONES = Object.freeze({
  passed: 'success',
  failed: 'danger',
  pending: 'warning',
  unknown: 'info',
});

const REVIEW_TONES = Object.freeze({
  approved: 'success',
  changes_requested: 'danger',
  commented: 'info',
  pending: 'warning',
});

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
      `${result?.template ?? PR_REVIEW_TEMPLATE} template validation failed (${result?.code ?? 'INVALID_TEMPLATE_INPUT'}): ${detail}`,
    );
    this.name = 'TemplateValidationError';
    this.code = result?.code ?? 'INVALID_TEMPLATE_INPUT';
    this.template = result?.template ?? PR_REVIEW_TEMPLATE;
    this.missing = result?.missing ?? [];
    this.errors = result?.errors ?? [];
    this.result = result;
  }
}

function isPlainObject(value) {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value)
  ) {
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

function hasControlChar(value) {
  return typeof value === 'string' && CONTROL_CHAR_RE.test(value);
}

function hasSingleLineControl(value) {
  return typeof value === 'string' && SINGLE_LINE_CONTROL_RE.test(value);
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
      const safeKey = sanitizeTemplateText(key, secrets);
      Object.defineProperty(cloned, safeKey, {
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

function sanitizeInput(input, secrets) {
  if (!isPlainObject(input)) return input;
  const cloned = sanitizeInputValue(input, secrets);
  if (isPlainObject(cloned.pr) && typeof input.pr?.url === 'string') {
    cloned.pr.url = sanitizeTemplateUrl(input.pr.url, secrets);
  }
  if (isPlainObject(cloned.review) && typeof input.review?.url === 'string') {
    cloned.review.url = sanitizeTemplateUrl(input.review.url, secrets);
  }
  for (const field of ['verdict_summary', 'diff_summary', 'evidence_markdown', 'plan_summary']) {
    if (typeof cloned[field] === 'string') {
      cloned[field] = normalizeMultiline(cloned[field]);
    }
  }
  if (Array.isArray(cloned.review_rounds)) {
    for (const round of cloned.review_rounds) {
      if (isPlainObject(round) && typeof round.url === 'string') {
        round.url = sanitizeTemplateUrl(round.url, secrets);
      }
    }
  }
  if (isPlainObject(cloned.ci_status) && typeof cloned.ci_status.summary === 'string') {
    cloned.ci_status.summary = normalizeMultiline(cloned.ci_status.summary);
  }
  if (isPlainObject(cloned.review) && typeof cloned.review.summary === 'string') {
    cloned.review.summary = normalizeMultiline(cloned.review.summary);
  }
  return cloned;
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

function truncateText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * Fair-share risk preservation (Slice 2): when the combined risk text is
 * large, cap each risk item to an equal share of a safe markdown budget so a
 * single huge risk cannot starve later risk items before the budget guard runs.
 * Byte-based (UTF-8 JSON bytes — the measure card_byte_limit uses) so a
 * multi-byte risk (CJK/emoji) cannot silently overflow the byte budget.
 * Surrogate-safe: a cut landing on a high surrogate whose partner follows
 * backs off one code point; the output never contains an unpaired surrogate.
 *
 * @param {string[]} risks normalized risk strings
 * @returns {string[]} risks capped to a fair share when the total is large
 */
function capRisksToFairShare(risks) {
  if (risks.length === 0) return risks;
  const lineBytes = (text) =>
    Buffer.byteLength(JSON.stringify({ c: `- ${text}` }), 'utf8');
  const totalBytes = risks.reduce((sum, risk) => sum + lineBytes(risk), 0);
  if (totalBytes <= RISKS_FAIR_SHARE_THRESHOLD) return risks;
  const share = Math.max(128, Math.floor(RISKS_FAIR_SHARE_BUDGET / risks.length));
  return risks.map((risk) => {
    if (lineBytes(risk) <= share) return risk;
    let end = risk.length;
    while (end > 1) {
      let cut = end;
      const last = risk.charCodeAt(cut - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        const next = risk.charCodeAt(cut);
        if (next >= 0xdc00 && next <= 0xdfff) cut -= 1;
      }
      const candidate = risk.slice(0, cut);
      if (lineBytes(`${candidate}…`) <= share) return `${candidate}…`;
      end = Math.max(1, Math.floor(end / 2));
    }
    return '…';
  });
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (
    value.trim() === '' ||
    value.trim() !== value ||
    value.length > MAX_URL ||
    hasControlChar(value) ||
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

function checkRequiredString(missing, value, field, { max, hint, singleLine = false }) {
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
  if (singleLine ? hasSingleLineControl(value) : hasControlChar(value)) {
    missing.push(
      missingEntry(field, 'must not contain control characters', hint),
    );
    return null;
  }
  return value.trim();
}

function checkOptionalString(
  errors,
  value,
  field,
  { max, hint, allowEmpty = true, singleLine = false },
) {
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (!allowEmpty && value.trim() === '') {
    errors.push(errorEntry(field, 'INVALID_CONTENT', 'must not be blank', hint));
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
  if (singleLine ? hasSingleLineControl(value) : hasControlChar(value)) {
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
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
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

function validatePr(pr, missing, errors) {
  if (pr === undefined || pr === null) {
    missing.push(
      missingEntry(
        'pr',
        'is required',
        'Provide pr: { repo, number, title, url, head_sha }.',
      ),
    );
    return null;
  }
  if (!isPlainObject(pr)) {
    missing.push(
      missingEntry(
        'pr',
        'must be a plain object',
        'Provide pr: { repo, number, title, url, head_sha }.',
      ),
    );
    return null;
  }
  const allowed = ['repo', 'number', 'title', 'url', 'head_sha'];
  for (const key of Object.keys(pr)) {
    if (!allowed.includes(key)) {
      errors.push(
        errorEntry(
          'pr',
          'UNKNOWN_FIELD',
          'is not part of pr-review.pr',
          `Allowed pr fields: ${allowed.join(', ')}.`,
        ),
      );
    }
  }

  const repo = checkRequiredString(missing, pr.repo, 'pr.repo', {
    max: 200,
    singleLine: true,
    hint: 'Provide the repository as "owner/name", e.g. "acme/service".',
  });
  let number = null;
  if (pr.number === undefined || pr.number === null) {
    missing.push(
      missingEntry(
        'pr.number',
        'is required',
        'Provide the pull request number as a positive integer.',
      ),
    );
  } else if (
    typeof pr.number !== 'number' ||
    !Number.isInteger(pr.number) ||
    pr.number < 1
  ) {
    missing.push(
      missingEntry(
        'pr.number',
        'must be a positive integer',
        'Provide the pull request number, e.g. 123.',
      ),
    );
  } else {
    number = pr.number;
  }
  const title = checkRequiredString(missing, pr.title, 'pr.title', {
    max: MAX_PR_TITLE,
    singleLine: true,
    hint: 'Provide the pull request title.',
  });
  let url = null;
  if (pr.url === undefined || pr.url === null) {
    missing.push(
      missingEntry(
        'pr.url',
        'is required',
        'Provide the full https:// URL of the pull request.',
      ),
    );
  } else if (!isHttpUrl(pr.url)) {
    missing.push(
      missingEntry(
        'pr.url',
        'must be an http(s) URL',
        'Provide the full https:// URL of the pull request.',
      ),
    );
  } else {
    url = pr.url.trim();
  }
  let headSha = null;
  if (pr.head_sha === undefined || pr.head_sha === null) {
    missing.push(
      missingEntry(
        'pr.head_sha',
        'is required',
        'Provide the 7-40 character hex commit SHA at the PR head.',
      ),
    );
  } else if (typeof pr.head_sha !== 'string' || !HEAD_SHA_RE.test(pr.head_sha)) {
    missing.push(
      missingEntry(
        'pr.head_sha',
        'must be a 7-40 character hex commit SHA',
        'Provide the commit SHA at the PR head, e.g. "8b2a3eb".',
      ),
    );
  } else {
    headSha = pr.head_sha;
  }

  if (
    repo === null ||
    number === null ||
    title === null ||
    url === null ||
    headSha === null
  ) {
    return null;
  }
  return { repo, number, title, url, headSha };
}

function validateSourceBot(input, missing) {
  const hasSourceBot = input.source_bot !== undefined;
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
  if (raw.length > 64) {
    missing.push(
      missingEntry(
        field,
        'must be at most 64 characters',
        'Use a short bot/agent identifier such as "pr-reviewer".',
      ),
    );
    return null;
  }
  if (hasSingleLineControl(raw)) {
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

function validateCiStatus(ci, missing, errors) {
  if (ci === undefined || ci === null) {
    missing.push(
      missingEntry(
        'ci_status',
        'is required',
        'Provide ci_status: { state: "passed"|"failed"|"pending"|"unknown", summary: string }.',
      ),
    );
    return null;
  }
  if (!isPlainObject(ci)) {
    missing.push(
      missingEntry(
        'ci_status',
        'must be a plain object',
        'Provide ci_status: { state, summary }.',
      ),
    );
    return null;
  }
  const allowed = ['state', 'summary'];
  for (const key of Object.keys(ci)) {
    if (!allowed.includes(key)) {
      errors.push(
        errorEntry(
          'ci_status',
          'UNKNOWN_FIELD',
          'is not part of ci_status',
          'Allowed ci_status fields: state, summary.',
        ),
      );
    }
  }
  let state = null;
  if (ci.state === undefined || ci.state === null) {
    missing.push(
      missingEntry(
        'ci_status.state',
        'is required',
        `Provide ci_status.state as one of ${PR_CI_STATES.join('|')}.`,
      ),
    );
  } else if (typeof ci.state !== 'string' || !PR_CI_STATES.includes(ci.state)) {
    missing.push(
      missingEntry(
        'ci_status.state',
        `must be one of ${PR_CI_STATES.join(', ')}`,
        `Provide ci_status.state as one of ${PR_CI_STATES.join('|')}.`,
      ),
    );
  } else {
    state = ci.state;
  }
  const summary = checkRequiredString(missing, ci.summary, 'ci_status.summary', {
    max: MAX_CI_SUMMARY,
    hint: 'Summarize the current CI status in one concise line.',
  });
  if (state === null || summary === null) return null;
  return { state, summary };
}

function validateReview(review, errors) {
  if (review === undefined || review === null) return null;
  if (!isPlainObject(review)) {
    errors.push(
      errorEntry(
        'review',
        'INVALID_TYPE',
        'must be a plain object',
        'Provide review: { status, reviewer?, summary?, url? }.',
      ),
    );
    return null;
  }
  const allowed = ['status', 'reviewer', 'summary', 'url'];
  for (const key of Object.keys(review)) {
    if (!allowed.includes(key)) {
      errors.push(
        errorEntry(
          'review',
          'UNKNOWN_FIELD',
          'is not part of review',
          `Allowed review fields: ${allowed.join(', ')}.`,
        ),
      );
    }
  }
  let valid = true;
  let status = null;
  if (typeof review.status !== 'string' || !PR_REVIEW_STATES.includes(review.status)) {
    errors.push(
      errorEntry(
        'review.status',
        'INVALID_REVIEW_STATUS',
        `must be one of ${PR_REVIEW_STATES.join(', ')}`,
        'Provide review.status as one of approved|changes_requested|commented|pending.',
      ),
    );
    valid = false;
  } else {
    status = review.status;
  }

  let reviewer;
  if (review.reviewer !== undefined && review.reviewer !== null) {
    if (typeof review.reviewer !== 'string') {
      errors.push(
        errorEntry(
          'review.reviewer',
          'INVALID_TYPE',
          'must be a string',
          'Provide the reviewer login/name, e.g. "octocat".',
        ),
      );
      valid = false;
    } else if (review.reviewer.trim() !== '') {
      const value = checkOptionalString(errors, review.reviewer, 'review.reviewer', {
        max: 64,
        singleLine: true,
        hint: 'Provide the reviewer login/name (max 64 chars).',
      });
      if (value === null) valid = false;
      else reviewer = value;
    }
  }

  let summary;
  if (review.summary !== undefined && review.summary !== null) {
    if (typeof review.summary !== 'string') {
      errors.push(
        errorEntry(
          'review.summary',
          'INVALID_TYPE',
          'must be a string',
          'Provide a concise review summary.',
        ),
      );
      valid = false;
    } else {
      const value = checkOptionalString(errors, review.summary, 'review.summary', {
        max: MAX_REVIEW_SUMMARY,
        hint: 'Provide a concise review summary (max 2000 chars).',
      });
      if (value === null && review.summary.trim() !== '') valid = false;
      else if (value !== null) summary = value;
    }
  }

  let url;
  if (review.url !== undefined && review.url !== null) {
    if (typeof review.url !== 'string') {
      errors.push(
        errorEntry(
          'review.url',
          'INVALID_TYPE',
          'must be a string',
          'Provide the review URL as an http(s) URL.',
        ),
      );
      valid = false;
    } else if (review.url.trim() !== '' && !isHttpUrl(review.url)) {
      errors.push(
        errorEntry(
          'review.url',
          'INVALID_URL',
          'must be an http(s) URL',
          'Provide the full https:// URL of the review.',
        ),
      );
      valid = false;
    } else if (review.url.trim() !== '') {
      url = review.url.trim();
    }
  }

  if (!valid || status === null) return null;
  const normalized = { status };
  if (reviewer !== undefined) normalized.reviewer = reviewer;
  if (summary !== undefined) normalized.summary = summary;
  if (url !== undefined) normalized.url = url;
  return normalized;
}

function validateChecks(checks, errors) {
  if (checks === undefined || checks === null) return [];
  if (!Array.isArray(checks)) {
    errors.push(
      errorEntry(
        'checks',
        'INVALID_TYPE',
        'must be an array',
        'Provide checks as an array of { name, status, detail? }.',
      ),
    );
    return [];
  }
  if (checks.length > MAX_CHECKS) {
    errors.push(
      errorEntry(
        'checks',
        'INVALID_LENGTH',
        `must contain at most ${MAX_CHECKS} checks`,
        'Summarize the most important checks.',
      ),
    );
  }
  const normalized = [];
  for (let checkIndex = 0; checkIndex < checks.length; checkIndex += 1) {
    const prefix = `checks[${checkIndex}]`;
    if (!Object.prototype.hasOwnProperty.call(checks, checkIndex)) {
      errors.push(
        errorEntry(
          prefix,
          'SPARSE_ARRAY',
          'sparse array holes are not allowed',
          'Provide a dense checks array with no empty slots.',
        ),
      );
      continue;
    }
    const check = checks[checkIndex];
    if (!isPlainObject(check)) {
      errors.push(
        errorEntry(
          prefix,
          'INVALID_TYPE',
          'must be a plain object',
          'Provide each check as { name, status, detail? }.',
        ),
      );
      return;
    }
    const allowed = ['name', 'status', 'detail'];
    for (const key of Object.keys(check)) {
      if (!allowed.includes(key)) {
        errors.push(
          errorEntry(
            prefix,
            'UNKNOWN_FIELD',
            'is not part of a check',
            `Allowed check fields: ${allowed.join(', ')}.`,
          ),
        );
      }
    }
    let name = null;
    if (typeof check.name !== 'string' || check.name.trim() === '') {
      errors.push(
        errorEntry(
          `${prefix}.name`,
          'MISSING_FIELD',
          'must be a non-blank string',
          'Provide the check name, e.g. "unit-tests".',
        ),
      );
    } else if (check.name.length > MAX_CHECK_NAME || hasSingleLineControl(check.name)) {
      errors.push(
        errorEntry(
          `${prefix}.name`,
          'INVALID_CONTENT',
          `must be at most ${MAX_CHECK_NAME} chars without control characters`,
          'Use a short check name.',
        ),
      );
    } else {
      name = check.name.trim();
    }
    let status = null;
    if (typeof check.status !== 'string' || check.status.trim() === '') {
      errors.push(
        errorEntry(
          `${prefix}.status`,
          'MISSING_FIELD',
          'must be a non-blank string',
          'Provide the check status, e.g. "passed" or "failed".',
        ),
      );
    } else if (
      check.status.length > MAX_CHECK_STATUS ||
      hasSingleLineControl(check.status)
    ) {
      errors.push(
        errorEntry(
          `${prefix}.status`,
          'INVALID_CONTENT',
          `must be at most ${MAX_CHECK_STATUS} chars without control characters`,
          'Use a short status label.',
        ),
      );
    } else {
      status = check.status.trim();
    }
    let detail;
    if (check.detail !== undefined && check.detail !== null) {
      if (typeof check.detail !== 'string') {
        errors.push(
          errorEntry(
            `${prefix}.detail`,
            'INVALID_TYPE',
            'must be a string',
            'Provide a short detail string.',
          ),
        );
      } else if (check.detail.length > MAX_CHECK_DETAIL || hasSingleLineControl(check.detail)) {
        errors.push(
          errorEntry(
            `${prefix}.detail`,
            'INVALID_CONTENT',
            `must be at most ${MAX_CHECK_DETAIL} chars without control characters`,
            'Shorten the check detail.',
          ),
        );
      } else if (check.detail.trim() !== '') {
        detail = check.detail.trim();
      }
    }
    if (name !== null && status !== null) {
      const entry = { name, status };
      if (detail !== undefined) entry.detail = detail;
      normalized.push(entry);
    }
  }
  return normalized;
}

function validateRisks(risks, errors) {
  if (risks === undefined || risks === null) return [];
  if (!Array.isArray(risks)) {
    errors.push(
      errorEntry(
        'risks',
        'INVALID_TYPE',
        'must be an array of strings',
        'Provide risks as an array of short warning strings.',
      ),
    );
    return [];
  }
  if (risks.length > MAX_RISKS) {
    errors.push(
      errorEntry(
        'risks',
        'INVALID_LENGTH',
        `must contain at most ${MAX_RISKS} risks`,
        'Keep only the most important risks.',
      ),
    );
  }
  const normalized = [];
  for (let riskIndex = 0; riskIndex < risks.length; riskIndex += 1) {
    const field = `risks[${riskIndex}]`;
    if (!Object.prototype.hasOwnProperty.call(risks, riskIndex)) {
      errors.push(
        errorEntry(
          field,
          'SPARSE_ARRAY',
          'sparse array holes are not allowed',
          'Provide a dense risks array with no empty slots.',
        ),
      );
      continue;
    }
    const risk = risks[riskIndex];
    if (typeof risk !== 'string' || risk.trim() === '') {
      errors.push(
        errorEntry(
          field,
          'INVALID_CONTENT',
          'must be a non-blank string',
          'Provide each risk as a concise string.',
        ),
      );
    } else if (risk.length > MAX_RISK_TEXT || hasSingleLineControl(risk)) {
      errors.push(
        errorEntry(
          field,
          'INVALID_CONTENT',
          `must be at most ${MAX_RISK_TEXT} chars without control characters`,
          'Shorten the risk description.',
        ),
      );
    } else {
      normalized.push(risk.trim());
    }
  }
  return capRisksToFairShare(normalized);
}

function validateTextSlot(value, field, errors, { hint }) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.push(errorEntry(field, 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (value.length > MAX_EVIDENCE) {
    errors.push(
      errorEntry(
        field,
        'INVALID_LENGTH',
        `must be at most ${MAX_EVIDENCE} characters`,
        hint,
      ),
    );
    return null;
  }
  if (hasControlChar(value)) {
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
  const trimmed = value.trim();
  return trimmed === '' ? null : value.trim();
}

/**
 * Validate optional `review_rounds[]` (REQ-W35-001). Delegates to the safe
 * semantic block validator (`review_round_matrix` rounds schema) so the block
 * IR and the template share one fail-closed contract.
 */
function validateReviewRounds(value, errors) {
  if (value === undefined || value === null) return null;
  const block = { type: 'review_round_matrix', rounds: value };
  const result = validateBlocks([block]);
  if (!result.ok) {
    for (const entry of result.errors) {
      let field = 'review_rounds';
      if (typeof entry.path === 'string') {
        const match = /^\$\[\d+\]\.rounds(.*)$/.exec(entry.path);
        if (match) field = `review_rounds${match[1]}`;
      }
      errors.push(
        errorEntry(
          field,
          entry.code,
          entry.message,
          'Provide review_rounds as 1-4 dense records { round, verdict, p0, p1, p2, resolved: { p0, p1, p2 }, url } with non-negative integers and http(s) urls.',
        ),
      );
    }
    return null;
  }
  return value;
}

function validatePlanSummary(value, errors) {
  if (value === undefined || value === null) return null;
  const hint = 'Provide plan_summary as a string (max 4000 chars) without control characters.';
  if (typeof value !== 'string') {
    errors.push(errorEntry('plan_summary', 'INVALID_TYPE', 'must be a string', hint));
    return null;
  }
  if (value.length > MAX_PLAN_SUMMARY) {
    errors.push(
      errorEntry(
        'plan_summary',
        'INVALID_LENGTH',
        `must be at most ${MAX_PLAN_SUMMARY} characters`,
        hint,
      ),
    );
    return null;
  }
  if (hasControlChar(value)) {
    errors.push(
      errorEntry(
        'plan_summary',
        'INVALID_CONTENT',
        'must not contain control characters',
        hint,
      ),
    );
    return null;
  }
  return normalizeMultiline(value);
}

function validateChangeHighlights(value, errors) {
  if (value === undefined || value === null) return null;
  const hint =
    'Provide change_highlights as up to 20 objects { module, summary, files? } with non-blank strings.';
  if (!Array.isArray(value)) {
    errors.push(errorEntry('change_highlights', 'INVALID_TYPE', 'must be an array', hint));
    return null;
  }
  if (value.length > MAX_CHANGE_HIGHLIGHTS) {
    errors.push(
      errorEntry(
        'change_highlights',
        'INVALID_LENGTH',
        `must contain at most ${MAX_CHANGE_HIGHLIGHTS} entries`,
        hint,
      ),
    );
  }
  let valid = value.length <= MAX_CHANGE_HIGHLIGHTS;
  const normalized = [];
  for (let index = 0; index < value.length; index += 1) {
    const prefix = `change_highlights[${index}]`;
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      errors.push(
        errorEntry(
          prefix,
          'INVALID_TYPE',
          'sparse array holes are not allowed',
          hint,
        ),
      );
      valid = false;
      continue;
    }
    const entry = value[index];
    if (!isPlainObject(entry)) {
      errors.push(errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint));
      valid = false;
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!['module', 'summary', 'files'].includes(key)) {
        errors.push(
          errorEntry(
            `${prefix}.${key}`,
            'UNKNOWN_FIELD',
            'is not part of a change highlight',
            'Allowed highlight fields: module, summary, files.',
          ),
        );
        valid = false;
      }
    }
    let moduleValue = null;
    if (!Object.prototype.hasOwnProperty.call(entry, 'module')) {
      errors.push(errorEntry(`${prefix}.module`, 'INVALID_LENGTH', 'is required', hint));
      valid = false;
    } else if (typeof entry.module !== 'string') {
      errors.push(
        errorEntry(`${prefix}.module`, 'INVALID_TYPE', 'must be a string', hint),
      );
      valid = false;
    } else if (entry.module.trim() === '') {
      errors.push(
        errorEntry(`${prefix}.module`, 'INVALID_CONTENT', 'must not be blank', hint),
      );
      valid = false;
    } else if (entry.module.length > MAX_HIGHLIGHT_MODULE) {
      errors.push(
        errorEntry(
          `${prefix}.module`,
          'INVALID_LENGTH',
          `must be at most ${MAX_HIGHLIGHT_MODULE} characters`,
          hint,
        ),
      );
      valid = false;
    } else if (hasControlChar(entry.module)) {
      errors.push(
        errorEntry(
          `${prefix}.module`,
          'INVALID_CONTENT',
          'must not contain control characters',
          hint,
        ),
      );
      valid = false;
    } else {
      moduleValue = entry.module.trim();
    }
    let summaryValue = null;
    if (!Object.prototype.hasOwnProperty.call(entry, 'summary')) {
      errors.push(errorEntry(`${prefix}.summary`, 'INVALID_LENGTH', 'is required', hint));
      valid = false;
    } else if (typeof entry.summary !== 'string') {
      errors.push(
        errorEntry(`${prefix}.summary`, 'INVALID_TYPE', 'must be a string', hint),
      );
      valid = false;
    } else if (entry.summary.trim() === '') {
      errors.push(
        errorEntry(`${prefix}.summary`, 'INVALID_CONTENT', 'must not be blank', hint),
      );
      valid = false;
    } else if (entry.summary.length > MAX_HIGHLIGHT_SUMMARY) {
      errors.push(
        errorEntry(
          `${prefix}.summary`,
          'INVALID_LENGTH',
          `must be at most ${MAX_HIGHLIGHT_SUMMARY} characters`,
          hint,
        ),
      );
      valid = false;
    } else if (hasControlChar(entry.summary)) {
      errors.push(
        errorEntry(
          `${prefix}.summary`,
          'INVALID_CONTENT',
          'must not contain control characters',
          hint,
        ),
      );
      valid = false;
    } else {
      summaryValue = entry.summary.trim();
    }
    let filesValue;
    if (Object.prototype.hasOwnProperty.call(entry, 'files')) {
      if (!Array.isArray(entry.files)) {
        errors.push(
          errorEntry(`${prefix}.files`, 'INVALID_TYPE', 'must be an array', hint),
        );
        valid = false;
      } else {
        if (entry.files.length > MAX_HIGHLIGHT_FILES) {
          errors.push(
            errorEntry(
              `${prefix}.files`,
              'INVALID_LENGTH',
              `must contain at most ${MAX_HIGHLIGHT_FILES} files`,
              hint,
            ),
          );
          valid = false;
        }
        const files = [];
        entry.files.forEach((file, fileIndex) => {
          const filePath = `${prefix}.files[${fileIndex}]`;
          if (!Object.prototype.hasOwnProperty.call(entry.files, fileIndex)) {
            errors.push(
              errorEntry(
                filePath,
                'INVALID_TYPE',
                'sparse array holes are not allowed',
                hint,
              ),
            );
            valid = false;
            return;
          }
          if (typeof file !== 'string') {
            errors.push(errorEntry(filePath, 'INVALID_TYPE', 'must be a string', hint));
            valid = false;
            return;
          }
          if (file.trim() === '') {
            errors.push(
              errorEntry(filePath, 'INVALID_CONTENT', 'must not be blank', hint),
            );
            valid = false;
            return;
          }
          if (file.length > MAX_HIGHLIGHT_FILE) {
            errors.push(
              errorEntry(
                filePath,
                'INVALID_LENGTH',
                `must be at most ${MAX_HIGHLIGHT_FILE} characters`,
                hint,
              ),
            );
            valid = false;
            return;
          }
          if (hasControlChar(file)) {
            errors.push(
              errorEntry(
                filePath,
                'INVALID_CONTENT',
                'must not contain control characters',
                hint,
              ),
            );
            valid = false;
            return;
          }
          if (
            file.startsWith('/') ||
            file.includes('\\') ||
            /(^|\/)\.\.($|\/)/.test(file)
          ) {
            errors.push(
              errorEntry(
                filePath,
                'INVALID_CONTENT',
                'must be a repo-relative path without leading "/", ".." segments, or backslashes',
                'Provide files such as src/blocks.mjs.',
              ),
            );
            valid = false;
            return;
          }
          files.push(file.trim());
        });
        if (entry.files.length <= MAX_HIGHLIGHT_FILES) filesValue = files;
      }
    }
    if (valid && moduleValue !== null && summaryValue !== null) {
      const item = { module: moduleValue, summary: summaryValue };
      if (filesValue !== undefined) item.files = filesValue;
      normalized.push(item);
    }
  }
  return valid ? normalized : null;
}

const LOW_SIGNAL_PLACEHOLDERS = new Set([
  'n/a',
  'na',
  'tbd',
  'todo',
  'none',
  'null',
  'ok',
  'lgtm',
  'done',
  'fix',
  'update',
  'wip',
  '同上',
  '无',
  '略',
  '看diff',
  'see diff',
  '...',
]);

const LOW_SIGNAL_DIFF_SEP_CHARS = new Set([
  ',', ';', '|', '·', '、', '，', '。', ':', '：', '(', ')', '[', ']',
  '<', '>', '*', '_', '—', '/',
]);
const LOW_SIGNAL_DIFF_FILES_STATES = new Set([
  'changed', 'added', 'deleted', 'modified', 'renamed',
]);
const LOW_SIGNAL_DIFF_LINES_STATES = new Set([
  'changed', 'added', 'deleted', 'modified', 'inserted', 'removed',
]);

/**
 * Linear-time `\s` check matching the JS whitespace class used by the frozen
 * LOW_SIGNAL_SUMMARY token grammar.
 */
function isLowSignalWhitespace(code) {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isLowSignalSep(char) {
  return isLowSignalWhitespace(char.codePointAt(0)) || LOW_SIGNAL_DIFF_SEP_CHARS.has(char);
}

function skipLowSignalSep(text, start) {
  let index = start;
  while (index < text.length && isLowSignalSep(text[index])) index += 1;
  return index;
}

function skipLowSignalWhitespace(text, start) {
  let index = start;
  while (index < text.length && isLowSignalWhitespace(text.charCodeAt(index))) {
    index += 1;
  }
  return index;
}

function consumeLowSignalDigits(text, start) {
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 0x30 || code > 0x39) break;
    index += 1;
  }
  return index;
}

function matchLowSignalDiffToken(text, start) {
  const first = text[start];
  if (first === '+' || first === '-') {
    const end = consumeLowSignalDigits(text, start + 1);
    if (end === start + 1) return null;
    // The original grammar permits adjacent tokens, so `+12 1 file changed`
    // can tokenize as `+12` + `1 file changed`. When at least two digits are
    // present and the last digit begins a recognized numeric token, stop the
    // sign token one digit early; otherwise consume the whole digit run.
    if (end - (start + 1) >= 2 && matchLowSignalDiffToken(text, end - 1) !== null) {
      return end - 1;
    }
    return end;
  }
  const firstCode = text.charCodeAt(start);
  if (firstCode < 0x30 || firstCode > 0x39) return null;
  const afterDigits = consumeLowSignalDigits(text, start);
  const afterSpace = skipLowSignalWhitespace(text, afterDigits);
  if (afterSpace === afterDigits) return null;
  const wordAt = afterSpace;
  const startsWord = (word) => text.startsWith(word, wordAt);

  if (startsWord('file')) {
    const afterWord = wordAt + (startsWord('files') ? 5 : 4);
    const stateStart = skipLowSignalWhitespace(text, afterWord);
    if (stateStart === afterWord) return null;
    for (const state of LOW_SIGNAL_DIFF_FILES_STATES) {
      if (text.startsWith(state, stateStart)) return stateStart + state.length;
    }
    return null;
  }
  if (startsWord('line')) {
    const afterWord = wordAt + (startsWord('lines') ? 5 : 4);
    const stateStart = skipLowSignalWhitespace(text, afterWord);
    if (stateStart === afterWord) return null;
    for (const state of LOW_SIGNAL_DIFF_LINES_STATES) {
      if (text.startsWith(state, stateStart)) return stateStart + state.length;
    }
    return null;
  }
  if (startsWord('insertion')) {
    const afterWord = wordAt + (startsWord('insertions') ? 10 : 9);
    const parenAt = skipLowSignalWhitespace(text, afterWord);
    if (text.startsWith('(+)', parenAt)) return parenAt + 3;
    if (text[parenAt] === '(') return null;
    return afterWord;
  }
  if (startsWord('deletion')) {
    const afterWord = wordAt + (startsWord('deletions') ? 9 : 8);
    const parenAt = skipLowSignalWhitespace(text, afterWord);
    if (text.startsWith('(-)', parenAt)) return parenAt + 3;
    if (text[parenAt] === '(') return null;
    return afterWord;
  }
  return null;
}

/**
 * Linear-time (O(n)) recognizer for the frozen closed diff-stat token
 * grammar. Equivalent to the former full-string regex
 * `^(?:SEP)*(?:TOKEN)(?:(?:SEP)*(?:TOKEN))*(?:SEP)*$` without nested
 * quantifiers (ReDoS-safe). SEP and TOKEN starts are disjoint (+/-/digit vs.
 * punctuation/whitespace); the only variable-width token boundary is a
 * signed digit run that may split before the final digit to begin a numeric
 * token, which `matchLowSignalDiffToken` resolves deterministically.
 */
function isLowSignalDiffStatsOnly(text) {
  let index = 0;
  let tokens = 0;
  const length = text.length;
  while (index < length) {
    index = skipLowSignalSep(text, index);
    if (index >= length) break;
    const next = matchLowSignalDiffToken(text, index);
    if (next === null || next <= index) return false;
    tokens += 1;
    index = next;
  }
  return tokens > 0;
}

function classifyLowSignalField(rawText) {
  const text = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  const visible = text
    .replace(/```[A-Za-z0-9_+-]*/g, '')
    .replace(/^\s*[-*>]\s+/gm, '')
    .replace(/[#*_~`|\[\]()>]/g, '')
    .replace(/[\s,，。.;；:：!！?？、\-—…]/g, '');
  if (!/[\p{L}\p{N}]/u.test(visible)) return 'empty';
  const urlRe = /https?:\/\/[^\s<>()\[\]`]+/g;
  const withoutUrls = text.replace(urlRe, ' ');
  if (withoutUrls !== text) {
    const remainder = withoutUrls.replace(
      /[\s,;|·、，。:：\-—/()\[\]<>*_`]+/g,
      '',
    );
    if (remainder === '') return 'bare_url_only';
  }
  if (isLowSignalDiffStatsOnly(text)) return 'diff_stats_only';
  if (Array.from(visible).length <= 4) return 'trivial_text';
  const lowerCollapsed = text
    .toLowerCase()
    .replace(/[`*_~#>|\[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const trimmedPunct = lowerCollapsed.replace(/[.,;:!?，。；：！？、—…]+$/g, '').trim();
  if (
    LOW_SIGNAL_PLACEHOLDERS.has(lowerCollapsed) ||
    LOW_SIGNAL_PLACEHOLDERS.has(trimmedPunct)
  ) {
    return 'trivial_text';
  }
  return null;
}

/**
 * Deterministic LOW_SIGNAL_SUMMARY detector (REQ-W35-006). Examines only the
 * explicitly supplied optional detail fields in canonical order
 * `plan_summary`, `change_highlights`, `diff_summary`, `evidence_markdown`.
 * Never throws and never blocks.
 *
 * @param {object} fields
 * @returns {{code: string, reason: string, field: string, message: string, suggestion: string}[]}
 */
export function detectLowSignalSummary(fields) {
  const warnings = [];
  if (!isPlainObject(fields)) return warnings;
  const canonicalFields = [
    'plan_summary',
    'change_highlights',
    'diff_summary',
    'evidence_markdown',
  ];
  for (const field of canonicalFields) {
    if (fields[field] === undefined || fields[field] === null) continue;
    let rawText;
    try {
      if (field === 'change_highlights') {
        rawText = Array.isArray(fields.change_highlights)
          ? fields.change_highlights
              .map((entry) => `${entry?.module ?? ''}：${entry?.summary ?? ''}`)
              .join('\n')
          : String(fields.change_highlights ?? '');
      } else {
        rawText = String(fields[field] ?? '');
      }
      const reason = classifyLowSignalField(rawText);
      if (reason === null) continue;
      warnings.push({
        code: 'LOW_SIGNAL_SUMMARY',
        reason,
        field,
        message: `Summary/detail field "${field}" is low-signal (${reason}); provide concrete plan points and per-module change highlights.`,
        suggestion:
          'Provide plan_summary and change_highlights[] with human-readable plan points and module-level changes.',
      });
    } catch {
      // The detector never throws.
    }
  }
  return warnings;
}

function validateInternal(rawInput, secrets = []) {
  const missing = [];
  const errors = [];
  const input = sanitizeInput(rawInput, secrets);

  if (!isPlainObject(input)) {
    const hint =
      'Provide a JSON object with request_id, source_bot (or source_agent), pr, verdict_summary and ci_status.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: PR_REVIEW_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('pr', 'template input must be a plain object', hint),
        missingEntry('verdict_summary', 'template input must be a plain object', hint),
        missingEntry('ci_status', 'template input must be a plain object', hint),
      ],
    };
  }

  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          '$',
          'UNKNOWN_FIELD',
          'is not part of pr-review',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_pr_review_123".',
      ),
    );
  } else if (
    typeof input.request_id !== 'string' ||
    !REQUEST_ID_RE.test(input.request_id)
  ) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_pr_review_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing);
  const pr = validatePr(input.pr, missing, errors);
  const verdictSummary = checkRequiredString(
    missing,
    input.verdict_summary,
    'verdict_summary',
    {
      max: MAX_VERDICT_SUMMARY,
      hint: 'Provide a concise 1-3 line review conclusion for the approver.',
    },
  );
  const ciStatus = validateCiStatus(input.ci_status, missing, errors);

  // Validate optional slots even when required fields are missing so the
  // caller gets one complete self-healing report.
  const review = validateReview(input.review, errors);
  const checks = validateChecks(input.checks, errors);
  const risks = validateRisks(input.risks, errors);
  const diffSummary = validateTextSlot(
    input.diff_summary,
    'diff_summary',
    errors,
    { hint: 'Provide a markdown diff summary (max 20000 chars).' },
  );
  const evidenceMarkdown = validateTextSlot(
    input.evidence_markdown,
    'evidence_markdown',
    errors,
    { hint: 'Provide markdown evidence (max 20000 chars).' },
  );

  // UX-006 (Slice 2): review_bug_matrix + review_links are additive optional
  // evidence slots. Validation reuses the safe-blocks IR validators so
  // malformed matrix/link evidence fails closed through this structured report.
  const reviewBugMatrix = validateReviewBugMatrix(input.review_bug_matrix, errors);
  const reviewLinks = validateReviewLinks(input.review_links, errors);
  const reviewRounds = validateReviewRounds(input.review_rounds, errors);
  if (
    input.review_rounds !== undefined &&
    input.review_rounds !== null &&
    input.review_bug_matrix !== undefined &&
    input.review_bug_matrix !== null
  ) {
    errors.push(
      errorEntry(
        'review_rounds',
        'CONFLICTING_REVIEW_EVIDENCE',
        'review_rounds cannot be combined with review_bug_matrix',
        'Provide either review_rounds or review_bug_matrix, not both.',
      ),
    );
  }
  const planSummary = validatePlanSummary(input.plan_summary, errors);
  const changeHighlights = validateChangeHighlights(input.change_highlights, errors);

  if (input.options !== undefined) {
    if (!Array.isArray(input.options)) {

      missing.push(
        missingEntry(
          'options',
          'must be an array of 2-4 options when provided; omit options to use the defaults',
          protocolHint('options'),
        ),
      );
    } else {
      for (let index = 0; index < input.options.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(input.options, index)) {
          missing.push(
            missingEntry(
              `options[${index}]`,
              'sparse array holes are not allowed',
              protocolHint('options'),
            ),
          );
        }
      }
    }
  }

  for (const field of ['images', 'tables']) {
    const value = input[field];
    if (!Array.isArray(value)) continue;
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

  if (missing.length > 0) {
    const result = {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: PR_REVIEW_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }

  const detailParts = [];
  if (diffSummary !== null) detailParts.push(diffSummary);
  if (evidenceMarkdown !== null) detailParts.push(evidenceMarkdown);
  let detailMarkdown = detailParts.join('\n\n---\n\n');
  if (detailMarkdown.length > MAX_EVIDENCE) {
    detailMarkdown = `${detailMarkdown.slice(0, MAX_EVIDENCE - 1)}…`;
  }
  if (detailMarkdown.trim() === '') detailMarkdown = null;

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_PR_REVIEW_OPTIONS.map((option) => ({ ...option }));

  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(
      `${pr.repo}#${pr.number}: ${pr.title}`,
      200,
    ),
    summary: verdictSummary,
    subject_id: `pr:${pr.repo}#${pr.number}`,
    subject_revision: pr.headSha,
    options,
    allow_input: input.allow_input !== undefined ? input.allow_input : false,
  };
  if (detailMarkdown !== null) candidate.detail_markdown = detailMarkdown;
  if (input.goal_id !== undefined) candidate.goal_id = input.goal_id;
  if (input.item_id !== undefined) candidate.item_id = input.item_id;
  if (input.urgency !== undefined) candidate.urgency = input.urgency;
  if (input.expires_at !== undefined) candidate.expires_at = input.expires_at;
  if (input.images !== undefined) candidate.images = input.images;
  if (input.tables !== undefined) candidate.tables = input.tables;

  const priorErrors = errors.splice(0, errors.length);
  const protocolResult = validateDecisionRequest(candidate);
  const protocolMissing = [];
  const protocolErrors = [];
  if (!protocolResult.ok) {
    for (const entry of protocolResult.errors) {
      const diagnostic = sanitizeProtocolDiagnostic(entry);
      const field = diagnostic.field;
      if (
        field === 'options' ||
        field.startsWith('options.') ||
        field.startsWith('options[')
      ) {
        protocolMissing.push(
          missingEntry(field, diagnostic.why, protocolHint('options')),
        );
      } else {
        const topField =
          field === '$' ? '$' : field.split('.')[0].split('[')[0];
        protocolErrors.push(
          errorEntry(
            field,
            diagnostic.code,
            diagnostic.why,
            protocolHint(topField),
          ),
        );
      }
    }
  }
  const allErrors = [...priorErrors, ...protocolErrors];
  if (protocolMissing.length > 0) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: PR_REVIEW_TEMPLATE,
      missing: protocolMissing,
      ...(allErrors.length > 0 ? { errors: allErrors } : {}),
    };
  }
  if (allErrors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: PR_REVIEW_TEMPLATE,
      missing: [],
      errors: allErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      pr,
      verdictSummary,
      ciStatus,
      review,
      checks,
      risks,
      diffSummary,
      evidenceMarkdown,
      reviewBugMatrix,
      reviewLinks,
      reviewRounds,
      planSummary,
      changeHighlights,
      rawDetailFields: {
        plan_summary:
          input.plan_summary !== undefined && input.plan_summary !== null
            ? input.plan_summary
            : null,
        change_highlights:
          input.change_highlights !== undefined && input.change_highlights !== null
            ? input.change_highlights
            : null,
        diff_summary:
          input.diff_summary !== undefined && input.diff_summary !== null
            ? input.diff_summary
            : null,
        evidence_markdown:
          input.evidence_markdown !== undefined && input.evidence_markdown !== null
            ? input.evidence_markdown
            : null,
      },
      // P2-3b: review_links without review_bug_matrix are ignored by the
      // composer (links render under the matrix); carry the flag so the
      // compile pipeline can surface a warning instead of dropping silently.
      reviewLinksWithoutMatrix:
        reviewLinks !== null && reviewBugMatrix === null && reviewRounds === null,
      request: protocolResult.request,
    },
  };
}

/**
 * UX-006: validate the optional review_bug_matrix evidence slot. Delegates to
 * the safe-blocks IR validator (one implementation, two entry points) so a
 * malformed matrix fails closed with the same codes as the block IR.
 *
 * @param {unknown} value
 * @param {object[]} errors
 * @returns {object|null}
 */
function validateReviewBugMatrix(value, errors) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) {
    errors.push(
      errorEntry(
        'review_bug_matrix',
        'INVALID_TYPE',
        'must be an object of { categories: [{ category, p0, p1, p2 }] }',
        'Provide review_bug_matrix: { categories: [{ category: "内存泄漏", p0: 1, p1: 2, p2: 3 }] }.',
      ),
    );
    return null;
  }
  // Whitelist construction: only `categories` may enter the block. A caller
  // cannot override the block `type` (or smuggle `review_links` here) — the
  // spread `{ type, ...value }` would let `value.type` win and bypass both the
  // schema and the block validation (Codex P1-8).
  for (const key of Object.keys(value)) {
    if (key !== 'categories') {
      errors.push(
        errorEntry(
          `review_bug_matrix.${key}`,
          'UNKNOWN_FIELD',
          'is not part of review_bug_matrix',
          'Provide review_bug_matrix: { categories: [...] } — review_links is a separate top-level slot.',
        ),
      );
    }
  }
  const block = { type: 'review_bug_matrix', categories: value.categories };
  const result = validateBlocks([block]);
  if (!result.ok) {
    for (const entry of result.errors) {
      errors.push(
        errorEntry(
          'review_bug_matrix',
          entry.code,
          entry.message,
          'Provide review_bug_matrix: { categories: [{ category, p0, p1, p2 }] } with non-negative integer cells.',
        ),
      );
    }
    return null;
  }
  return block.categories;
}

/**
 * UX-006: validate the optional review_links evidence slot. Delegates to the
 * safe-blocks IR validator so malformed links fail closed identically.
 *
 * @param {unknown} value
 * @param {object[]} errors
 * @returns {object[]|null}
 */
function validateReviewLinks(value, errors) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    errors.push(
      errorEntry(
        'review_links',
        'INVALID_TYPE',
        'must be an array of { label, url }',
        'Provide review_links: [{ label: "R1", url: "https://..." }].',
      ),
    );
    return null;
  }
  const block = { type: 'review_bug_matrix', categories: [], review_links: value };
  const result = validateBlocks([block]);
  if (!result.ok) {
    for (const entry of result.errors) {
      errors.push(
        errorEntry(
          'review_links',
          entry.code,
          entry.message,
          'Provide review_links entries as { label, url } with label <= 200 chars and url <= 2000 chars.',
        ),
      );
    }
    return null;
  }
  return value;
}

/**
 * Validate a pr-review template input with structured, self-healing output.
 *
 * @param {unknown} input
 * @returns {{ok: true, template: string, schema_version: string} | {ok: false, code: string, template: string, missing: object[], errors?: object[]}}
 */
export function validateTemplateInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets);
  return {
    ok: true,
    template: PR_REVIEW_TEMPLATE,
    schema_version: PR_REVIEW_SCHEMA_VERSION,
  };
}

/**
 * @param {unknown} input
 * @returns {object}
 * @throws {TemplateValidationError}
 */
export function assertValidTemplateInput(input, context = {}) {
  const result = validateTemplateInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

/**
 * Header colour precedence for PR review cards:
 *   critical urgency or CI failed -> red
 *   warning urgency or CI pending -> orange
 *   CI passed (normal urgency)    -> green
 *   otherwise fall back to the standard DecisionRequest header (orange approval)
 */
export function prReviewHeaderTemplate(request, ciState) {
  const urgency = request?.urgency ?? 'normal';
  if (urgency === 'critical' || ciState === 'failed') return 'red';
  if (urgency === 'warning' || ciState === 'pending') return 'orange';
  if (ciState === 'passed' && urgency === 'normal') return 'green';
  return headerTemplateFor(request);
}

function buildReviewCard(prepared, blocks, context = {}) {
  const request = prepared.request;
  const {
    profile = FEISHU_CARD_V2_PROFILE,
    applyBudgetGuard = true,
    warnings = [],
  } = context;
  const header = {
    title: {
      tag: 'plain_text',
      content: truncateText(
        `[PR Review · ${request.source_bot}] ${request.title}`,
        200,
      ),
    },
    template: prReviewHeaderTemplate(request, prepared.ciStatus.state),
  };
  const config = { width_mode: 'fill', update_multi: true };
  const rendered = renderL4Blocks(blocks, {
    profile,
    applyBudgetGuard,
    warnings,
    // P1-6: guard against the REAL header/config envelope (same fix the
    // external-template path already applies) — a default-header synthetic
    // card under-measures and the final card can silently overflow.
    header,
    config,
  });
  return {
    schema: '2.0',
    config,
    header,
    body: { elements: rendered.elements },
  };
}

/**
 * Compose the block sequence for a prepared pr-review input. Slice 2 wires the
 * deterministic composer: the `detailed` rule table reproduces today's
 * buildBlocks order exactly, and `layoutHint` arrives via the compile context
 * (never the input JSON — BLOCK-4 lock).
 *
 * @param {object} prepared validated template evidence
 * @param {{layoutHint?: string, adapter?: object|string|null}} [context]
 * @returns {Promise<object[]>} always a thenable: without an adapter it
 *   resolves the deterministic core blocks immediately; with an explicit
 *   adapter it races the adapter against the clamped timeout budget with a
 *   lossless fallback to the (profile-filtered) core (REQ-CU-009 / AC-18 /
 *   AC-26) — never a silently dropped adapter.
 */
async function composeBlocks(prepared, context = {}) {
  const {
    layoutHint = 'detailed',
    adapter = null,
    profile = FEISHU_CARD_V2_PROFILE,
    timeoutMs,
    warnings = [],
  } = context;
  // Absent adapter is the NORMAL path: deterministic core, ZERO warnings.
  if (adapter === null || adapter === undefined) {
    return composeDecisionSurfaceSync(prepared, { profile, layoutHint }).blocks;
  }
  // Explicit adapter: race it against the clamped timeout budget with a
  // lossless fallback to the core (REQ-CU-009 / AC-18 / AC-26). Any
  // timeout/error/invalid output degrades to core blocks plus one structured
  // COMPOSER_ADAPTER_FALLBACK warning delivered through the caller's warnings
  // sink.
  const result = await composeDecisionSurface(prepared, {
    profile,
    layoutHint,
    adapter,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  if (result.warnings.length > 0) warnings.push(...result.warnings);
  return result.blocks;
}

function adapterFallbackWarning(adapter, error) {
  return {
    code: 'COMPOSER_ADAPTER_FALLBACK',
    reason: 'error',
    adapter:
      typeof adapter === 'string' ? adapter : adapter?.name ?? 'adapter',
    message: error instanceof Error ? error.message : 'adapter composition failed',
  };
}

/**
 * Shared compile pipeline. `sync` keeps the synchronous template registry
 * contract (compilePrReviewInput — NEVER returns a thenable, so
 * createTemplateCatalog().compileTemplate always succeeds synchronously);
 * the async entry (compilePrReviewInputAsync) awaits composeDecisionSurface
 * so a registered ComposerAdapter actually runs with timeout/fallback.
 *
 * P2-2 (R3): the sync entry validates layoutHint INLINE against the closed
 * enum and degrades an invalid hint to the SAME structured
 * INVALID_LAYOUT_HINT envelope the async entry's rejection maps to, so both
 * entry points share one error contract (a raw ComposerError throw from the
 * sync path was the R3 residual).
 *
 * @param {unknown} input
 * @param {object} context compile context
 * @param {boolean} sync true = synchronous contract, false = async entry
 * @returns {object|Promise<object>}
 */
function compilePrReview(input, context, sync) {
  const secrets = contextSecrets(context);
  // BLOCK-4 lock: layout_hint arrives via the compile context (the same channel
  // secrets already flows through), never as a template input field.
  const {
    layoutHint = 'detailed',
    profile = FEISHU_CARD_V2_PROFILE,
    applyBudgetGuard = true,
    composerTimeoutMs,
    adapter,
  } = context;
  // P1-5: an injected capability profile (CLI --capability-profile, host
  // programmatic callers) overrides the built-in default — the composer and
  // budget guard read limits/allowlist from THIS profile, never a hardcode.
  const activeProfile =
    context.capabilityProfile === undefined ? profile : context.capabilityProfile;
  const guardWarnings = [];
  let prepared = null;
  const buildResult = (blocks) => {
    // P2-3b: review_links without review_bug_matrix are ignored by the
    // composer — surface the drop instead of failing silently.
    if (prepared?.reviewLinksWithoutMatrix === true) {
      guardWarnings.push({
        code: 'REVIEW_LINKS_WITHOUT_MATRIX',
        message: 'review_links were provided without review_bug_matrix and are not rendered',
        suggestion: 'Provide review_bug_matrix alongside review_links so the links render under the bug matrix table.',
      });
    }
    if (prepared?.rawDetailFields) {
      guardWarnings.push(...detectLowSignalSummary(prepared.rawDetailFields));
    }
    const card = buildReviewCard(prepared, blocks, {
      profile: activeProfile,
      applyBudgetGuard,
      warnings: guardWarnings,
    });
    const result = {
      ok: true,
      template: PR_REVIEW_TEMPLATE,
      schema_version: PR_REVIEW_SCHEMA_VERSION,
      request: prepared.request,
      blocks,
      elements: card.body.elements,
      card,
    };
    if (guardWarnings.length > 0) {
      result.warnings = sanitizeL4Warnings(
        guardWarnings.map((warning) => {
          // Guard warnings carry message/suggestion; COMPOSER_ADAPTER_FALLBACK
          // carries reason/adapter instead — map each shape, omitting absent
          // keys (the payload sanitizer rejects undefined values).
          if (warning.code === 'COMPOSER_ADAPTER_FALLBACK') {
            return {
              code: warning.code,
              ...(warning.reason !== undefined ? { reason: warning.reason } : {}),
              ...(warning.adapter !== undefined ? { adapter: warning.adapter } : {}),
            };
          }
          return warning;
        }),
      );
    }
    return result;
  };
  if (sync) {
    // Synchronous contract: NEVER returns a thenable — the template
    // registry (createTemplateCatalog().compileTemplate) relies on compile()
    // returning a result object synchronously. Validation runs inline; an
    // explicit adapter cannot run here, so it degrades deterministically to
    // the profile-filtered core plus one structured warning (the async entry
    // is the only place an adapter result is delivered).
    //
    // P2-2 (R3): validate the closed layoutHint enum INLINE and degrade an
    // invalid hint to the same structured INVALID_LAYOUT_HINT envelope the
    // async entry's ComposerError rejection maps to — one error contract for
    // both entries instead of a raw throw from the sync path.
    if (
      layoutHint !== undefined &&
      (typeof layoutHint !== 'string' || !['compact', 'executive', 'detailed'].includes(layoutHint))
    ) {
      return sanitizeDiagnostics(
        {
          ok: false,
          code: 'INVALID_LAYOUT_HINT',
          template: PR_REVIEW_TEMPLATE,
          missing: [],
          errors: [
            errorEntry(
              '$',
              'INVALID_LAYOUT_HINT',
              `layout_hint must be one of compact | executive | detailed`,
              'Pass a valid layout_hint through the compile context (CLI --layout-hint / MCP send_decision_card.layout_hint).',
            ),
          ],
        },
        secrets,
      );
    }
    try {
      const validated = validateInternal(input, secrets);
      if (!validated.ok) return sanitizeDiagnostics(validated, secrets);
      prepared = validated.prepared;
    } catch (error) {
      return sanitizeDiagnostics(
        {
          ok: false,
          code: 'TEMPLATE_COMPILE_ERROR',
          template: PR_REVIEW_TEMPLATE,
          missing: [],
          errors: [
            errorEntry(
              '$',
              error?.code ?? 'COMPILE_ERROR',
              error instanceof Error ? error.message : 'template compilation failed',
              'Fix template input so it compiles within the safe semantic blocks limits.',
            ),
          ],
        },
        secrets,
      );
    }
    if (adapter !== null && adapter !== undefined) {
      guardWarnings.push({
        code: 'COMPOSER_ADAPTER_FALLBACK',
        reason: 'error',
        adapter:
          typeof adapter === 'string' ? adapter : adapter?.name ?? 'adapter',
        message: 'adapter composition is only delivered through compilePrReviewInputAsync',
      });
    }
    const blocks = composeDecisionSurfaceSync(prepared, {
      profile: activeProfile,
      layoutHint,
    }).blocks;
    return sanitizeTemplatePayload(buildResult(blocks), secrets);
  }  const run = (async () => {
    const validated = validateInternal(input, secrets);
    if (!validated.ok) return { __diagnostic: sanitizeDiagnostics(validated, secrets) };
    prepared = validated.prepared;
    return composeBlocks(prepared, {
      layoutHint,
      adapter,
      profile: activeProfile,
      timeoutMs: composerTimeoutMs,
      warnings: guardWarnings,
    });
  })();
  return run.then(
    (value) => {
      if (value && value.__diagnostic) return value.__diagnostic;
      return sanitizeTemplatePayload(buildResult(value), secrets);
    },
    (error) => {
      // P2-3a: uniform async error contract — a ComposerError (e.g. an
      // invalid layoutHint) rejects the async entry; only genuine compile
      // failures degrade to the structured envelope.
      if (error instanceof ComposerError) throw error;
      const why =
        error instanceof Error ? error.message : 'template compilation failed';
      return sanitizeDiagnostics(
        {
          ok: false,
          code: 'TEMPLATE_COMPILE_ERROR',
          template: PR_REVIEW_TEMPLATE,
          missing: [],
          errors: [
            errorEntry(
              '$',
              error?.code ?? 'COMPILE_ERROR',
              why,
              'Fix template input so it compiles within the safe semantic blocks limits.',
            ),
          ],
        },
        secrets,
      );
    },
  );
}

/**
 * Compile a pr-review input into blocks[], a normalized DecisionRequest and a
 * complete Card 2.0. Returns structured JSON errors when evidence is missing.
 *
 * Strictly synchronous — NEVER returns a thenable — so
 * createTemplateCatalog().compileTemplate and every sync caller succeed
 * without TEMPLATE_COMPILE_ERROR. An explicit ComposerAdapter cannot run
 * inline here; it degrades to the profile-filtered core plus one structured
 * COMPOSER_ADAPTER_FALLBACK warning. Use compilePrReviewInputAsync to run a
 * registered adapter (timeout race + lossless fallback).
 *
 * @param {unknown} input
 * @returns {object}
 */
export function compilePrReviewInput(input, context = {}) {
  return compilePrReview(input, context, true);
}

/**
 * Async compile entry: awaits composeDecisionSurface so a registered
 * ComposerAdapter actually runs (timeout race + lossless fallback to the
 * profile-filtered core). Always returns a thenable, uniform with the async
 * error contract (ComposerError rejects propagate to the caller).
 *
 * @param {unknown} input
 * @returns {Promise<object>}
 */
export function compilePrReviewInputAsync(input, context = {}) {
  return compilePrReview(input, context, false);
}

export const PR_REVIEW_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/pr-review-v1.json',
  title: 'agent-lark-ui pr-review template input',
  description:
    'PR Review / Gate 2 approval template. Required evidence: request_id, source_bot (or source_agent), pr metadata, verdict_summary and ci_status. Optional slots enrich the card via safe semantic blocks.',
  type: 'object',
  additionalProperties: false,
  required: ['request_id', 'pr', 'verdict_summary', 'ci_status'],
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
    pr: {
      type: 'object',
      additionalProperties: false,
      required: ['repo', 'number', 'title', 'url', 'head_sha'],
      properties: {
        repo: { type: 'string', minLength: 1, maxLength: 200 },
        number: { type: 'integer', minimum: 1 },
        title: { type: 'string', minLength: 1, maxLength: MAX_PR_TITLE },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
        head_sha: {
          type: 'string',
          pattern: '^[0-9a-fA-F]{7,40}$',
        },
      },
    },
    verdict_summary: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_VERDICT_SUMMARY,
      description: 'Concise 1-3 line review conclusion for the approver.',
    },
    ci_status: {
      type: 'object',
      additionalProperties: false,
      required: ['state', 'summary'],
      properties: {
        state: { enum: [...PR_CI_STATES] },
        summary: { type: 'string', minLength: 1, maxLength: MAX_CI_SUMMARY },
      },
    },
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 4,
      default: DEFAULT_PR_REVIEW_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default two approval buttons [approve_merge, hold]; explicit invalid options fail closed.',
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
    review: {
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: {
        status: { enum: [...PR_REVIEW_STATES] },
        reviewer: { type: 'string', maxLength: 64 },
        summary: { type: 'string', maxLength: MAX_REVIEW_SUMMARY },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
      },
    },
    checks: {
      type: 'array',
      maxItems: MAX_CHECKS,
      description: 'Checks rendered through a table block (three-tier adaptive table).',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'status'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: MAX_CHECK_NAME },
          status: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_CHECK_STATUS,
          },
          detail: { type: 'string', maxLength: MAX_CHECK_DETAIL },
        },
      },
    },
    risks: {
      type: 'array',
      maxItems: MAX_RISKS,
      description: 'Risk strings rendered in a warning callout block.',
      items: { type: 'string', minLength: 1, maxLength: MAX_RISK_TEXT },
    },
    diff_summary: {
      type: 'string',
      maxLength: MAX_EVIDENCE,
      description: 'Rendered inside a collapsed collapsible block.',
    },
    evidence_markdown: {
      type: 'string',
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
    urgency: { enum: ['normal', 'warning', 'critical'] },
    expires_at: { type: 'string', format: 'date-time' },
    allow_input: {
      type: 'boolean',
      default: false,
      description:
        'Defaults to false (one-click mobile approval buttons); true opts into the remark form on desktop.',
    },
    review_bug_matrix: {
      type: 'object',
      additionalProperties: false,
      required: ['categories'],
      description:
        'UX-006 bug matrix: { categories: [{ category, p0, p1, p2 }] } rendered as a table with an auto-summed total column and total row.',
      properties: {
        categories: {
          type: 'array',
          maxItems: 12,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['category', 'p0', 'p1', 'p2'],
            properties: {
              category: { type: 'string', minLength: 1, maxLength: 200 },
              p0: { type: 'integer', minimum: 0 },
              p1: { type: 'integer', minimum: 0 },
              p2: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    },
    review_rounds: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      description:
        'Wave 3.5 structured review rounds, e.g. [{ "round": 1, "verdict": "changes_requested", "p0": 1, "p1": 2, "p2": 3, "resolved": { "p0": 0, "p1": 1, "p2": 0 }, "url": "https://github.com/owner/repo/pull/1#discussion_r1" }]. Auto-aggregates into a native five-column matrix plus sum-consistent summary prose. Cannot be combined with review_bug_matrix.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['round', 'verdict', 'p0', 'p1', 'p2', 'resolved', 'url'],
        properties: {
          round: { type: 'integer', minimum: 1, maximum: 999 },
          verdict: { enum: [...PR_REVIEW_STATES] },
          p0: { type: 'integer', minimum: 0, maximum: 1_000_000 },
          p1: { type: 'integer', minimum: 0, maximum: 1_000_000 },
          p2: { type: 'integer', minimum: 0, maximum: 1_000_000 },
          resolved: {
            type: 'object',
            additionalProperties: false,
            required: ['p0', 'p1', 'p2'],
            properties: {
              p0: { type: 'integer', minimum: 0, maximum: 1_000_000 },
              p1: { type: 'integer', minimum: 0, maximum: 1_000_000 },
              p2: { type: 'integer', minimum: 0, maximum: 1_000_000 },
            },
          },
          url: { type: 'string', format: 'uri', minLength: 1, maxLength: 2000 },
        },
      },
    },
    plan_summary: {
      type: 'string',
      maxLength: 4000,
      description:
        'Structured human-readable implementation plan rendered under "### 实施计划" in the evidence collapsible. Blank syntactically accepted and renders nothing; low-signal values emit LOW_SIGNAL_SUMMARY.',
    },
    change_highlights: {
      type: 'array',
      maxItems: 20,
      description:
        'Per-module change highlights rendered under "### 模块变更亮点" in the evidence collapsible (files metadata is rendered but not scored for LOW_SIGNAL_SUMMARY).',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['module', 'summary'],
        properties: {
          module: { type: 'string', minLength: 1, maxLength: 200 },
          summary: { type: 'string', minLength: 1, maxLength: 1000 },
          files: {
            type: 'array',
            maxItems: 20,
            items: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    review_links: {
      type: 'array',
      description:
        'UX-006 review-round links rendered as safe-protocol clickable links under the bug matrix or review_round_matrix.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'url'],
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 200 },
          url: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
    },
  },
});

export const PR_REVIEW_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_pr_review_example_001',
  source_bot: 'pr-reviewer',
  pr: {
    repo: 'JustinIanAI/agent-lark-ui',
    number: 1,
    title: 'Add safe semantic blocks renderer and pr-review template',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/1',
    head_sha: '0123456789abcdef0123456789abcdef01234567',
  },
  verdict_summary: '建议合并：变更范围清晰，测试全部通过，无阻塞风险。',
  ci_status: {
    state: 'passed',
    summary: '所有必需检查已通过（unit / lint / pack）。',
  },
});

function safePrIdentifier(secrets, seeds, pattern, maxLength, prefix) {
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

function safePrHeadSha(secrets) {
  const pattern = HEAD_SHA_RE;
  return (
    pickCandidate(
      [
        '0123456789abcdef0123456789abcdef01234567',
        'fedcba9876543210fedcba9876543210fedcba98',
        'abcdef0123456789abcdef0123456789abcdef01',
      ],
      secrets,
      { pattern, maxLength: 40 },
    ) ??
    generateCandidate(
      {
        pattern,
        alphabet: '0123456789abcdef',
        length: 40,
        minLength: 7,
        maxLength: 40,
      },
      secrets,
    ) ??
    '0123456789abcdef0123456789abcdef01234567'
  );
}

function ensurePrText(
  container,
  field,
  max,
  secrets,
  candidates,
  { singleLine = true } = {},
) {
  const value = container[field];
  const controlRe = singleLine ? SINGLE_LINE_CONTROL_RE : CONTROL_CHAR_RE;
  if (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= max &&
    !controlRe.test(value)
  ) {
    return;
  }
  const safe = safeText(secrets, candidates);
  if (safe) container[field] = safe.slice(0, max);
  else if (typeof value === 'string') container[field] = value.slice(0, max);
}

function safePrCiState(secrets) {
  return (
    pickCandidate(PR_CI_STATES, secrets, { maxLength: 32 }) ?? 'failed'
  );
}

function buildFallbackPrExample(secrets) {
  const safeUrl = pickSafeUrl(secrets);
  return {
    request_id: safePrIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_pr_example'],
      REQUEST_ID_RE,
      128,
      'req',
    ),
    source_bot:
      safeText(secrets, ['pr-reviewer', 'safe-bot', 'review-bot']) ?? 'bot',
    pr: {
      repo:
        safeText(secrets, [
          'example/repository',
          'sample/project',
          'repo/service',
          'owner/name',
        ]) ?? 'example/repository',
      number: 1,
      title:
        safeText(secrets, [
          'Sanitized pull request review',
          'Pull request approval',
          'Safe review title',
        ]) ?? 'Review title',
      url: safeUrl ?? '',
      head_sha: safePrHeadSha(secrets),
    },
    verdict_summary:
      safeText(secrets, [
        'Sanitized review summary.',
        'Safe review summary.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    ci_status: {
      state: safePrCiState(secrets),
      summary:
        safeText(secrets, [
          'Sanitized CI status summary.',
          'Safe CI summary.',
          'Details omitted.',
        ]) ?? 'Safe content.',
    },
  };
}

function repairPrReviewExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackPrExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safePrIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_pr_example'],
      REQUEST_ID_RE,
      128,
      'req',
    );
  }
  if (
    typeof sanitized.source_bot !== 'string' ||
    sanitized.source_bot.trim() === '' ||
    sanitized.source_bot.length > 64 ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.source_bot)
  ) {
    sanitized.source_bot =
      safeText(secrets, ['pr-reviewer', 'safe-bot', 'review-bot']) ?? 'bot';
  }
  if (!isPlainObject(sanitized.pr)) return buildFallbackPrExample(secrets);
  const pr = sanitized.pr;
  if (
    typeof pr.repo !== 'string' ||
    pr.repo.trim() === '' ||
    pr.repo.length > 200 ||
    SINGLE_LINE_CONTROL_RE.test(pr.repo)
  ) {
    pr.repo =
      safeText(secrets, [
        'example/repository',
        'sample/project',
        'repo/service',
        'owner/name',
      ]) ?? 'example/repository';
  }
  if (typeof pr.number !== 'number' || !Number.isInteger(pr.number) || pr.number < 1) {
    pr.number = 1;
  }
  if (
    typeof pr.title !== 'string' ||
    pr.title.trim() === '' ||
    pr.title.length > MAX_PR_TITLE ||
    SINGLE_LINE_CONTROL_RE.test(pr.title)
  ) {
    pr.title =
      safeText(secrets, [
        'Sanitized pull request review',
        'Pull request approval',
        'Safe review title',
      ]) ?? 'Review title';
  }
  if (!isSafeHttpUrlValue(pr.url, secrets)) {
    pr.url = pickSafeUrl(secrets) ?? '';
  }
  if (typeof pr.head_sha !== 'string' || !HEAD_SHA_RE.test(pr.head_sha)) {
    pr.head_sha = safePrHeadSha(secrets);
  }
  ensurePrText(
    sanitized,
    'verdict_summary',
    MAX_VERDICT_SUMMARY,
    secrets,
    ['Sanitized review summary.', 'Safe review summary.', 'Details omitted.'],
    { singleLine: false },
  );
  if (!isPlainObject(sanitized.ci_status)) return buildFallbackPrExample(secrets);
  const ci = sanitized.ci_status;
  if (typeof ci.state !== 'string' || !PR_CI_STATES.includes(ci.state)) {
    ci.state = safePrCiState(secrets);
  }
  ensurePrText(
    ci,
    'summary',
    MAX_CI_SUMMARY,
    secrets,
    ['Sanitized CI status summary.', 'Safe CI summary.', 'Details omitted.'],
    { singleLine: false },
  );
  return sanitized;
}

function sanitizePrReviewExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairPrReviewExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackPrExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

/**
 * Self-describing schema for the `pr-review` template.
 *
 * @returns {{template: string, schema_version: string, json_schema: object, minimal_example: object}}
 */
export function getPrReviewSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(PR_REVIEW_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(PR_REVIEW_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(PR_REVIEW_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizePrReviewExample(
      JSON.parse(JSON.stringify(PR_REVIEW_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

/** Alias matching the template `getSchema()` method name. */
export const getSchema = getPrReviewSchema;

/**
 * Built-in template definition registered by `src/templates/index.mjs`.
 */
export const prReviewTemplate = Object.freeze({
  name: PR_REVIEW_TEMPLATE,
  version: PR_REVIEW_SCHEMA_VERSION,
  description:
    'PR Review / Gate 2 approval template with self-healing evidence validation and Card 2.0 blocks rendering.',
  validate: validateTemplateInput,
  compile: compilePrReviewInput,
  getSchema: getPrReviewSchema,
});
