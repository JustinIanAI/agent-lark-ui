/**
 * `contract-change` — Built-in PRD v2 high-frequency approval template.
 *
 * Single source of truth for Contract Change cards: required evidence and
 * self-healing validation, deterministic safe semantic blocks, a normalized
 * `agent_hitl_v1` DecisionRequest and a Card 2.0 renderer. All input and output
 * strings pass through the shared domain-separated sanitizer.
 */

import { MAX_BLOCK_MARKDOWN } from '../blocks.mjs';
import {
  BaseDecisionTemplate,
  MAX_REQUEST_ID,
  REQUEST_ID_RE,
  buildEnvelopeJsonSchema,
} from './base-template.mjs';
import {
  generateCandidate,
  isSafeHttpUrlValue,
  pickCandidate,
  pickSafeUrl,
  safeText,
} from './example-safe.mjs';
import { sanitizeTemplateUrl } from './sanitize.mjs';
import {
  chunkMarkdown,
  deepFreeze,
  errorEntry,
  isHttpUrl,
  isPlainObject,
  missingEntry,
  normalizeMultiline,
  optionalStringList,
  optionalText,
  requiredText,
} from './shared.mjs';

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

const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const FEATURE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const REVISION_RE = /^[0-9a-fA-F]{7,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCK_MARKDOWN_CHUNK = MAX_BLOCK_MARKDOWN - 256;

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

const DOMAIN_FIELDS = Object.freeze([
  'contract',
  'locked_decisions',
  'scope_impact',
  'breaking_changes',
  'risks',
  'rollback_notes',
  'evidence_markdown',
]);
const REQUIRED_DOMAIN_FIELDS = Object.freeze([
  'contract',
  'locked_decisions',
  'scope_impact',
]);
const CONTRACT_FIELDS = Object.freeze([
  'project',
  'feature',
  'title',
  'revision',
  'path',
  'url',
]);
const CONTRACT_HINT = `Allowed contract fields: ${CONTRACT_FIELDS.join(', ')}.`;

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

export const CONTRACT_CHANGE_JSON_SCHEMA = buildEnvelopeJsonSchema({
  $id: 'https://agent-lark-ui.dev/schemas/contract-change-v1.json',
  title: 'agent-lark-ui contract-change template input',
  description:
    'Contract Change / Gate 1 approval template for PRD v2 high-frequency scene approval. Required evidence: request_id, source_bot (or source_agent), contract { project, feature, title, revision, path?, url? }, locked_decisions and scope_impact. Defaults to approval buttons [approve_contract, revise_contract, reject_contract] and allow_input=false.',
  required: ['request_id', 'contract', 'locked_decisions', 'scope_impact'],
  defaultOptions: DEFAULT_CONTRACT_CHANGE_OPTIONS,
  optionsDescription:
    'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_contract, revise_contract, reject_contract]; explicit invalid options fail closed. allow_input defaults to false.',
  allowInputDefault: false,
  allowInputDescription:
    'Defaults to false (one-click mobile approval buttons); true opts into the remark form on desktop.',
  properties: {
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

class ContractChangeTemplate extends BaseDecisionTemplate {
  constructor() {
    super({
      name: CONTRACT_CHANGE_TEMPLATE,
      version: CONTRACT_CHANGE_SCHEMA_VERSION,
      description:
        'Contract Change / Gate 1 approval template with self-healing evidence validation and Card 2.0 blocks rendering.',
      titlePrefix: 'Contract Change',
      defaultOptions: DEFAULT_CONTRACT_CHANGE_OPTIONS,
      allowInputDefault: false,
      exampleBot: 'contract-writer',
      exampleRequestId: 'req_contract_123',
      redactTemplate: true,
      jsonSchema: CONTRACT_CHANGE_JSON_SCHEMA,
      minimalExample: CONTRACT_CHANGE_MINIMAL_EXAMPLE,
    });
  }

  getDomainFields() {
    return DOMAIN_FIELDS;
  }

  getRequiredFields() {
    return REQUIRED_DOMAIN_FIELDS;
  }

  getNonObjectHint() {
    return 'Provide a JSON object with request_id, source_bot (or source_agent), contract, locked_decisions and scope_impact.';
  }

  sanitizeDomainInput(input, rawInput, secrets) {
    if (isPlainObject(input.contract)) {
      let rawUrl;
      try {
        rawUrl = rawInput?.contract?.url;
      } catch {
        rawUrl = undefined;
      }
      if (typeof rawUrl === 'string') {
        input.contract.url = sanitizeTemplateUrl(rawUrl, secrets);
      }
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

  validateDomainFields(input, missing, errors) {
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

    const breakingChanges =
      input.breaking_changes === undefined
        ? []
        : optionalStringList(errors, input.breaking_changes, 'breaking_changes', {
            maxItems: MAX_BREAKING,
            maxItem: MAX_BREAKING_ITEM,
            hint: 'Provide up to 20 concise breaking-change strings (each <= 1000 chars).',
          });

    const risks =
      input.risks === undefined
        ? []
        : optionalStringList(errors, input.risks, 'risks', {
            maxItems: MAX_RISKS,
            maxItem: MAX_RISK_ITEM,
            hint: 'Provide up to 20 concise risk strings (each <= 1000 chars).',
          });

    const rollbackNotes =
      input.rollback_notes === undefined
        ? null
        : optionalText(errors, input.rollback_notes, 'rollback_notes', {
            max: MAX_ROLLBACK,
            singleLine: false,
            multiline: true,
            hint: 'Provide a concise rollback plan (max 2000 chars).',
          });

    const evidenceMarkdown =
      input.evidence_markdown === undefined
        ? null
        : optionalText(errors, input.evidence_markdown, 'evidence_markdown', {
            max: MAX_EVIDENCE,
            singleLine: false,
            multiline: true,
            hint: 'Provide markdown evidence (max 20000 chars).',
          });

    return {
      contract,
      lockedDecisions,
      scopeImpact,
      breakingChanges,
      risks,
      rollbackNotes,
      evidenceMarkdown,
      title: contract
        ? `${contract.project}/${contract.feature}: ${contract.title}`
        : '',
      summary: lockedDecisions ?? '',
      probeSummary: 'probe',
      subjectId: contract
        ? `contract:${contract.project}:${contract.feature}`
        : undefined,
      subjectRevision: contract?.revision,
    };
  }

  buildContentBlocks(prepared) {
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
            chunks.length === 1
              ? '风险提示'
              : `风险提示 (${index + 1}/${chunks.length})`,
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

    return blocks;
  }

  getSubjectBinding(prepared) {
    return {
      subjectId: `contract:${prepared.contract.project}:${prepared.contract.feature}`,
      rawId: `${prepared.contract.project}:${prepared.contract.feature}`,
      idField: 'contract',
    };
  }

  repairExample(sanitized, secrets) {
    return repairContractChangeExample(sanitized, secrets);
  }

  buildFallbackExample(secrets) {
    return buildFallbackContractExample(secrets);
  }
}

const contractChangeInstance = new ContractChangeTemplate();

export function validateContractChangeInput(input, context = {}) {
  return contractChangeInstance.validate(input, context);
}

export function assertValidContractChangeInput(input, context = {}) {
  return contractChangeInstance.assertValid(input, context);
}

export function compileContractChangeInput(input, context = {}) {
  return contractChangeInstance.compile(input, context);
}

export function getContractChangeSchema(context = {}) {
  return contractChangeInstance.getSchema(context);
}

export const contractChangeTemplate = contractChangeInstance.toTemplate();
