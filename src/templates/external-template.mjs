import {
  MAX_BLOCK_ALT,
  MAX_BLOCK_MARKDOWN,
  MAX_BLOCK_TITLE,
  MAX_BLOCKS,
  validateBlocks,
} from '../blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks, sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import { validateDecisionRequest } from '../hitl-protocol.mjs';
import { buildEnvelopeJsonSchema, resolveActiveProfile } from './base-template.mjs';
import {
  EXTERNAL_PROTOCOL_HINT_OPTS,
  EXTERNAL_TEMPLATE_SCHEMA_VERSION,
  FORBIDDEN_KEYS,
  MAX_EXTERNAL_BLOCKS,
  MAX_EXTERNAL_FIELDS,
  MAX_EXTERNAL_LIST_ITEMS,
  RESERVED_FIELD_NAMES,
  finalizeErrors,
  getPreparedByDefinition,
  sanitizeEnvelope,
  sanitizeOptionsClone,
  validateExternalTemplateDefinition,
} from './external-declaration-validator.mjs';
import {
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  MAX_EXTERNAL_RENDERED_CHARS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS,
  MULTILINE_DISALLOWED_RE,
  SINGLE_LINE_CONTROL_RE,
  renderBlockMarkdown,
  renderTokens,
} from './external-interpolation.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';
import {
  TemplateValidationError,
  compileError,
  contextSecrets,
  deepFreeze,
  errorEntry,
  isPlainObject,
  missingEntry,
  normalizeMultiline,
  protocolHint,
  scanForbiddenKeys,
  truncateText,
} from './shared.mjs';

/**
 * Interpolate declared {{field}} placeholders inside a structured external
 * block's string leaves (P2-7). Unknown placeholder names are left literal so
 * pre-existing templates keep compiling; declared names resolve to the
 * compiled input value (string_list values join with ", ").
 *
 * @param {object} raw raw structured block declaration
 * @param {Record<string, string|string[]>} values compiled field values
 * @param {Set<string>} fieldNames declared field names
 * @returns {object} deep-cloned block with placeholders interpolated
 */
function interpolateRawBlock(raw, values, fieldNames) {
  const interpolateString = (text) =>
    text.replace(/\{\{([a-z][a-z0-9_]{0,39})\}\}/g, (match, name) => {
      if (!fieldNames.has(name)) return match;
      const value = values[name];
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.join(', ');
      return match;
    });
  const visit = (value) => {
    if (typeof value === 'string') return interpolateString(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value !== null && typeof value === 'object') {
      const clone = {};
      for (const key of Object.keys(value)) clone[key] = visit(value[key]);
      return clone;
    }
    return value;
  };
  return visit(raw);
}


export {
  EXTERNAL_TEMPLATE_SCHEMA_VERSION,
  FORBIDDEN_KEYS,
  MAX_EXTERNAL_BLOCKS,
  MAX_EXTERNAL_FIELDS,
  MAX_EXTERNAL_LIST_ITEMS,
  MAX_EXTERNAL_PLACEHOLDERS_PER_STRING,
  MAX_EXTERNAL_RENDERED_CHARS,
  MAX_EXTERNAL_TEMPLATE_STRING_CHARS,
  RESERVED_FIELD_NAMES,
  validateExternalTemplateDefinition,
};

export const MAX_EXTERNAL_INPUT_CHARS = 262_144;
export const MAX_EXTERNAL_INPUT_DEPTH = 32;

const COMMON_INPUT_KEYS = Object.freeze([
  'request_id',
  'source_bot',
  'source_agent',
  'goal_id',
  'item_id',
  'urgency',
  'expires_at',
  'allow_input',
]);

const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACCESSOR_SENTINEL = Object.freeze({ code: 'ACCESSOR' });

const HINT_REQUEST_ID_MISSING =
  'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_pr_review_123".';
const HINT_REQUEST_ID_INVALID = 'Generate a unique request_id, e.g. "req_pr_review_123".';
const HINT_SOURCE_MISSING = 'Provide source_bot (or the source_agent alias) identifying the producing bot/agent.';
const HINT_SOURCE_INVALID = 'Provide source_bot (or the source_agent alias) as a non-empty string.';
const HINT_SOURCE_SHORT = 'Use a short bot/agent identifier such as "pr-reviewer".';
const HINT_SOURCE_CONTROL = 'Use a plain bot/agent identifier.';

function readInputOwn(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.hasOwn(desc, 'value')) throw ACCESSOR_SENTINEL;
  return { present: true, value: desc.value };
}

function readArraySlot(array, index) {
  const desc = Object.getOwnPropertyDescriptor(array, String(index));
  if (!desc) return { present: false, value: undefined };
  if (!Object.hasOwn(desc, 'value')) throw ACCESSOR_SENTINEL;
  return { present: true, value: desc.value };
}

function topProtocolField(field) {
  if (typeof field !== 'string' || field.length === 0) return '$';
  if (field.startsWith('$')) return '$';
  const dot = field.indexOf('.');
  const bracket = field.indexOf('[');
  let end = field.length;
  if (dot !== -1 && dot < end) end = dot;
  if (bracket !== -1 && bracket < end) end = bracket;
  return field.slice(0, end);
}

function hasValue(value) {
  return value !== undefined && value !== null;
}

function fieldHint(field) {
  if (typeof field.hint === 'string' && field.hint.length > 0) return field.hint;
  return `Provide a valid value for "${field.name}".`;
}

function rawBudgetExceeded(input, prepared) {
  let total = 0;
  const add = (length) => {
    total += length;
    if (total > MAX_EXTERNAL_INPUT_CHARS) return false;
    return true;
  };
  for (const key of ['request_id', 'source_bot', 'source_agent', 'goal_id', 'item_id', 'urgency', 'expires_at']) {
    const desc = readInputOwn(input, key);
    if (!desc.present || typeof desc.value !== 'string') continue;
    if (!add(desc.value.length)) return true;
  }
  for (const field of prepared.fields) {
    const desc = readInputOwn(input, field.name);
    if (!desc.present) continue;
    if (field.type === 'string') {
      if (typeof desc.value === 'string' && !add(desc.value.length)) return true;
      continue;
    }
    if (!Array.isArray(desc.value)) continue;
    const length = desc.value.length;
    const inspect = Math.min(length, MAX_EXTERNAL_LIST_ITEMS + 1);
    for (let index = 0; index < inspect; index += 1) {
      const slot = readArraySlot(desc.value, index);
      if (!slot.present || typeof slot.value !== 'string') continue;
      if (!add(slot.value.length)) return true;
    }
  }
  return false;
}

function fieldIsAbsent(value) {
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return true;
}

function mapBlockErrorPath(path) {
  if (typeof path !== 'string' || path.length === 0) return 'blocks';
  if (path === '$') return 'blocks';
  if (path.startsWith('$')) return `blocks${path.slice(1)}`;
  return path;
}

function compileWithPrepared(prepared, input, secrets, profile = FEISHU_CARD_V2_PROFILE) {
  if (!isPlainObject(input)) {
    const missing = [
      missingEntry('request_id', 'template input must be a plain object', HINT_REQUEST_ID_MISSING, 'MISSING_FIELD'),
      missingEntry('source_bot', 'template input must be a plain object', HINT_SOURCE_MISSING, 'MISSING_FIELD'),
      ...prepared.fields
        .filter((field) => field.required)
        .map((field) =>
          missingEntry(field.name, 'template input must be a plain object', fieldHint(field), 'MISSING_FIELD'),
        ),
    ];
    return sanitizeEnvelope(
      { ok: false, code: 'MISSING_REQUIRED_EVIDENCE', template: prepared.name, missing },
      secrets,
    );
  }

  const forbiddenState = scanForbiddenKeys(input, '$', null, new WeakSet(), {
    includeNonEnumerable: true,
    ownDataOnly: true,
    maxDepth: MAX_EXTERNAL_INPUT_DEPTH,
    safePath: true,
    stopOnFirst: true,
    throwOnProxyError: true,
    backtrackSeen: true,
  });
  if (forbiddenState.found) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            '$',
            'FORBIDDEN_KEY',
            'input contains a forbidden key',
            'Remove "__proto__", "constructor", and "prototype" keys from the input.',
          ),
        ],
      },
      secrets,
    );
  }
  if (forbiddenState.tooDeep) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            '$',
            'INVALID_TYPE',
            'input nesting exceeds the maximum supported depth',
            'Provide flat JSON input matching the declared fields.',
          ),
        ],
      },
      secrets,
    );
  }

  const allowedInputKeys = new Set([...COMMON_INPUT_KEYS, ...prepared.fieldNames]);
  if (Object.keys(input).some((key) => !allowedInputKeys.has(key))) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            '$',
            'UNKNOWN_FIELD',
            'input contains an unknown field',
            'Provide only declared template fields and supported common protocol fields.',
          ),
        ],
      },
      secrets,
    );
  }

  if (rawBudgetExceeded(input, prepared)) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            '$',
            'INVALID_LENGTH',
            `input exceeds ${MAX_EXTERNAL_INPUT_CHARS} characters`,
            'Reduce total input text and list items to stay within 262144 characters.',
          ),
        ],
      },
      secrets,
    );
  }

  const missing = [];
  const errors = [];
  let scrubbedTotal = 0;
  let scrubbedOverflow = false;
  const countScrubbed = (length) => {
    scrubbedTotal += length;
    if (scrubbedTotal > MAX_EXTERNAL_INPUT_CHARS) scrubbedOverflow = true;
  };
  const scrubCommonString = (raw) => {
    const scrubbed = sanitizeTemplateText(raw, secrets);
    countScrubbed(scrubbed.length);
    return scrubbed;
  };

  // request_id
  let requestId = null;
  const requestIdDesc = readInputOwn(input, 'request_id');
  if (!requestIdDesc.present || !hasValue(requestIdDesc.value)) {
    missing.push(missingEntry('request_id', 'is required', HINT_REQUEST_ID_MISSING, 'MISSING_FIELD'));
  } else if (typeof requestIdDesc.value !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        HINT_REQUEST_ID_INVALID,
        'MISSING_FIELD',
      ),
    );
  } else {
    const scrubbed = scrubCommonString(requestIdDesc.value);
    if (!REQUEST_ID_RE.test(scrubbed)) {
      missing.push(
        missingEntry(
          'request_id',
          'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
          HINT_REQUEST_ID_INVALID,
          'MISSING_FIELD',
        ),
      );
    } else {
      requestId = scrubbed;
    }
  }

  // source_bot / source_agent
  const hasSourceBotOwn = Object.hasOwn(input, 'source_bot');
  const sourceField = hasSourceBotOwn ? 'source_bot' : 'source_agent';
  let sourceBot = null;
  let chosenSourceScrubbed = null;
  for (const alias of ['source_bot', 'source_agent']) {
    const desc = readInputOwn(input, alias);
    if (!desc.present || typeof desc.value !== 'string') continue;
    const scrubbed = scrubCommonString(desc.value);
    if (alias === sourceField) chosenSourceScrubbed = scrubbed;
  }
  if (chosenSourceScrubbed === null) {
    missing.push(missingEntry(sourceField, 'is required', HINT_SOURCE_MISSING, 'MISSING_FIELD'));
  } else if (chosenSourceScrubbed.trim().length === 0) {
    missing.push(missingEntry(sourceField, 'must not be blank', HINT_SOURCE_INVALID, 'MISSING_FIELD'));
  } else if (chosenSourceScrubbed.length > 64) {
    missing.push(missingEntry(sourceField, 'must be at most 64 characters', HINT_SOURCE_SHORT, 'MISSING_FIELD'));
  } else if (SINGLE_LINE_CONTROL_RE.test(chosenSourceScrubbed)) {
    missing.push(
      missingEntry(sourceField, 'must not contain control characters', HINT_SOURCE_CONTROL, 'MISSING_FIELD'),
    );
  } else {
    sourceBot = chosenSourceScrubbed.trim();
  }

  // Optional common fields
  const optionalCommon = {};
  for (const key of ['goal_id', 'item_id', 'urgency', 'expires_at']) {
    const desc = readInputOwn(input, key);
    if (!desc.present) continue;
    let value = desc.value;
    if (typeof value === 'string') value = scrubCommonString(value);
    optionalCommon[key] = { present: true, value };
  }
  const allowInputDesc = readInputOwn(input, 'allow_input');
  const allowInputValue = allowInputDesc.present ? allowInputDesc.value : false;

  // Declared fields
  const values = Object.create(null);
  for (const field of prepared.fields) {
    values[field.name] = field.type === 'string_list' ? [] : '';
  }
  for (const field of prepared.fields) {
    const hint = fieldHint(field);
    const desc = readInputOwn(input, field.name);
    const present = desc.present && hasValue(desc.value);
    if (field.type === 'string') {
      if (!present) {
        if (field.required) missing.push(missingEntry(field.name, 'is required', hint, 'MISSING_FIELD'));
        continue;
      }
      if (typeof desc.value !== 'string') {
        if (field.required) missing.push(missingEntry(field.name, 'must be a string', hint, 'MISSING_FIELD'));
        else errors.push(errorEntry(field.name, 'INVALID_TYPE', 'must be a string', hint));
        continue;
      }
      let scrubbed = sanitizeTemplateText(desc.value, secrets);
      countScrubbed(scrubbed.length);
      if (!field.single_line) scrubbed = normalizeMultiline(scrubbed);
      const badControl = field.single_line
        ? SINGLE_LINE_CONTROL_RE.test(scrubbed)
        : MULTILINE_DISALLOWED_RE.test(scrubbed);
      if (badControl) {
        if (field.required) {
          missing.push(missingEntry(field.name, 'must not contain control characters', hint, 'MISSING_FIELD'));
        } else {
          errors.push(errorEntry(field.name, 'INVALID_CONTENT', 'must not contain control characters', hint));
        }
        continue;
      }
      const trimmed = scrubbed.trim();
      if (trimmed.length === 0) {
        if (field.required) missing.push(missingEntry(field.name, 'must not be blank', hint, 'MISSING_FIELD'));
        continue;
      }
      if (trimmed.length > field.max_length) {
        const why = `must be at most ${field.max_length} characters`;
        if (field.required) missing.push(missingEntry(field.name, why, hint, 'MISSING_FIELD'));
        else errors.push(errorEntry(field.name, 'INVALID_LENGTH', why, hint));
        continue;
      }
      values[field.name] = trimmed;
      continue;
    }

    // string_list
    if (!present) {
      if (field.required) missing.push(missingEntry(field.name, 'is required', hint, 'MISSING_FIELD'));
      continue;
    }
    if (!Array.isArray(desc.value)) {
      if (field.required) missing.push(missingEntry(field.name, 'must be an array of strings', hint, 'MISSING_FIELD'));
      else errors.push(errorEntry(field.name, 'INVALID_TYPE', 'must be an array of strings', hint));
      continue;
    }
    const list = desc.value;
    if (list.length === 0) {
      if (field.required)
        missing.push(missingEntry(field.name, 'must contain at least one item', hint, 'MISSING_FIELD'));
      continue;
    }
    if (list.length > MAX_EXTERNAL_LIST_ITEMS) {
      const why = `must contain at most ${MAX_EXTERNAL_LIST_ITEMS} items`;
      if (field.required) missing.push(missingEntry(field.name, why, hint, 'MISSING_FIELD'));
      else errors.push(errorEntry(field.name, 'INVALID_LENGTH', why, hint));
      continue;
    }
    const items = [];
    for (let index = 0; index < list.length; index += 1) {
      const itemPath = `${field.name}[${index}]`;
      const slot = readArraySlot(list, index);
      if (!slot.present) {
        errors.push(errorEntry(itemPath, 'SPARSE_ARRAY', 'sparse array holes are not allowed', hint));
        continue;
      }
      if (typeof slot.value !== 'string') {
        errors.push(errorEntry(itemPath, 'INVALID_TYPE', 'must be a string', hint));
        continue;
      }
      let scrubbed = sanitizeTemplateText(slot.value, secrets);
      countScrubbed(scrubbed.length);
      if (SINGLE_LINE_CONTROL_RE.test(scrubbed)) {
        errors.push(errorEntry(itemPath, 'INVALID_CONTENT', 'must not contain control characters', hint));
        continue;
      }
      const trimmed = scrubbed.trim();
      if (trimmed.length === 0) {
        errors.push(errorEntry(itemPath, 'INVALID_CONTENT', 'must not be blank', hint));
        continue;
      }
      if (trimmed.length > field.max_length) {
        errors.push(errorEntry(itemPath, 'INVALID_LENGTH', `must be at most ${field.max_length} characters`, hint));
        continue;
      }
      items.push(trimmed);
    }
    values[field.name] = items;
  }

  if (scrubbedOverflow) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            '$',
            'INVALID_LENGTH',
            `input exceeds ${MAX_EXTERNAL_INPUT_CHARS} characters after sanitization`,
            'Reduce total input text and list items to stay within 262144 characters.',
          ),
        ],
      },
      secrets,
    );
  }

  // Protocol probe for common fields and static options
  const probe = {
    request_id: requestId === null ? 'req_external_probe' : requestId,
    source_bot: sourceBot === null ? 'external-probe' : sourceBot,
    kind: prepared.kind,
    title: 'probe',
    summary: 'probe',
    allow_input: allowInputValue,
  };
  if (prepared.options !== null) probe.options = sanitizeOptionsClone(prepared.options, secrets);
  for (const key of ['goal_id', 'item_id', 'urgency', 'expires_at']) {
    if (optionalCommon[key]) probe[key] = optionalCommon[key].value;
  }
  const probeResult = validateDecisionRequest(probe);
  if (!probeResult.ok) {
    for (const entry of probeResult.errors) {
      const diag = sanitizeProtocolDiagnostic(entry);
      const top = topProtocolField(diag.field);
      const hint = protocolHint(top, EXTERNAL_PROTOCOL_HINT_OPTS);
      if (top === 'options' || (diag.code !== 'MISSING_FIELD' && diag.code !== 'MISSING_OPTIONS')) {
        errors.push(errorEntry(diag.field, diag.code, diag.why, hint));
      } else if (top !== 'options') {
        missing.push(missingEntry(diag.field, diag.why, hint, 'MISSING_FIELD'));
      }
    }
  }

  if (missing.length > 0) {
    const envelope = {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: prepared.name,
      missing,
    };
    if (errors.length > 0) envelope.errors = errors;
    return sanitizeEnvelope(envelope, secrets);
  }
  if (errors.length > 0) {
    return sanitizeEnvelope(
      { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors },
      secrets,
    );
  }

  // Render leaves
  const renderState = { renderedTotal: 0 };
  const titleResult = renderTokens(
    prepared.titleTokens,
    values,
    MAX_BLOCK_TITLE,
    'title_template',
    renderState,
    secrets,
    'single-line',
  );
  if (!titleResult.ok) {
    return sanitizeEnvelope(
      { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [titleResult.error] },
      secrets,
    );
  }
  const summaryResult = renderTokens(
    prepared.summaryTokens,
    values,
    4000,
    'summary_template',
    renderState,
    secrets,
    'multiline',
  );
  if (!summaryResult.ok) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [summaryResult.error],
      },
      secrets,
    );
  }

  let subjectId = '';
  if (prepared.subjectIdTokens !== null) {
    const rendered = renderTokens(
      prepared.subjectIdTokens,
      values,
      200,
      'subject.id_template',
      renderState,
      secrets,
      'subject',
    );
    if (!rendered.ok) {
      return sanitizeEnvelope(
        { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [rendered.error] },
        secrets,
      );
    }
    subjectId = rendered.value;
  }
  let subjectRevision = '';
  if (prepared.subjectRevisionTokens !== null) {
    const rendered = renderTokens(
      prepared.subjectRevisionTokens,
      values,
      200,
      'subject.revision_template',
      renderState,
      secrets,
      'subject',
    );
    if (!rendered.ok) {
      return sanitizeEnvelope(
        { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [rendered.error] },
        secrets,
      );
    }
    subjectRevision = rendered.value;
  }

  const renderedBlocks = [];
  // P1-5: fold entries collected here are handed to the guarded renderer so
  // every oversized markdown leaf becomes a real collapsible_panel element.
  // R2 P1-2: renderBlockMarkdown normalizes each block exactly once into
  // this sink (canFoldRendered probes with a local array, never this sink).
  const externalFolded = [];
  for (let index = 0; index < prepared.blocks.length; index += 1) {
    const block = prepared.blocks[index];
    if (block.whenField !== undefined && fieldIsAbsent(values[block.whenField])) continue;
    const path = `blocks[${index}]`;
    if (block.type === 'summary') {
      // UX-005 (REQ-CU-015): the rendered leaf is normalized BEFORE the
      // MAX_BLOCK_MARKDOWN bound is enforced so an oversized rendered block
      // folds (placeholder + folded[] content) instead of failing the
      // template; validateBlocks then sees a short, folded markdown leaf.
      const normalized = renderBlockMarkdown(
        block.markdownTokens,
        values,
        MAX_BLOCK_MARKDOWN,
        `${path}.markdown`,
        renderState,
        externalFolded,
        profile,
      );
      if (!normalized.ok) {
        return sanitizeEnvelope(
          {
            ok: false,
            code: 'INVALID_TEMPLATE_INPUT',
            template: prepared.name,
            missing: [],
            errors: [normalized.error],
          },
          secrets,
        );
      }
      // R2 P1-2: rewrite this block's placeholder to a unique indexed form.
      let renderedValue = normalized.value;
      const foldedBefore = externalFolded.length;
      if (foldedBefore > 0) {
        const entry = externalFolded[foldedBefore - 1];
        const unique = `${entry.placeholder} #${foldedBefore - 1}`;
        renderedValue = renderedValue.replace(entry.placeholder, unique);
        externalFolded[foldedBefore - 1] = { ...entry, placeholder: unique };
      }
      renderedBlocks.push({ type: 'summary', markdown: renderedValue });
    } else if (block.type === 'callout') {
      let titleValue = null;
      if (block.titleTokens !== null) {
        const rendered = renderTokens(
          block.titleTokens,
          values,
          MAX_BLOCK_TITLE,
          `${path}.title`,
          renderState,
          secrets,
          'single-line',
        );
        if (!rendered.ok) {
          return sanitizeEnvelope(
            {
              ok: false,
              code: 'INVALID_TEMPLATE_INPUT',
              template: prepared.name,
              missing: [],
              errors: [rendered.error],
            },
            secrets,
          );
        }
        titleValue = rendered.value;
      }
      const normalized = renderBlockMarkdown(
        block.markdownTokens,
        values,
        MAX_BLOCK_MARKDOWN,
        `${path}.markdown`,
        renderState,
        externalFolded,
        profile,
      );
      if (!normalized.ok) {
        return sanitizeEnvelope(
          {
            ok: false,
            code: 'INVALID_TEMPLATE_INPUT',
            template: prepared.name,
            missing: [],
            errors: [normalized.error],
          },
          secrets,
        );
      }
      // R2 P1-2: unique indexed placeholder for this block's fold entry.
      let calloutValue = normalized.value;
      const foldedBeforeCallout = externalFolded.length;
      if (foldedBeforeCallout > 0) {
        const entry = externalFolded[foldedBeforeCallout - 1];
        const unique = `${entry.placeholder} #${foldedBeforeCallout - 1}`;
        calloutValue = calloutValue.replace(entry.placeholder, unique);
        externalFolded[foldedBeforeCallout - 1] = { ...entry, placeholder: unique };
      }
      const callout = { type: 'callout', tone: block.tone, markdown: calloutValue };
      if (titleValue !== null) callout.title = titleValue;
      renderedBlocks.push(callout);
    } else if (block.type === 'collapsible') {
      const titleRendered = renderTokens(
        block.titleTokens,
        values,
        MAX_BLOCK_TITLE,
        `${path}.title`,
        renderState,
        secrets,
        'single-line',
      );
      if (!titleRendered.ok) {
        return sanitizeEnvelope(
          {
            ok: false,
            code: 'INVALID_TEMPLATE_INPUT',
            template: prepared.name,
            missing: [],
            errors: [titleRendered.error],
          },
          secrets,
        );
      }
      const normalized = renderBlockMarkdown(
        block.markdownTokens,
        values,
        MAX_BLOCK_MARKDOWN,
        `${path}.markdown`,
        renderState,
        externalFolded,
        profile,
      );
      if (!normalized.ok) {
        return sanitizeEnvelope(
          {
            ok: false,
            code: 'INVALID_TEMPLATE_INPUT',
            template: prepared.name,
            missing: [],
            errors: [normalized.error],
          },
          secrets,
        );
      }
      // R2 P1-2: unique indexed placeholder for this block's fold entry.
      let collapsibleValue = normalized.value;
      const foldedBeforeCollapsible = externalFolded.length;
      if (foldedBeforeCollapsible > 0) {
        const entry = externalFolded[foldedBeforeCollapsible - 1];
        const unique = `${entry.placeholder} #${foldedBeforeCollapsible - 1}`;
        collapsibleValue = collapsibleValue.replace(entry.placeholder, unique);
        externalFolded[foldedBeforeCollapsible - 1] = { ...entry, placeholder: unique };
      }
      renderedBlocks.push({
        type: 'collapsible',
        title: titleRendered.value,
        expanded: block.expanded,
        markdown: collapsibleValue,
      });
    } else if (block.type === 'divider') {
      renderedBlocks.push({ type: 'divider' });
    } else if (block.type === 'image') {
      let altValue = null;
      if (block.altTokens !== null) {
        const rendered = renderTokens(
          block.altTokens,
          values,
          MAX_BLOCK_ALT,
          `${path}.alt`,
          renderState,
          secrets,
          'single-line',
        );
        if (!rendered.ok) {
          return sanitizeEnvelope(
            {
              ok: false,
              code: 'INVALID_TEMPLATE_INPUT',
              template: prepared.name,
              missing: [],
              errors: [rendered.error],
            },
            secrets,
          );
        }
        altValue = rendered.value;
      }
      const image = { type: 'image', img_key: block.imgKey };
      if (altValue !== null) image.alt = altValue;
      renderedBlocks.push(image);
    } else if (
      block.type === 'metric_row' ||
      block.type === 'checklist' ||
      block.type === 'diff_summary' ||
      block.type === 'review_bug_matrix'
    ) {
      // P2-7: interpolate declared {{field}} placeholders in string leaves
      // so structured external blocks receive runtime values instead of raw
      // template syntax; the IR validators then enforce the same bounds.
      renderedBlocks.push(interpolateRawBlock(block.raw, values, prepared.fieldNames));
    }
  }

  if (renderedBlocks.length + 1 > MAX_BLOCKS) {
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors: [
          errorEntry(
            'blocks',
            'INVALID_LENGTH',
            `must contain at most ${MAX_BLOCKS} blocks including the generated actions block`,
            'Declare fewer content blocks so the complete card stays within 64 blocks.',
          ),
        ],
      },
      secrets,
    );
  }

  // Candidate protocol request
  const candidate = {
    request_id: requestId,
    source_bot: sourceBot,
    kind: prepared.kind,
    title: titleResult.value,
    summary: summaryResult.value,
    allow_input: allowInputValue,
  };
  if (subjectId.length > 0) candidate.subject_id = subjectId;
  if (subjectRevision.length > 0) candidate.subject_revision = subjectRevision;
  if (prepared.options !== null) candidate.options = sanitizeOptionsClone(prepared.options, secrets);
  for (const key of ['goal_id', 'item_id', 'urgency', 'expires_at']) {
    if (optionalCommon[key]) candidate[key] = optionalCommon[key].value;
  }
  const protocolResult = validateDecisionRequest(candidate);
  if (!protocolResult.ok) {
    const protocolMissing = [];
    const protocolErrors = [];
    for (const entry of protocolResult.errors) {
      const diag = sanitizeProtocolDiagnostic(entry);
      const top = topProtocolField(diag.field);
      const hint = protocolHint(top, EXTERNAL_PROTOCOL_HINT_OPTS);
      if (diag.code === 'MISSING_FIELD' && top !== 'options') {
        protocolMissing.push(missingEntry(diag.field, diag.why, hint, 'MISSING_FIELD'));
      } else {
        protocolErrors.push(errorEntry(diag.field, diag.code, diag.why, hint));
      }
    }
    if (protocolMissing.length > 0) {
      const envelope = {
        ok: false,
        code: 'MISSING_REQUIRED_EVIDENCE',
        template: prepared.name,
        missing: protocolMissing,
      };
      if (protocolErrors.length > 0) envelope.errors = protocolErrors;
      return sanitizeEnvelope(envelope, secrets);
    }
    return sanitizeEnvelope(
      {
        ok: false,
        code: 'INVALID_TEMPLATE_INPUT',
        template: prepared.name,
        missing: [],
        errors:
          protocolErrors.length > 0
            ? protocolErrors
            : [
                errorEntry(
                  '$',
                  'INVALID_CONTENT',
                  'request failed protocol validation',
                  'Provide valid input matching this template.',
                ),
              ],
      },
      secrets,
    );
  }
  const normalizedRequest = protocolResult.request;

  const blocks = [...renderedBlocks, { type: 'actions', request: normalizedRequest }];
  // P1-5: renderedBlocks already went through renderBlockMarkdown which
  // normalized markdown and collected fold entries into `externalFolded`
  // (declared above). `when_field` is an external-template compile-time gate,
  // not an IR field — strip it before delegating to the built-in IR validators
  // so the same bounds/enums/code apply (one implementation, two entry points).
  const normalizedBlocks = blocks.map((block) => {
    const entry = { ...block };
    if ('when_field' in entry) delete entry.when_field;
    return entry;
  });
  const blockCheck = validateBlocks(normalizedBlocks);
  if (!blockCheck.ok) {
    const blockErrors = blockCheck.errors.map((entry) => {
      const field = mapBlockErrorPath(entry.path);
      const allowedCodes = new Set([
        'INVALID_CONTENT',
        'INVALID_LENGTH',
        'INVALID_TYPE',
        'UNKNOWN_FIELD',
        'MISSING_FIELD',
      ]);
      const code = allowedCodes.has(entry.code) ? entry.code : 'INVALID_CONTENT';
      return errorEntry(
        field,
        code,
        entry.message || 'invalid block content',
        'Adjust the declared block templates so every block satisfies the safe semantic block bounds.',
      );
    });
    return sanitizeEnvelope(
      { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: blockErrors },
      secrets,
    );
  }

  // Use the guarded renderer so folded[] entries become real collapsible_panel
  // elements (P1-5 fix: no literal <!-- folded --> placeholder in the card).
  // R2 P1-4: the frozen guarded API returns { elements, warnings }.
  // R3 P1-3: pass the real header/config envelope so the degrade ladder
  // measures against the assembled card, not a synthetic envelope-less one.
  let elements;
  const guardedWarnings = [];
  const headerTitle = truncateText(
    `[${prepared.name} · ${normalizedRequest.source_bot}] ${normalizedRequest.title}`,
    MAX_BLOCK_TITLE,
  );
  const header = {
    title: { tag: 'plain_text', content: headerTitle },
    template: headerTemplateFor(normalizedRequest),
  };
  const config = { width_mode: 'fill', update_multi: true };
  const rendered = renderL4Blocks(normalizedBlocks, {
    profile,
    folded: externalFolded,
    warnings: guardedWarnings,
    header,
    config,
  });
  elements = rendered.elements;
  // R3 P2-2: Strategy B non-blocking warning policy — guarded warnings
  // (e.g. a runtime review_links value with a javascript: URL) must NOT
  // turn compilation into a hard INVALID_TEMPLATE_INPUT error. The
  // renderer already scrubbed the unsafe URL and preserved the label;
  // the warnings travel with the successful compile envelope so callers
  // can surface them alongside the card.
  const warningEntries = sanitizeTemplatePayload(
    sanitizeL4Warnings(guardedWarnings).map((w) => {
      const entry = errorEntry(
        'blocks',
        w.code,
        typeof w.message === 'string' ? w.message : `template warning ${w.code}`,
        typeof w.suggestion === 'string' ? w.suggestion : 'Review the compiled template content.',
      );
      for (const key of [
        'reason',
        'adapter',
        'bytes_over',
        'elements_over',
        'bytes',
        'chars',
        'kind',
        'count',
        'stage',
        'limit',
        'cell_path',
      ]) {
        if (w[key] !== undefined) entry[key] = w[key];
      }
      return entry;
    }),
    secrets,
  );

  const card = {
    schema: '2.0',
    config,
    header,
    body: { elements },
  };

  let safeResult;
  try {
    safeResult = sanitizeTemplatePayload(
      { request: normalizedRequest, blocks: normalizedBlocks, elements, card },
      secrets,
    );
  } catch {
    return {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: prepared.name,
      missing: [],
      errors: [
        errorEntry(
          '$',
          'TEMPLATE_COMPILE_ERROR',
          'compiled output failed sanitization',
          'Adjust the template definitions and try again.',
        ),
      ],
    };
  }

  // Fail-closed post-sanitization revalidation
  const finalProtocol = validateDecisionRequest(safeResult.request);
  if (!finalProtocol.ok) {
    return {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: prepared.name,
      missing: [],
      errors: [
        errorEntry(
          '$',
          'TEMPLATE_COMPILE_ERROR',
          'compiled request failed post-sanitization validation',
          'Adjust template definitions and try again.',
        ),
      ],
    };
  }
  const finalBlocks = validateBlocks(safeResult.blocks);
  if (!finalBlocks.ok) {
    return {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: prepared.name,
      missing: [],
      errors: [
        errorEntry(
          '$',
          'TEMPLATE_COMPILE_ERROR',
          'compiled blocks failed post-sanitization validation',
          'Adjust template definitions and try again.',
        ),
      ],
    };
  }
  // Use the guarded elements (which already have folded panels substituted)
  // instead of re-rendering from blocks (which would lose the panels).
  const finalElements = elements;
  const headerContent =
    safeResult.card && safeResult.card.header && safeResult.card.header.title
      ? safeResult.card.header.title.content
      : '';
  if (typeof headerContent !== 'string' || headerContent.length === 0 || headerContent.length > MAX_BLOCK_TITLE) {
    return {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: prepared.name,
      missing: [],
      errors: [
        errorEntry(
          '$',
          'TEMPLATE_COMPILE_ERROR',
          'compiled card header failed post-sanitization validation',
          'Adjust template definitions and try again.',
        ),
      ],
    };
  }

  return {
    ok: true,
    template: prepared.name,
    schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
    source: 'external',
    request: safeResult.request,
    blocks: safeResult.blocks,
    elements: finalElements,
    card: safeResult.card,
    warnings: warningEntries,
  };
}

function runCompile(prepared, input, context) {
  const secrets = contextSecrets(context);
  try {
    return compileWithPrepared(prepared, input, secrets, resolveActiveProfile(context));
  } catch {
    return compileError(
      prepared.name,
      secrets,
      'template compilation failed unexpectedly',
      'TEMPLATE_COMPILE_ERROR',
      '$',
      { hint: 'Check the template definitions and input shape, then try again.' },
    );
  }
}

function runValidate(prepared, input, context) {
  const secrets = contextSecrets(context);
  try {
    const compiled = compileWithPrepared(prepared, input, secrets, resolveActiveProfile(context));
    if (compiled.ok) {
      return {
        ok: true,
        template: prepared.name,
        schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
        source: 'external',
      };
    }
    return compiled;
  } catch {
    return compileError(
      prepared.name,
      secrets,
      'template compilation failed unexpectedly',
      'TEMPLATE_COMPILE_ERROR',
      '$',
      { hint: 'Check the template definitions and input shape, then try again.' },
    );
  }
}

function baseJsonSchema(prepared) {
  const properties = {};
  const required = ['request_id'];
  for (const field of prepared.fields) {
    const property = {
      type: field.type === 'string' ? 'string' : 'array',
      description: field.description,
    };
    if (field.type === 'string') {
      property.minLength = field.required ? 1 : 0;
      property.maxLength = field.max_length;
      if (field.single_line) property.pattern = '^[^\\u0000-\\u001f\\u007f-\\u009f]+$';
    } else {
      property.maxItems = MAX_EXTERNAL_LIST_ITEMS;
      property.minItems = field.required ? 1 : 0;
      property.items = {
        type: 'string',
        minLength: 1,
        maxLength: field.max_length,
      };
      property.description = field.description;
    }
    properties[field.name] = property;
    if (field.required) required.push(field.name);
  }

  return buildEnvelopeJsonSchema({
    title: `agent-lark-ui ${prepared.name} external template input`,
    description: prepared.description,
    required,
    properties,
    includeImages: false,
    includeTables: false,
    includeOptions: false,
    allowInputDefault: false,
    allowInputDescription: 'Optional approval input toggle; defaults to false.',
  });
}

export function buildExternalTemplate(input, options = {}) {
  const secrets = normalizeTemplateSecrets(options?.secrets);
  let prepared = getPreparedByDefinition(input);
  if (!prepared) {
    const validated = validateExternalTemplateDefinition(input, { secrets });
    if (!validated.ok) {
      throw new TemplateValidationError(validated);
    }
    prepared = getPreparedByDefinition(validated.definition);
  }

  let exampleResult;
  try {
    exampleResult = compileWithPrepared(prepared, prepared.minimalExample, secrets);
  } catch {
    exampleResult = null;
  }
  if (!exampleResult || !exampleResult.ok) {
    const compileCode =
      exampleResult && typeof exampleResult.code === 'string' && exampleResult.code.length > 0
        ? exampleResult.code
        : 'TEMPLATE_COMPILE_ERROR';
    const why = `minimal_example did not compile (${compileCode})`;
    const hint = 'Fix minimal_example so it compiles against this template.';
    const result = {
      ok: false,
      code: 'INVALID_EXTERNAL_TEMPLATE',
      template: prepared.name,
      errors: finalizeErrors([errorEntry('minimal_example', 'INVALID_EXAMPLE', why, hint)], secrets),
    };
    throw new TemplateValidationError(result);
  }

  const baseSchema = deepFreeze(
    structuredClone({
      template: prepared.name,
      schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
      json_schema: baseJsonSchema(prepared),
      minimal_example: prepared.minimalExample,
    }),
  );

  const getSchema = (context = {}) => {
    const runtimeSecrets = contextSecrets(context);
    const clone = structuredClone(baseSchema);
    return sanitizeTemplatePayload(clone, runtimeSecrets);
  };

  return Object.freeze({
    name: prepared.name,
    version: prepared.version,
    description: prepared.description,
    source: 'external',
    template_schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
    validate(input, context = {}) {
      return runValidate(prepared, input, context);
    },
    compile(input, context = {}) {
      return runCompile(prepared, input, context);
    },
    getSchema,
  });
}
