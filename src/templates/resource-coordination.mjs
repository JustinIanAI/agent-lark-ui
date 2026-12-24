/**
 * `resource-coordination` — Built-in PRD v2 §10.8 resource allocation template.
 *
 * Subclass of `BaseDecisionTemplate`. Validates resource allocation evidence
 * with self-healing missing/error envelopes, compiles deterministic safe
 * semantic blocks and a Card 2.0 with an allocation comparison table, and
 * normalizes an `agent_hitl_v1` DecisionRequest. All strings use the shared
 * domain-separated sanitizer.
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
  requiredText,
  safeTechIdentifier,
} from './shared.mjs';

export const RESOURCE_COORDINATION_TEMPLATE = 'resource-coordination';
export const RESOURCE_COORDINATION_SCHEMA_VERSION = '1.0';

export const DEFAULT_RESOURCE_COORDINATION_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'approve_allocation',
    label: '✅ 批准资源分配',
    style: 'primary',
  }),
  Object.freeze({
    id: 'propose_alternative',
    label: '🔁 提出替代方案',
    style: 'default',
  }),
  Object.freeze({
    id: 'defer_allocation',
    label: '⏸️ 暂缓分配',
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
const MAX_REQUESTED_RESOURCE = 300;
const MAX_OWNING_TEAM = 120;
const MAX_URGENCY_NOTE = 1000;
const MAX_IMPACT_SCOPE = 2000;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM = 1000;
const MAX_EVIDENCE = 20_000;
const MAX_ALLOCATION_OPTIONS = 8;
const MIN_ALLOCATION_OPTIONS = 2;
const MAX_OPTION_NAME = 120;
const MAX_OPTION_PROS = 10;
const MAX_OPTION_PROS_ITEM = 500;
const MAX_OPTION_SUMMARY = 1000;
const MAX_OPTION_RISK = 500;
const MAX_TABLE_CELL_CHARS = 10_000;

const DOMAIN_FIELDS = Object.freeze([
  'decision',
  'requested_resource',
  'owning_team',
  'urgency_note',
  'impact_scope',
  'allocation_options',
  'fallback_plan',
  'wait_queue',
  'constraints',
  'risks',
  'evidence_markdown',
]);

const REQUIRED_DOMAIN_FIELDS = Object.freeze([
  'decision',
  'decision.id',
  'decision.title',
  'requested_resource',
  'owning_team',
  'urgency_note',
  'impact_scope',
  'allocation_options',
]);

const DECISION_FIELDS = Object.freeze(['id', 'title', 'revision', 'url']);
const ALLOCATION_OPTION_FIELDS = Object.freeze([
  'name',
  'summary',
  'pros',
  'cons',
  'risk',
]);
const DECISION_HINT = `Allowed decision fields: ${DECISION_FIELDS.join(', ')}.`;
const ALLOCATION_OPTION_HINT = `Allowed allocation_options fields: ${ALLOCATION_OPTION_FIELDS.join(', ')}.`;
const ALLOW_INPUT_HINT =
  'Use a boolean; defaults to false; true opts into the remark form on desktop.';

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
          'is not part of resource-coordination.decision',
          DECISION_HINT,
        ),
      );
    }
  }

  const id = requiredText(missing, decision.id, 'decision.id', {
    max: MAX_DECISION_ID,
    pattern: REQUEST_ID_RE,
    patternWhy: 'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
    hint: 'Provide decision.id as a stable decision identifier, e.g. "RC-001".',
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

// Required pros/cons items for one allocation option. Item-level failures are
// required-evidence failures (missing[]) per the frozen contract; structural
// failures (sparse, unknown keys) route to errors[].
function validateOptionItems(value, field, missing, errors) {
  const hint = `Provide allocation_options[].${field} as 1-10 concise strings (each <= 500 chars).`;
  if (value === undefined || value === null) {
    missing.push(missingEntry(field, 'is required', hint));
    return [];
  }
  if (!Array.isArray(value)) {
    missing.push(missingEntry(field, 'must be an array of strings', hint));
    return [];
  }
  checkSparseArray(errors, value, field);
  if (value.length === 0) {
    missing.push(missingEntry(field, 'must contain at least one item', hint));
    return [];
  }
  if (value.length > MAX_OPTION_PROS) {
    missing.push(
      missingEntry(field, `must contain at most ${MAX_OPTION_PROS} items`, hint),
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
    } else if (item.length > MAX_OPTION_PROS_ITEM) {
      missing.push(
        missingEntry(itemField, `must be at most ${MAX_OPTION_PROS_ITEM} characters`, hint),
      );
    } else if (SINGLE_LINE_CONTROL_RE.test(item)) {
      missing.push(missingEntry(itemField, 'must not contain control characters', hint));
    } else {
      normalized.push(item.trim());
    }
  }
  return normalized;
}

function validateAllocationOptions(options, missing, errors) {
  const hint =
    'Provide allocation_options as an array of 2-8 objects: { name, summary?, pros, cons, risk? } with a unique name.';
  if (options === undefined || options === null) {
    missing.push(missingEntry('allocation_options', 'is required', hint));
    return { list: [], names: [], structural: false };
  }
  if (!Array.isArray(options)) {
    missing.push(missingEntry('allocation_options', 'must be an array', hint));
    return { list: [], names: [], structural: false };
  }
  checkSparseArray(errors, options, 'allocation_options');
  if (
    options.length < MIN_ALLOCATION_OPTIONS ||
    options.length > MAX_ALLOCATION_OPTIONS
  ) {
    missing.push(
      missingEntry(
        'allocation_options',
        `must contain ${MIN_ALLOCATION_OPTIONS}-${MAX_ALLOCATION_OPTIONS} options`,
        hint,
      ),
    );
    return { list: [], names: [], structural: false };
  }

  const list = [];
  const names = [];
  const seenNames = new Set();
  let structural = true;

  for (let index = 0; index < options.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(options, index)) {
      structural = false;
      continue;
    }
    const prefix = `allocation_options[${index}]`;
    const option = options[index];
    if (!isPlainObject(option)) {
      errors.push(
        errorEntry(prefix, 'INVALID_TYPE', 'must be a plain object', hint),
      );
      structural = false;
      continue;
    }
    for (const key of Object.keys(option)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!ALLOCATION_OPTION_FIELDS.includes(key)) {
        errors.push(
          errorEntry(
            prefix,
            'UNKNOWN_FIELD',
            'is not part of a resource-coordination allocation option',
            ALLOCATION_OPTION_HINT,
          ),
        );
      }
    }

    const name = requiredText(missing, option.name, `${prefix}.name`, {
      max: MAX_OPTION_NAME,
      hint: 'Provide allocation_options[].name as a concise unique option name (1-120 chars).',
    });

    const pros = validateOptionItems(option.pros, `${prefix}.pros`, missing, errors);
    const cons = validateOptionItems(option.cons, `${prefix}.cons`, missing, errors);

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
    if (name !== null) {
      if (seenNames.has(name)) {
        errors.push(
          errorEntry(
            `${prefix}.name`,
            'DUPLICATE_ALLOCATION_NAME',
            'allocation option names must be unique',
            'Give each allocation option a unique name.',
          ),
        );
      } else {
        seenNames.add(name);
      }
      const entry = { name, pros, cons };
      if (summary !== null && summary !== undefined) entry.summary = summary;
      if (risk !== null && risk !== undefined) entry.risk = risk;
      list.push(entry);
      // Locked aggregate comparison-table limit: per option the joined
      // pros/cons cells must stay within MAX_TABLE_CELL_CHARS; violation fails
      // closed during INPUT VALIDATION (never compile stage, never truncation).
      const prosCell = pros.map((item) => `- ${item}`).join('\n');
      const consCell = cons.map((item) => `- ${item}`).join('\n');
      if (prosCell.length + consCell.length > MAX_TABLE_CELL_CHARS) {
        errors.push(
          errorEntry(
            'allocation_options',
            'INVALID_LENGTH',
            'comparison table cells exceed safe table limits',
            'Shorten allocation_options[].pros/cons values so the comparison table fits TableSpec limits.',
          ),
        );
      }
    }
  }
  return { list, names, structural };
}

export const RESOURCE_COORDINATION_JSON_SCHEMA = buildEnvelopeJsonSchema({
  $id: 'https://agent-lark-ui.dev/schemas/resource-coordination-v1.json',
  title: 'agent-lark-ui resource-coordination template input',
  description:
    'Resource Coordination approval template for PRD v2 §10.8 resource allocation. Required evidence: request_id, source_bot (or source_agent), decision { id, title, revision?, url? }, requested_resource, owning_team, urgency_note, impact_scope and allocation_options (2-8 with unique names and pros/cons). Defaults to approval buttons [approve_allocation, propose_alternative, defer_allocation] and allow_input=false.',
  required: [
    'request_id',
    'decision',
    'requested_resource',
    'owning_team',
    'urgency_note',
    'impact_scope',
    'allocation_options',
  ],
  defaultOptions: DEFAULT_RESOURCE_COORDINATION_OPTIONS,
  optionsDescription:
    'Optional approval options following agent_hitl_v1 rules. Omit options to use the default three buttons [approve_allocation, propose_alternative, defer_allocation]; explicit invalid options fail closed. allow_input defaults to false.',
  allowInputDefault: false,
  allowInputDescription:
    'Defaults to false (plain one-click mobile approval buttons); true opts into the remark form on desktop.',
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
    requested_resource: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_REQUESTED_RESOURCE,
    },
    owning_team: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_OWNING_TEAM,
    },
    urgency_note: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_URGENCY_NOTE,
    },
    impact_scope: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_IMPACT_SCOPE,
    },
    allocation_options: {
      type: 'array',
      minItems: MIN_ALLOCATION_OPTIONS,
      maxItems: MAX_ALLOCATION_OPTIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'pros', 'cons'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: MAX_OPTION_NAME },
          summary: { type: 'string', minLength: 1, maxLength: MAX_OPTION_SUMMARY },
          pros: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_OPTION_PROS,
            items: { type: 'string', minLength: 1, maxLength: MAX_OPTION_PROS_ITEM },
          },
          cons: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_OPTION_PROS,
            items: { type: 'string', minLength: 1, maxLength: MAX_OPTION_PROS_ITEM },
          },
          risk: { type: 'string', minLength: 1, maxLength: MAX_OPTION_RISK },
        },
      },
    },
    fallback_plan: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_IMPACT_SCOPE,
    },
    wait_queue: {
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
  },
});

export const RESOURCE_COORDINATION_MINIMAL_EXAMPLE = deepFreeze({
  request_id: 'req_resource_coordination_example_001',
  source_bot: 'ops-lead',
  decision: {
    id: 'RC-001',
    title: 'Allocate GPU quota for the model-training cluster this quarter',
    revision: 'v2.0',
    url: 'https://github.com/JustinIanAI/agent-lark-ui/pull/84',
  },
  requested_resource: 'GPU cluster quota: 64 H100-equivalents for the training fleet',
  owning_team: 'ML Platform',
  urgency_note: 'Capacity freeze for the holiday window closes on 2026-12-20',
  impact_scope:
    'Training throughput drops 40% without the quota; two downstream research programs slip a sprint and the shared inference pool absorbs the overflow.',
  allocation_options: [
    {
      name: 'Full allocation',
      summary: 'Grant the full 64 H100-equivalents',
      pros: ['Unblocks all training runs', 'Keeps the holiday capacity plan on track'],
      cons: ['Squeezes the shared inference pool', 'Higher spot cost'],
      risk: 'Shared pool saturation during the freeze',
    },
    {
      name: 'Staged allocation',
      summary: 'Grant 32 now, 32 after the freeze',
      pros: ['Protects the shared inference pool', 'Lower immediate spot cost'],
      cons: ['Research program slips one sprint', 'Requires a second approval'],
    },
    {
      name: 'Alternative resource',
      summary: 'Move overflow training to the on-demand pool',
      pros: ['Zero quota impact', 'Faster to procure'],
      cons: ['2x unit cost', 'Needs finance sign-off'],
    },
  ],
  fallback_plan:
    'Degrade to regional quota first, then defer non-critical training runs to January.',
  wait_queue: ['Research program B (secondary)', 'Inference overflow team'],
  constraints: ['Do not change the protocol or stored request schema'],
  risks: ['A mistyped cluster name could strand a training run'],
});

function safeOptionName(secrets, used, index) {
  const seeds = [
    `Option ${String.fromCharCode(65 + (index % 26))}`,
    `Allocation ${String.fromCharCode(65 + (index % 26))}`,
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

function buildFallbackResourceCoordinationExample(secrets) {
  const first = safeOptionName(secrets, new Set(), 0);
  const second = safeOptionName(secrets, new Set([first]), 1);
  return {
    request_id: safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_resource_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    ),
    source_bot:
      safeText(secrets, ['ops-lead', 'safe-bot', 'coord-bot']) ?? 'bot',
    decision: {
      id: safeTechIdentifier(
        secrets,
        ['RC-001', 'RC-101', 'RC-EXAMPLE', 'COORD-001'],
        REQUEST_ID_RE,
        MAX_DECISION_ID,
        'RC',
      ),
      title:
        safeText(secrets, [
          'Sanitized coordination',
          'Resource coordination approval',
          'Safe allocation title',
        ]) ?? 'Resource coordination',
      revision: safeTechIdentifier(
        secrets,
        ['v1.0', 'rev-1', 'revision-1'],
        REQUEST_ID_RE,
        MAX_DECISION_REVISION,
        'rev',
      ),
    },
    requested_resource:
      safeText(secrets, [
        'Sanitized resource.',
        'Safe resource.',
        'Details omitted.',
      ]) ?? 'Safe resource.',
    owning_team:
      safeText(secrets, ['Sanitized team.', 'Safe team.', 'Details omitted.']) ??
      'Safe team.',
    urgency_note:
      safeText(secrets, [
        'Sanitized urgency.',
        'Safe urgency.',
        'Details omitted.',
      ]) ?? 'Safe urgency.',
    impact_scope:
      safeText(secrets, [
        'Sanitized impact.',
        'Safe impact.',
        'Details omitted.',
      ]) ?? 'Safe impact.',
    allocation_options: [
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
    fallback_plan:
      safeText(secrets, [
        'Sanitized fallback.',
        'Safe fallback.',
        'Details omitted.',
      ]) ?? 'Safe fallback.',
  };
}

function repairResourceCoordinationExample(sanitized, secrets) {
  if (!isPlainObject(sanitized)) {
    return buildFallbackResourceCoordinationExample(secrets);
  }
  if (
    typeof sanitized.request_id !== 'string' ||
    !REQUEST_ID_RE.test(sanitized.request_id) ||
    SINGLE_LINE_CONTROL_RE.test(sanitized.request_id)
  ) {
    sanitized.request_id = safeTechIdentifier(
      secrets,
      ['req_safe_example', 'req_example_001', 'req_resource_example'],
      REQUEST_ID_RE,
      MAX_REQUEST_ID,
      'req',
    );
  }
  if (!isPlainObject(sanitized.decision)) {
    return buildFallbackResourceCoordinationExample(secrets);
  }
  const decision = sanitized.decision;
  if (
    typeof decision.id !== 'string' ||
    !REQUEST_ID_RE.test(decision.id) ||
    SINGLE_LINE_CONTROL_RE.test(decision.id)
  ) {
    decision.id = safeTechIdentifier(
      secrets,
      ['RC-001', 'RC-101', 'RC-EXAMPLE', 'COORD-001'],
      REQUEST_ID_RE,
      MAX_DECISION_ID,
      'RC',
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
        'Sanitized coordination',
        'Resource coordination approval',
        'Safe allocation title',
      ]) ?? 'Resource coordination';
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
    'requested_resource',
    MAX_REQUESTED_RESOURCE,
    secrets,
    ['Sanitized resource.', 'Safe resource.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'owning_team',
    MAX_OWNING_TEAM,
    secrets,
    ['Sanitized team.', 'Safe team.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'urgency_note',
    MAX_URGENCY_NOTE,
    secrets,
    ['Sanitized urgency.', 'Safe urgency.', 'Details omitted.'],
  );
  ensureTechText(
    sanitized,
    'impact_scope',
    MAX_IMPACT_SCOPE,
    secrets,
    ['Sanitized impact.', 'Safe impact.', 'Details omitted.'],
  );
  if (sanitized.fallback_plan !== undefined) {
    ensureTechText(
      sanitized,
      'fallback_plan',
      MAX_IMPACT_SCOPE,
      secrets,
      ['Sanitized fallback.', 'Safe fallback.', 'Details omitted.'],
    );
  }
  repairTechStringList(
    sanitized,
    'wait_queue',
    MAX_LIST_ITEMS,
    MAX_LIST_ITEM,
    secrets,
    'Safe wait item.',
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

  if (!Array.isArray(sanitized.allocation_options)) {
    return buildFallbackResourceCoordinationExample(secrets);
  }
  const usedNames = new Set();
  sanitized.allocation_options = sanitized.allocation_options
    .filter((option) => isPlainObject(option))
    .slice(0, MAX_ALLOCATION_OPTIONS);
  while (sanitized.allocation_options.length < MIN_ALLOCATION_OPTIONS) {
    sanitized.allocation_options.push({ name: '', pros: [], cons: [] });
  }
  sanitized.allocation_options.forEach((option, index) => {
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
      MAX_OPTION_PROS,
      MAX_OPTION_PROS_ITEM,
      secrets,
      'Safe benefit.',
    );
    repairTechStringList(
      option,
      'cons',
      MAX_OPTION_PROS,
      MAX_OPTION_PROS_ITEM,
      secrets,
      'Safe trade-off.',
    );
    ensureTechOptionalText(option, 'summary', MAX_OPTION_SUMMARY, secrets);
    ensureTechOptionalText(option, 'risk', MAX_OPTION_RISK, secrets);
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

class ResourceCoordinationTemplate extends BaseDecisionTemplate {
  constructor() {
    super({
      name: RESOURCE_COORDINATION_TEMPLATE,
      version: RESOURCE_COORDINATION_SCHEMA_VERSION,
      description:
        'Resource Coordination approval template with allocation comparison table, wait queue and fallback plan and Card 2.0 blocks rendering.',
      titlePrefix: 'Resource Coordination',
      defaultOptions: DEFAULT_RESOURCE_COORDINATION_OPTIONS,
      allowInputDefault: false,
      allowInputHint: ALLOW_INPUT_HINT,
      exampleBot: 'ops-lead',
      exampleRequestId: 'req_resource_coordination_123',
      redactTemplate: true,
      jsonSchema: RESOURCE_COORDINATION_JSON_SCHEMA,
      minimalExample: RESOURCE_COORDINATION_MINIMAL_EXAMPLE,
    });
  }

  getDomainFields() {
    return DOMAIN_FIELDS;
  }

  getRequiredFields() {
    return REQUIRED_DOMAIN_FIELDS;
  }

  getNonObjectHint() {
    return 'Provide a JSON object with request_id, source_bot (or source_agent), decision { id, title }, requested_resource, owning_team, urgency_note, impact_scope and allocation_options.';
  }

  sanitizeDomainInput(input, rawInput, secrets) {
    if (isPlainObject(input.decision)) {
      let rawUrl;
      try {
        rawUrl = rawInput?.decision?.url;
      } catch {
        rawUrl = undefined;
      }
      if (typeof rawUrl === 'string') {
        input.decision.url = sanitizeTemplateUrl(rawUrl, secrets);
      }
    }
    for (const field of [
      'requested_resource',
      'urgency_note',
      'impact_scope',
      'fallback_plan',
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

    const requestedResource = requiredText(
      missing,
      input.requested_resource,
      'requested_resource',
      {
        max: MAX_REQUESTED_RESOURCE,
        hint: 'Name the requested resource/quota/dependency (max 300 chars, single line).',
      },
    );

    const owningTeam = requiredText(missing, input.owning_team, 'owning_team', {
      max: MAX_OWNING_TEAM,
      hint: 'Name the owning team/service (max 120 chars, single line).',
    });

    const urgencyNote = requiredText(missing, input.urgency_note, 'urgency_note', {
      max: MAX_URGENCY_NOTE,
      hint: 'Describe urgency and deadline context (max 1000 chars, single line).',
    });

    const impactScope = requiredText(missing, input.impact_scope, 'impact_scope', {
      max: MAX_IMPACT_SCOPE,
      singleLine: false,
      multiline: true,
      hint: 'Describe the impact scope and affected work (max 2000 chars).',
    });

    const optionResult = validateAllocationOptions(
      input.allocation_options,
      missing,
      errors,
    );

    const fallbackPlan =
      input.fallback_plan === undefined
        ? null
        : optionalText(errors, input.fallback_plan, 'fallback_plan', {
            max: MAX_IMPACT_SCOPE,
            singleLine: false,
            multiline: true,
            hint: 'Provide fallback_plan describing degradation options (max 2000 chars).',
          });

    const waitQueue =
      input.wait_queue === undefined
        ? []
        : optionalStringList(errors, input.wait_queue, 'wait_queue', {
            maxItems: MAX_LIST_ITEMS,
            maxItem: MAX_LIST_ITEM,
            hint: 'Provide wait_queue as a dense string array (each <= 1000 chars).',
          });

    const constraints =
      input.constraints === undefined
        ? []
        : optionalStringList(errors, input.constraints, 'constraints', {
            maxItems: MAX_LIST_ITEMS,
            maxItem: MAX_LIST_ITEM,
            hint: 'Provide constraints as a dense string array (each <= 1000 chars).',
          });

    const risks =
      input.risks === undefined
        ? []
        : optionalStringList(errors, input.risks, 'risks', {
            maxItems: MAX_LIST_ITEMS,
            maxItem: MAX_LIST_ITEM,
            hint: 'Provide risks as a dense string array (each <= 1000 chars).',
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

    return {
      decision,
      requestedResource,
      owningTeam,
      urgencyNote,
      impactScope,
      allocationOptions: optionResult.list,
      fallbackPlan,
      waitQueue,
      constraints,
      risks,
      evidenceMarkdown,
      title: decision ? `${decision.id}: ${decision.title}` : '',
      summary: impactScope ?? '',
      probeSummary: impactScope ?? 'probe',
      subjectId: decision ? `resource-coordination:${decision.id}` : undefined,
      subjectRevision: decision?.revision,
    };
  }

  buildContentBlocks(prepared) {
    const {
      decision,
      requestedResource,
      owningTeam,
      urgencyNote,
      impactScope,
      allocationOptions,
      fallbackPlan,
      waitQueue,
      risks,
      evidenceMarkdown,
      request,
    } = prepared;
    const blocks = [];

    const summaryLines = [
      `**Resource Coordination · ${decision.id}** — ${decision.title}`,
    ];
    const detailParts = [];
    if (decision.revision !== undefined) {
      detailParts.push(`${decision.revision}`);
    }
    if (decision.url !== undefined) {
      detailParts.push(`[查看决策](${decision.url})`);
    }
    if (detailParts.length > 0) summaryLines.push(detailParts.join(' · '));
    summaryLines.push('', impactScope);
    blocks.push({ type: 'summary', markdown: summaryLines.join('\n') });

    let resourceMarkdown = requestedResource;
    resourceMarkdown += `\n\n归属团队/服务：${owningTeam}`;
    if (urgencyNote !== null && urgencyNote !== undefined) {
      resourceMarkdown += `\n\n紧急度：${urgencyNote}`;
    }
    blocks.push({
      type: 'callout',
      tone: 'info',
      title: '资源与归属',
      markdown: resourceMarkdown,
    });

    if (waitQueue.length > 0) {
      const chunks = chunkMarkdown(
        waitQueue.map((item) => `- ${item}`).join('\n'),
        BLOCK_MARKDOWN_CHUNK,
      );
      chunks.forEach((markdown, index) => {
        blocks.push({
          type: 'callout',
          tone: 'warning',
          title:
            chunks.length === 1
              ? '等待队列'
              : `等待队列 (${index + 1}/${chunks.length})`,
          markdown,
        });
      });
    }

    const hasSummary = allocationOptions.some((option) => option.summary !== undefined);
    const hasRisk = allocationOptions.some((option) => option.risk !== undefined);
    const columns = [{ name: 'option', display_name: '方案' }];
    if (hasSummary) columns.push({ name: 'summary', display_name: '概述' });
    columns.push(
      { name: 'pros', display_name: '优点' },
      { name: 'cons', display_name: '缺点' },
    );
    if (hasRisk) columns.push({ name: 'risk', display_name: '风险' });
    const rows = allocationOptions.map((option) => {
      const row = {
        option: option.name,
        pros: option.pros.map((item) => `- ${item}`).join('\n'),
        cons: option.cons.map((item) => `- ${item}`).join('\n'),
      };
      if (hasSummary) row.summary = option.summary ?? '';
      if (hasRisk) row.risk = option.risk ?? '';
      return row;
    });
    blocks.push({
      type: 'table',
      table: {
        title: '分配方案对比',
        columns,
        rows,
      },
    });

    if (fallbackPlan !== null && fallbackPlan !== undefined) {
      blocks.push({
        type: 'callout',
        tone: 'info',
        title: '降级与备选方案',
        markdown: fallbackPlan,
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

    return blocks;
  }

  getSubjectBinding(prepared) {
    return {
      subjectId: `resource-coordination:${prepared.decision.id}`,
      rawId: prepared.decision.id,
      idField: 'decision.id',
    };
  }

  formatRenderError(error) {
    const isTableError =
      error?.name === 'TableSpecError' ||
      error?.name === 'BlocksValidationError' ||
      /table/i.test(error?.message ?? '');
    if (isTableError) {
      return {
        message:
          'comparison table exceeds safe TableSpec limits; shorten allocation option values',
        code: error?.code ?? 'COMPILE_ERROR',
        field: 'allocation_options',
      };
    }
    return super.formatRenderError(error);
  }

  repairExample(sanitized, secrets) {
    return repairResourceCoordinationExample(sanitized, secrets);
  }

  buildFallbackExample(secrets) {
    return buildFallbackResourceCoordinationExample(secrets);
  }
}

const resourceCoordinationInstance = new ResourceCoordinationTemplate();

export function validateResourceCoordinationInput(input, context = {}) {
  return resourceCoordinationInstance.validate(input, context);
}

export function assertValidResourceCoordinationInput(input, context = {}) {
  return resourceCoordinationInstance.assertValid(input, context);
}

export function compileResourceCoordinationInput(input, context = {}) {
  return resourceCoordinationInstance.compile(input, context);
}

export function getResourceCoordinationSchema(context = {}) {
  return resourceCoordinationInstance.getSchema(context);
}

export const resourceCoordinationTemplate = resourceCoordinationInstance.toTemplate();
