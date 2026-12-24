/**
 * `execution-blocked` — Built-in PRD v2 §10.4 high-frequency engineering
 * operations template.
 *
 * Validates blocking evidence with self-healing missing/error envelopes,
 * compiles deterministic safe semantic blocks and a Card 2.0 with an
 * unblock-options comparison table, and normalizes an `agent_hitl_v1`
 * DecisionRequest. All strings use the shared domain-separated sanitizer.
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
  checkSparseArray,
  chunkMarkdown,
  deepFreeze,
  ensureTechOptionalText,
  ensureTechText,
  errorEntry,
  isHttpUrl,
  isPlainObject,
  missingEntry,
  normalizeMultiline,
  optionalStringList,
  optionalText,
  repairTechStringList,
  requiredStringList,
  requiredText,
  safeTechIdentifier,
  truncateText,
} from './shared.mjs';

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

const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BLOCK_MARKDOWN_CHUNK = MAX_BLOCK_MARKDOWN - 256;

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
const MAX_REVERSIBILITY = 2000;
const MAX_EVIDENCE = 20_000;
const MAX_TABLE_CELL_CHARS = 10_000;

const DOMAIN_FIELDS = Object.freeze([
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
]);
const REQUIRED_DOMAIN_FIELDS = Object.freeze([
  'decision',
  'blocker_summary',
  'blocked_stage',
  'root_cause',
  'impact',
  'attempted_steps',
  'unblock_options',
  'recommended_option',
]);
const DECISION_FIELDS = Object.freeze(['id', 'title', 'revision', 'url']);
const UNBLOCK_OPTION_FIELDS = Object.freeze([
  'name',
  'pros',
  'cons',
  'summary',
  'risk',
]);
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const UNBLOCK_OPTION_HINT = `Allowed unblock_options fields: ${UNBLOCK_OPTION_FIELDS.join(', ')}.`;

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

export const EXECUTION_BLOCKED_JSON_SCHEMA = buildEnvelopeJsonSchema({
  $id: 'https://agent-lark-ui.dev/schemas/execution-blocked-v1.json',
  title: 'agent-lark-ui execution-blocked template input',
  description:
    'Execution Blocked approval template for PRD v2 §10.4 engineering operations. Required evidence: request_id, source_bot (or source_agent), decision { id, title, revision?, url? }, blocker_summary, blocked_stage, root_cause, impact, attempted_steps, unblock_options (2-8 with pros/cons) and recommended_option (exact option name). Defaults to approval buttons [retry_execution, switch_approach, escalate_manual, abort_operation] and allow_input=false.',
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
  defaultOptions: DEFAULT_EXECUTION_BLOCKED_OPTIONS,
  optionsDescription:
    'Optional approval options following agent_hitl_v1 rules. Omit options to use the default four buttons [retry_execution, switch_approach, escalate_manual, abort_operation]; explicit invalid options fail closed. allow_input defaults to false.',
  allowInputDefault: false,
  allowInputDescription:
    'Defaults to false (one-click mobile approval buttons); true opts into the remark form on desktop.',
  properties: {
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

class ExecutionBlockedTemplate extends BaseDecisionTemplate {
  constructor() {
    super({
      name: EXECUTION_BLOCKED_TEMPLATE,
      version: EXECUTION_BLOCKED_SCHEMA_VERSION,
      description:
        'Execution Blocked approval template with unblock options comparison table, self-healing evidence validation and Card 2.0 blocks rendering.',
      titlePrefix: 'Execution Blocked',
      defaultOptions: DEFAULT_EXECUTION_BLOCKED_OPTIONS,
      allowInputDefault: false,
      exampleBot: 'deploy-bot',
      exampleRequestId: 'req_execution_blocked_123',
      redactTemplate: true,
      jsonSchema: EXECUTION_BLOCKED_JSON_SCHEMA,
      minimalExample: EXECUTION_BLOCKED_MINIMAL_EXAMPLE,
    });
  }

  getDomainFields() {
    return DOMAIN_FIELDS;
  }

  getRequiredFields() {
    return REQUIRED_DOMAIN_FIELDS;
  }

  getNonObjectHint() {
    return 'Provide a JSON object with request_id, source_bot (or source_agent), decision, blocker_summary, blocked_stage, root_cause, impact, attempted_steps, unblock_options and recommended_option.';
  }

  sanitizeDomainInput(input, rawInput, secrets) {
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

  validateDomainFields(input, missing, errors) {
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

    return {
      title:
        decision !== null
          ? truncateText(`${decision.id}: ${decision.title}`, 200)
          : 'probe',
      summary: blockerSummary ?? 'probe',
      subjectId:
        decision !== null ? `execution-blocked:${decision.id}` : undefined,
      subjectRevision: decision?.revision,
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
    };
  }

  buildContentBlocks(prepared) {
    const {
      decision,
      blockerSummary,
      blockedStage,
      rootCause,
      impact,
      attemptedSteps,
      options,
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

    return blocks;
  }

  formatRenderError(error) {
    const isTableError =
      error?.name === 'TableSpecError' ||
      error?.name === 'BlocksValidationError' ||
      /table/i.test(error?.message ?? '');
    if (isTableError) {
      return {
        message:
          'comparison table exceeds safe TableSpec limits; shorten unblock option values',
        code: error?.code ?? 'COMPILE_ERROR',
        field: 'unblock_options',
      };
    }
    return super.formatRenderError(error);
  }

  getSubjectBinding(prepared) {
    return {
      subjectId: `execution-blocked:${prepared.decision.id}`,
      rawId: prepared.decision.id,
      idField: 'decision.id',
    };
  }

  repairExample(sanitized, secrets) {
    return repairExecutionBlockedExample(sanitized, secrets);
  }

  buildFallbackExample(secrets) {
    return buildFallbackExecutionBlockedExample(secrets);
  }
}

const executionBlockedInstance = new ExecutionBlockedTemplate();

export function validateExecutionBlockedInput(input, context = {}) {
  return executionBlockedInstance.validate(input, context);
}

export function assertValidExecutionBlockedInput(input, context = {}) {
  return executionBlockedInstance.assertValid(input, context);
}

export function compileExecutionBlockedInput(input, context = {}) {
  return executionBlockedInstance.compile(input, context);
}

export function getExecutionBlockedSchema(context = {}) {
  return executionBlockedInstance.getSchema(context);
}

export const executionBlockedTemplate = executionBlockedInstance.toTemplate();
