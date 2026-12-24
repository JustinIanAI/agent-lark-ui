/**
 * `risk-authorization` — Built-in PRD v2 §10.5 high-risk operation
 * authorization template.
 *
 * Validates authorization evidence with self-healing missing/error envelopes,
 * compiles deterministic safe semantic blocks and a Card 2.0 with a risk-level
 * callout and audit context, and normalizes an `agent_hitl_v1` DecisionRequest.
 * All strings use the shared domain-separated sanitizer.
 */

import {
  MAX_BLOCK_MARKDOWN,
  MAX_BLOCKS,
  validateBlocks,
} from '../blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { sanitizeL4Warnings } from '../l4-pipeline.mjs';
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
import {
  buildCard,
  checkSparseArray,
  chunkMarkdown,
  compileError,
  contextSecrets,
  deepFreeze,
  ensureTechText,
  errorEntry,
  isHttpUrl,
  isPlainObject,
  missingEntry,
  normalizeMultiline,
  optionalStringList,
  optionalText,
  protocolHint,
  repairTechStringList,
  requiredText,
  safeTechIdentifier,
  sanitizeDiagnostics,
  sanitizeInputValue,
  scanForbiddenKeys,
  truncateText,
  validateSourceBot,
} from './shared.mjs';

export const RISK_AUTHORIZATION_TEMPLATE = 'risk-authorization';
export const RISK_AUTHORIZATION_SCHEMA_VERSION = '1.0';

export const DEFAULT_RISK_AUTHORIZATION_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'approve_scoped',
    label: '✅ 批准（限定范围）',
    style: 'primary',
  }),
  Object.freeze({
    id: 'deny_operation',
    label: '❌ 拒绝执行',
    style: 'danger',
  }),
  Object.freeze({
    id: 'defer_decision',
    label: '⏸️ 暂缓决定',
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
const MAX_OPERATION_ID = 128;
const MAX_OPERATION_TITLE = 300;
const MAX_OPERATION_REVISION = 128;
const MAX_URL = 2000;
const MAX_SUMMARY = 2000;
const MAX_TARGET_SCOPE = 500;
const MAX_BLAST_RADIUS = 2000;
const MAX_ROLLBACK_PLAN = 4000;
const MAX_COMPLIANCE_REF = 300;
const MAX_COMPLIANCE_NOTES = 2000;
const MAX_EXPECTED_RESULT = 2000;
const MAX_NOT_EXECUTING = 2000;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM = 1000;
const MAX_EVIDENCE = 20_000;
const MAX_IMAGES = 5;
const MAX_TABLES = 3;
const MAX_TABLE_CELL_CHARS = 10_000;
const RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);

const TOP_LEVEL_FIELDS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'operation',
  'target_scope',
  'risk_level',
  'blast_radius',
  'rollback_plan',
  'compliance_ref',
  'compliance_notes',
  'expected_result',
  'not_executing_consequence',
  'mitigations',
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
const OPERATION_FIELDS = Object.freeze(['id', 'title', 'summary', 'revision', 'url']);
const TOP_LEVEL_HINT = `Allowed fields: ${TOP_LEVEL_FIELDS.join(', ')}.`;
const OPERATION_HINT = `Allowed operation fields: ${OPERATION_FIELDS.join(', ')}.`;

function sanitizeInput(rawInput, secrets) {
  if (!isPlainObject(rawInput)) return rawInput;
  const input = sanitizeInputValue(rawInput, secrets);
  if (isPlainObject(input.operation) && typeof rawInput.operation?.url === 'string') {
    input.operation.url = sanitizeTemplateUrl(rawInput.operation.url, secrets);
  }
  for (const field of [
    'blast_radius',
    'rollback_plan',
    'compliance_notes',
    'expected_result',
    'not_executing_consequence',
    'evidence_markdown',
  ]) {
    if (typeof input[field] === 'string') {
      input[field] = normalizeMultiline(input[field]);
    }
  }
  return input;
}

function validateOperation(operation, missing, errors) {
  const nestedHint = 'Provide operation: { id, title, summary, revision?, url? }.';
  if (operation === undefined || operation === null) {
    missing.push(missingEntry('operation', 'is required', nestedHint));
    missing.push(
      missingEntry('operation.id', 'is required', 'Provide operation.id.'),
    );
    missing.push(
      missingEntry('operation.title', 'is required', 'Provide operation.title.'),
    );
    missing.push(
      missingEntry('operation.summary', 'is required', 'Provide operation.summary.'),
    );
    return null;
  }
  if (!isPlainObject(operation)) {
    missing.push(missingEntry('operation', 'must be a plain object', nestedHint));
    missing.push(
      missingEntry('operation.id', 'is required', 'Provide operation.id.'),
    );
    missing.push(
      missingEntry('operation.title', 'is required', 'Provide operation.title.'),
    );
    missing.push(
      missingEntry('operation.summary', 'is required', 'Provide operation.summary.'),
    );
    return null;
  }
  for (const key of Object.keys(operation)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!OPERATION_FIELDS.includes(key)) {
      errors.push(
        errorEntry(
          'operation',
          'UNKNOWN_FIELD',
          'is not part of risk-authorization.operation',
          OPERATION_HINT,
        ),
      );
    }
  }

  const id = requiredText(missing, operation.id, 'operation.id', {
    max: MAX_OPERATION_ID,
    pattern: REQUEST_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: 'Provide operation.id as a stable operation identifier, e.g. "RA-001".',
  });
  const title = requiredText(missing, operation.title, 'operation.title', {
    max: MAX_OPERATION_TITLE,
    hint: 'Provide a concise operation title (max 300 chars).',
  });
  const summary = requiredText(
    missing,
    operation.summary,
    'operation.summary',
    {
      max: MAX_SUMMARY,
      singleLine: false,
      multiline: true,
      hint: 'Describe the operation content (max 2000 chars).',
    },
  );

  let revision;
  if (operation.revision !== undefined) {
    revision = optionalText(errors, operation.revision, 'operation.revision', {
      max: MAX_OPERATION_REVISION,
      pattern: REQUEST_ID_RE,
      patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
      hint: 'Provide operation.revision as a short revision identifier (max 128 chars).',
    });
  }

  let url;
  if (operation.url !== undefined) {
    if (typeof operation.url !== 'string') {
      errors.push(
        errorEntry(
          'operation.url',
          'INVALID_TYPE',
          'must be a string',
          'Provide operation.url as an http(s) URL.',
        ),
      );
    } else if (!isHttpUrl(operation.url)) {
      errors.push(
        errorEntry(
          'operation.url',
          'INVALID_URL',
          'must be an http(s) URL',
          'Provide operation.url as a full http(s) URL (max 2000 chars).',
        ),
      );
    } else {
      url = operation.url.trim();
    }
  }

  if (id === null || title === null || summary === null) return null;
  const normalized = { id, title, summary };
  if (revision !== null && revision !== undefined) normalized.revision = revision;
  if (url !== undefined) normalized.url = url;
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
      'Provide a JSON object with request_id, source_bot (or source_agent), operation { id, title, summary }, target_scope, risk_level, blast_radius, rollback_plan and compliance_ref.';
    return {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: RISK_AUTHORIZATION_TEMPLATE,
      missing: [
        missingEntry('request_id', 'template input must be a plain object', hint),
        missingEntry('source_bot', 'template input must be a plain object', hint),
        missingEntry('operation', 'template input must be a plain object', hint),
        missingEntry('target_scope', 'template input must be a plain object', hint),
        missingEntry('risk_level', 'template input must be a plain object', hint),
        missingEntry('blast_radius', 'template input must be a plain object', hint),
        missingEntry('rollback_plan', 'template input must be a plain object', hint),
        missingEntry('compliance_ref', 'template input must be a plain object', hint),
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
          'is not part of risk-authorization',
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
        'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_risk_auth_123".',
      ),
    );
  } else if (typeof input.request_id !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be a string',
        'Generate a unique request_id, e.g. "req_risk_auth_123".',
      ),
    );
  } else if (input.request_id.trim() === '') {
    missing.push(
      missingEntry(
        'request_id',
        'must not be blank',
        'Generate a unique request_id, e.g. "req_risk_auth_123".',
      ),
    );
  } else if (input.request_id.length > MAX_REQUEST_ID) {
    missing.push(
      missingEntry(
        'request_id',
        'must be at most 128 characters',
        'Generate a unique request_id, e.g. "req_risk_auth_123".',
      ),
    );
  } else if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must not contain control characters',
        'Generate a unique request_id, e.g. "req_risk_auth_123".',
      ),
    );
  } else if (!REQUEST_ID_RE.test(input.request_id)) {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        'Generate a unique request_id, e.g. "req_risk_auth_123".',
      ),
    );
  } else {
    requestId = input.request_id;
  }

  const sourceBot = validateSourceBot(input, missing, { exampleBot: 'ops-lead' });
  const operation = validateOperation(input.operation, missing, errors);

  const targetScope = requiredText(missing, input.target_scope, 'target_scope', {
    max: MAX_TARGET_SCOPE,
    hint: 'Name the target resource/scope (max 500 chars, single line).',
  });

  let riskLevel = null;
  if (input.risk_level === undefined || input.risk_level === null) {
    missing.push(
      missingEntry(
        'risk_level',
        'is required',
        'Use one of low, medium, high, critical.',
      ),
    );
  } else if (typeof input.risk_level !== 'string') {
    missing.push(
      missingEntry(
        'risk_level',
        'must be a string',
        'Use one of low, medium, high, critical.',
      ),
    );
  } else if (!RISK_LEVELS.includes(input.risk_level)) {
    missing.push(
      missingEntry(
        'risk_level',
        'must be one of low, medium, high, critical',
        'Use one of low, medium, high, critical.',
      ),
    );
  } else {
    riskLevel = input.risk_level;
  }

  const blastRadius = requiredText(
    missing,
    input.blast_radius,
    'blast_radius',
    {
      max: MAX_BLAST_RADIUS,
      singleLine: false,
      multiline: true,
      hint: 'Describe blast radius and affected systems/users (max 2000 chars).',
    },
  );

  const rollbackPlan = requiredText(
    missing,
    input.rollback_plan,
    'rollback_plan',
    {
      max: MAX_ROLLBACK_PLAN,
      singleLine: false,
      multiline: true,
      hint: 'Describe the rollback/mitigation plan (max 4000 chars).',
    },
  );

  const complianceRef = requiredText(
    missing,
    input.compliance_ref,
    'compliance_ref',
    {
      max: MAX_COMPLIANCE_REF,
      hint: 'Provide the compliance/audit reference (max 300 chars, single line).',
    },
  );

  let complianceNotes = null;
  if (input.compliance_notes !== undefined) {
    complianceNotes = optionalText(
      errors,
      input.compliance_notes,
      'compliance_notes',
      {
        max: MAX_COMPLIANCE_NOTES,
        singleLine: false,
        multiline: true,
        hint: 'Provide extra audit context (max 2000 chars).',
      },
    );
  }

  let expectedResult = null;
  if (input.expected_result !== undefined) {
    expectedResult = optionalText(
      errors,
      input.expected_result,
      'expected_result',
      {
        max: MAX_EXPECTED_RESULT,
        singleLine: false,
        multiline: true,
        hint: 'Describe the expected result (max 2000 chars).',
      },
    );
  }

  let notExecutingConsequence = null;
  if (input.not_executing_consequence !== undefined) {
    notExecutingConsequence = optionalText(
      errors,
      input.not_executing_consequence,
      'not_executing_consequence',
      {
        max: MAX_NOT_EXECUTING,
        singleLine: false,
        multiline: true,
        hint: 'Describe the consequence of not executing (max 2000 chars).',
      },
    );
  }

  let mitigations = [];
  if (input.mitigations !== undefined) {
    mitigations = optionalStringList(
      errors,
      input.mitigations,
      'mitigations',
      {
        maxItems: MAX_LIST_ITEMS,
        maxItem: MAX_LIST_ITEM,
        hint: 'Provide up to 20 concise mitigation strings (each <= 1000 chars).',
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
    request_id: requestId ?? 'req_risk_auth_probe',
    source_bot: sourceBot ?? 'risk-probe',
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
      template: RISK_AUTHORIZATION_TEMPLATE,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: RISK_AUTHORIZATION_TEMPLATE,
      missing: [],
      errors,
    };
  }

  const options =
    input.options !== undefined
      ? input.options
      : DEFAULT_RISK_AUTHORIZATION_OPTIONS.map((option) => ({ ...option }));
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: 'approval',
    title: truncateText(`${operation.id}: ${operation.title}`, 200),
    summary: operation.summary,
    subject_id: `risk-authorization:${operation.id}`,
    options,
    allow_input: input.allow_input !== undefined ? input.allow_input : false,
  };
  if (operation.revision !== undefined) {
    candidate.subject_revision = operation.revision;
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
      template: RISK_AUTHORIZATION_TEMPLATE,
      missing: [],
      errors: protocolErrors,
    };
  }

  return {
    ok: true,
    prepared: {
      operation,
      targetScope,
      riskLevel,
      blastRadius,
      rollbackPlan,
      complianceRef,
      complianceNotes,
      expectedResult,
      notExecutingConsequence,
      mitigations,
      constraints,
      risks,
      evidenceMarkdown,
      request: protocolResult.request,
    },
  };
}

export function validateRiskAuthorizationInput(input, context = {}) {
  const secrets = contextSecrets(context);
  const result = validateInternal(input, secrets);
  if (!result.ok) return sanitizeDiagnostics(result, secrets, { redactTemplate: true });
  const sanitized = sanitizeTemplatePayload(
    {
      ok: true,
      template: RISK_AUTHORIZATION_TEMPLATE,
      schema_version: RISK_AUTHORIZATION_SCHEMA_VERSION,
    },
    secrets,
  );
  return {
    ok: true,
    template: sanitized.template,
    schema_version: sanitized.schema_version,
  };
}

export function assertValidRiskAuthorizationInput(input, context = {}) {
  const result = validateRiskAuthorizationInput(input, context);
  if (!result.ok) throw new TemplateValidationError(result);
  return result;
}

function buildBlocks(prepared) {
  const {
    operation,
    targetScope,
    riskLevel,
    blastRadius,
    rollbackPlan,
    complianceRef,
    complianceNotes,
    expectedResult,
    notExecutingConsequence,
    mitigations,
    constraints,
    risks,
    evidenceMarkdown,
    request,
  } = prepared;
  const blocks = [];

  const summaryLines = [
    `**Risk Authorization · ${operation.id}** — ${operation.title}`,
  ];
  const detailParts = [];
  if (operation.revision !== undefined) {
    detailParts.push(`\`${operation.revision}\``);
  }
  if (operation.url !== undefined) {
    detailParts.push(`[查看操作](${operation.url})`);
  }
  if (detailParts.length > 0) summaryLines.push(detailParts.join(' · '));
  summaryLines.push('', operation.summary);
  blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

  blocks.push({
    type: 'callout',
    tone: 'danger',
    title: '风险等级',
    markdown: `**${riskLevel}**\n\n${blastRadius}`,
  });

  let targetScopeMarkdown = targetScope;
  if (complianceNotes !== null) {
    targetScopeMarkdown += `\n\n补充说明：\n${complianceNotes}`;
  }
  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '目标范围',
    markdown: targetScopeMarkdown,
  });

  blocks.push({
    type: 'callout',
    tone: 'success',
    title: '回滚方案',
    markdown: rollbackPlan,
  });

  if (mitigations.length > 0) {
    const chunks = chunkMarkdown(
      mitigations.map((item) => `- ${item}`).join('\n'),
      BLOCK_MARKDOWN_CHUNK,
    );
    chunks.forEach((markdown, index) => {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title:
          chunks.length === 1
            ? '缓解措施'
            : `缓解措施 (${index + 1}/${chunks.length})`,
        markdown,
      });
    });
  }

  if (notExecutingConsequence !== null) {
    blocks.push({
      type: 'callout',
      tone: 'warning',
      title: '不执行的后果',
      markdown: notExecutingConsequence,
    });
  }

  let complianceMarkdown = complianceRef;
  if (complianceNotes !== null) {
    complianceMarkdown += `\n\n补充：\n${complianceNotes}`;
  }
  blocks.push({
    type: 'callout',
    tone: 'info',
    title: '合规与审计',
    markdown: complianceMarkdown,
  });

  if (expectedResult !== null) {
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '预计结果',
      markdown: expectedResult,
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

export function compileRiskAuthorizationInput(input, context = {}) {
  const secrets = contextSecrets(context);
  try {
    const validated = validateInternal(input, secrets);
    if (!validated.ok) return sanitizeDiagnostics(validated, secrets, { redactTemplate: true });
    const { prepared } = validated;
    const blocks = buildBlocks(prepared);
    if (blocks.length > MAX_BLOCKS) {
      return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, `compiled card exceeds the maximum of ${MAX_BLOCKS} blocks`, 'MAX_BLOCKS_EXCEEDED', '$', { redactTemplate: true });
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
        titlePrefix: 'Risk Authorization',
        profile: activeProfile,
        warnings: guardWarnings,
      });
    } catch (error) {
      return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, error instanceof Error ? error.message : 'card rendering failed', error?.code ?? 'COMPILE_ERROR', '$', { redactTemplate: true });
    }
    const result = {
      ok: true,
      template: RISK_AUTHORIZATION_TEMPLATE,
      schema_version: RISK_AUTHORIZATION_SCHEMA_VERSION,
      request: prepared.request,
      blocks,
      elements: card.body.elements,
      card,
    };
    if (guardWarnings.length > 0) {
      result.warnings = sanitizeL4Warnings(guardWarnings);
    }
    let sanitized = sanitizeTemplatePayload(result, secrets);
    // The frozen free-text sanitizer treats "authorization:" inside
    // subject_id as an embedded credential assignment and redacts it. That is
    // a false positive on protocol identity data: subject_id is not sensitive
    // content and the capsule locks its exact format. Re-bind the identity
    // after outward sanitization so the decision stays bound to its operation.
    const lockedSubjectId = `risk-authorization:${prepared.operation.id}`;
    if (
      typeof sanitized.request?.subject_id === 'string' &&
      sanitized.request.subject_id !== lockedSubjectId
    ) {
      // Re-bind only when the sanitizer altered the locked binding (default
      // marker collision or prefix redaction). Detect marker collisions by
      // comparing against the locked binding, not by matching one marker: a
      // configured secret that replaces the default marker still triggers
      // re-binding instead of silently degrading subject_id.
      // The re-bound id is scrubbed against configured secrets first: an id
      // containing a configured secret must never reach subject_id, so such
      // input fails closed instead of leaking.
      const safeOperationId = sanitizeTemplateText(
        prepared.operation.id,
        secrets,
      );
      if (safeOperationId !== prepared.operation.id) {
        return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'operation.id must not contain configured secrets', 'SECRET_IN_SUBJECT', 'operation.id', { redactTemplate: true });
      }
      // A configured secret overlapping the fixed prefix (e.g.
      // "risk-authorization:") must never reach the outward result. The
      // frozen sanitizer's built-in assignment patterns redact the locked
      // binding even with zero configured secrets, so only fail closed
      // when a configured secret actually overlaps the assembled subject_id.
      const secretList = normalizeTemplateSecrets(secrets);
      const subjectOverlap = secretList.some((secret) =>
        lockedSubjectId.includes(secret),
      );
      if (subjectOverlap) {
        return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'subject_id must not overlap configured secrets', 'SECRET_IN_SUBJECT', 'subject_id', { redactTemplate: true });
      }
      const boundRequest = {
        ...sanitized.request,
        subject_id: lockedSubjectId,
      };
      const requestCheck = validateDecisionRequest(boundRequest);
      if (!requestCheck.ok) {
        return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'sanitized request exceeds agent_hitl_v1 bounds', 'SANITIZED_BOUNDS_ERROR', '$', { redactTemplate: true });
      }
      sanitized = {
        ...sanitized,
        request: boundRequest,
        blocks: sanitized.blocks.map((block) =>
          block.type === 'actions' ? { ...block, request: boundRequest } : block,
        ),
      };
    }
    const blockCheck = validateBlocks(sanitized.blocks);
    if (!blockCheck.ok) {
      return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'sanitized output exceeds safe semantic block bounds', 'SANITIZED_BOUNDS_ERROR', '$', { redactTemplate: true });
    }
    const requestCheck = validateDecisionRequest(sanitized.request);
    if (!requestCheck.ok) {
      return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'sanitized request exceeds agent_hitl_v1 bounds', 'SANITIZED_BOUNDS_ERROR', '$', { redactTemplate: true });
    }
    if (
      !sanitized.card ||
      sanitized.card.schema !== '2.0' ||
      sanitized.card.header?.title?.content?.length > 200
    ) {
      return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, 'sanitized card violates Card 2.0 bounds', 'SANITIZED_BOUNDS_ERROR', '$', { redactTemplate: true });
    }
    return sanitized;
  } catch (error) {
    return compileError(RISK_AUTHORIZATION_TEMPLATE, secrets, error instanceof Error ? error.message : 'template compilation failed', error?.code ?? 'COMPILE_ERROR', '$', { redactTemplate: true });
  }
}

export const RISK_AUTHORIZATION_JSON_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/risk-authorization-v1.json',
  title: 'agent-lark-ui risk-authorization template input',
  description:
    'Risk Authorization approval template for PRD v2 §10.5 high-risk operations. Required evidence: request_id, source_bot (or source_agent), operation { id, title, summary, revision?, url? }, target_scope, risk_level (low|medium|high|critical), blast_radius, rollback_plan and compliance_ref. Defaults to approval buttons [approve_scoped, deny_operation, defer_decision] and allow_input=false.',
  type: 'object',
  additionalProperties: false,
  required: [
    'request_id',
    'operation',
    'target_scope',
    'risk_level',
    'blast_radius',
    'rollback_plan',
    'compliance_ref',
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
    operation: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'summary'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
        },
        title: { type: 'string', minLength: 1, maxLength: MAX_OPERATION_TITLE },
        summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY },
        revision: {
          type: 'string',
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
        },
        url: { type: 'string', format: 'uri', maxLength: MAX_URL },
      },
    },
    target_scope: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_TARGET_SCOPE,
    },
    risk_level: {
      type: 'string',
      enum: ['low', 'medium', 'high', 'critical'],
    },
    blast_radius: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_BLAST_RADIUS,
    },
    rollback_plan: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_ROLLBACK_PLAN,
    },
    compliance_ref: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_COMPLIANCE_REF,
    },
    compliance_notes: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_COMPLIANCE_NOTES,
    },
    expected_result: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_EXPECTED_RESULT,
    },
    not_executing_consequence: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_NOT_EXECUTING,
    },
    mitigations: {
      type: 'array',
      maxItems: MAX_LIST_ITEMS,
      items: { type: 'string', minLength: 1, maxLength: MAX_LIST_ITEM },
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
      default: DEFAULT_RISK_AUTHORIZATION_OPTIONS.map((option) => ({ ...option })),
      description:
        'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_scoped, deny_operation, defer_decision]; explicit invalid options fail closed. allow_input defaults to false.',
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

export const RISK_AUTHORIZATION_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_risk_authorization_example_001',
  source_bot: 'ops-lead',
  operation: {
    id: 'RA-001',
    title: 'Rotate database credentials across production clusters',
    revision: 'v3.2',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/55',
    summary:
      'Rotate the production database credentials across all three clusters during the low-traffic window; requires explicit human authorization because it touches every live service.',
  },
  target_scope: 'Production database credentials across prod-cluster-{a,b,c}',
  risk_level: 'high',
  blast_radius:
    'All production services authenticate through these credentials; a bad rotation can lock out every service for the duration of the rollout.',
  rollback_plan:
    'Keep the old credentials valid until every cluster verifies the new ones; if any cluster fails, restore the old credential immediately and report.',
  compliance_ref: 'SOC2-2026-Q4-access-rotation',
  compliance_notes: 'Rotation window recorded in the audit log before execution.',
  expected_result: 'All clusters authenticate with the new credentials within the window.',
  not_executing_consequence:
    'Credentials age past policy limits; the next audit flags overdue rotation.',
  mitigations: ['Rotate one cluster at a time', 'Verify each cluster before the next'],
  constraints: ['Do not change the protocol or stored request schema'],
  risks: ['A mistyped cluster name could lock out a live service'],
});

function buildFallbackRiskAuthorizationExample(secrets) {
  return {
    request_id: safeTechIdentifier(secrets, ['req_safe_example', 'req_example_001', 'req_risk_example'], REQUEST_ID_RE, MAX_REQUEST_ID, 'req', { swapPickCandidateArgs: true }),
    source_bot:
      safeText(secrets, ['ops-lead', 'safe-bot', 'risk-bot']) ?? 'bot',
    operation: {
      id: safeTechIdentifier(secrets, ['RA-001', 'RA-101', 'RA-EXAMPLE', 'RISK-001'], REQUEST_ID_RE, MAX_OPERATION_ID, 'RA', { swapPickCandidateArgs: true }),
      title:
        safeText(secrets, [
          'Sanitized risk operation',
          'Risk authorization approval',
          'Safe operation title',
        ]) ?? 'Risk operation',
      summary:
        safeText(secrets, [
          'Sanitized operation summary.',
          'Safe operation summary.',
          'Details omitted.',
        ]) ?? 'Safe content.',
    },
    target_scope:
      safeText(secrets, ['Sanitized scope.', 'Safe scope.', 'Details omitted.']) ??
      'Safe scope.',
    risk_level: RISK_LEVELS[2],
    blast_radius:
      safeText(secrets, [
        'Sanitized blast radius.',
        'Safe blast radius.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    rollback_plan:
      safeText(secrets, [
        'Sanitized rollback plan.',
        'Safe rollback plan.',
        'Details omitted.',
      ]) ?? 'Safe content.',
    compliance_ref:
      safeText(secrets, [
        'Sanitized compliance ref.',
        'Safe compliance ref.',
        'Details omitted.',
      ]) ?? 'Safe ref.',
  };
}

function repairRiskAuthorizationExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) return buildFallbackRiskAuthorizationExample(secrets);
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(secrets, ['req_safe_example', 'req_example_001', 'req_risk_example'], REQUEST_ID_RE, MAX_REQUEST_ID, 'req', { swapPickCandidateArgs: true });
  }
  if (!isPlainObject(sanitized.operation)) {
    return buildFallbackRiskAuthorizationExample(secrets);
  }
  const operation = sanitized.operation;
  if (
    typeof operation.id !== 'string' ||
    !REQUEST_ID_RE.test(operation.id) ||
    SINGLE_LINE_CONTROL_RE.test(operation.id)
  ) {
    operation.id = safeTechIdentifier(secrets, ['RA-001', 'RA-101', 'RA-EXAMPLE', 'RISK-001'], REQUEST_ID_RE, MAX_OPERATION_ID, 'RA', { swapPickCandidateArgs: true });
  }
  if (
    typeof operation.title !== 'string' ||
    operation.title.trim() === '' ||
    operation.title.length > MAX_OPERATION_TITLE ||
    SINGLE_LINE_CONTROL_RE.test(operation.title)
  ) {
    operation.title =
      safeText(secrets, [
        'Sanitized risk operation',
        'Risk authorization approval',
        'Safe operation title',
      ]) ?? 'Risk operation';
  }
  if (
    typeof operation.summary !== 'string' ||
    operation.summary.trim() === '' ||
    operation.summary.length > MAX_SUMMARY ||
    CONTROL_CHAR_RE.test(operation.summary)
  ) {
    operation.summary =
      safeText(secrets, [
        'Sanitized operation summary.',
        'Safe operation summary.',
        'Details omitted.',
      ]) ?? 'Safe content.';
  }
  if (operation.revision !== undefined) {
    if (
      typeof operation.revision !== 'string' ||
      !REQUEST_ID_RE.test(operation.revision) ||
      SINGLE_LINE_CONTROL_RE.test(operation.revision)
    ) {
      operation.revision = safeTechIdentifier(secrets, ['v1.0', 'rev-1', 'revision-1'], REQUEST_ID_RE, MAX_OPERATION_REVISION, 'rev', { swapPickCandidateArgs: true });
    }
  }
  if (operation.url !== undefined && !isSafeHttpUrlValue(operation.url, secrets)) {
    const safeUrl = pickSafeUrl(secrets);
    if (safeUrl) operation.url = safeUrl;
    else delete operation.url;
  }

  ensureTechText(
    sanitized,
    'target_scope',
    MAX_TARGET_SCOPE,
    secrets,
    ['Sanitized scope.', 'Safe scope.', 'Details omitted.'],
  );
  if (
    typeof sanitized.risk_level !== 'string' ||
    !RISK_LEVELS.includes(sanitized.risk_level)
  ) {
    sanitized.risk_level = RISK_LEVELS[2];
  }
  ensureTechText(
    sanitized,
    'blast_radius',
    MAX_BLAST_RADIUS,
    secrets,
    ['Sanitized blast radius.', 'Safe blast radius.', 'Details omitted.'],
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
    'compliance_ref',
    MAX_COMPLIANCE_REF,
    secrets,
    ['Sanitized compliance ref.', 'Safe compliance ref.', 'Details omitted.'],
  );
  for (const field of ['compliance_notes', 'expected_result', 'not_executing_consequence']) {
    ensureTechText(
      sanitized,
      field,
      field === 'compliance_notes' ? MAX_COMPLIANCE_NOTES : field === 'expected_result' ? MAX_EXPECTED_RESULT : MAX_NOT_EXECUTING,
      secrets,
      ['Sanitized detail.', 'Safe detail.', 'Details omitted.'],
    );
  }
  repairTechStringList(
    sanitized,
    'mitigations',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe mitigation.',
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

function sanitizeRiskAuthorizationExample(example, secrets) {
  const secretList = normalizeTemplateSecrets(secrets);
  let sanitized = sanitizeTemplatePayload(
    JSON.parse(JSON.stringify(example)),
    secretList,
  );
  sanitized = repairRiskAuthorizationExample(sanitized, secretList);
  if (validateInternal(sanitized, secretList).ok) return sanitized;
  const fallback = buildFallbackRiskAuthorizationExample(secretList);
  if (validateInternal(fallback, secretList).ok) return fallback;
  return sanitized;
}

export function getRiskAuthorizationSchema(context = {}) {
  const secrets = contextSecrets(context);
  return {
    template: sanitizeTemplateText(RISK_AUTHORIZATION_TEMPLATE, secrets),
    schema_version: sanitizeTemplateText(RISK_AUTHORIZATION_SCHEMA_VERSION, secrets),
    json_schema: sanitizeTemplatePayload(
      JSON.parse(JSON.stringify(RISK_AUTHORIZATION_JSON_SCHEMA)),
      secrets,
    ),
    minimal_example: sanitizeRiskAuthorizationExample(
      JSON.parse(JSON.stringify(RISK_AUTHORIZATION_MINIMAL_EXAMPLE)),
      secrets,
    ),
  };
}

export const riskAuthorizationTemplate = Object.freeze({
  name: RISK_AUTHORIZATION_TEMPLATE,
  version: RISK_AUTHORIZATION_SCHEMA_VERSION,
  description:
    'Risk Authorization approval template with risk-level callout, rollback plan, audit context and Card 2.0 blocks rendering.',
  validate: validateRiskAuthorizationInput,
  compile: compileRiskAuthorizationInput,
  getSchema: getRiskAuthorizationSchema,
});
