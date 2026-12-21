import {
  CALLOUT_TONES,
  MAX_BLOCK_ALT,
  MAX_BLOCK_MARKDOWN,
  MAX_BLOCK_TITLE,
  MAX_BLOCKS,
  interpolateRawBlock,
  validateBlocks,
} from '../blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { renderL4Blocks, sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { normalizeMarkdownForCard } from '../markdown-normalize.mjs';
import { headerTemplateFor } from '../hitl-card.mjs';
import { DECISION_KINDS, validateDecisionRequest } from '../hitl-protocol.mjs';
import { TemplateValidationError } from './pr-review.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';

export const EXTERNAL_TEMPLATE_SCHEMA_VERSION = '1.0';
export const MAX_EXTERNAL_FIELDS = 32;
export const MAX_EXTERNAL_BLOCKS = 32;
export const MAX_EXTERNAL_LIST_ITEMS = 20;
export const MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20_000;
export const MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64;
export const MAX_EXTERNAL_INPUT_CHARS = 262_144;
export const MAX_EXTERNAL_RENDERED_CHARS = 262_144;
export const MAX_EXTERNAL_INPUT_DEPTH = 32;

export const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

export const RESERVED_FIELD_NAMES = Object.freeze([
  '__proto__',
  'constructor',
  'prototype',
  'request_id',
  'source_bot',
  'source_agent',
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
]);

const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_KEYS);
const RESERVED_FIELD_SET = new Set(RESERVED_FIELD_NAMES);
const DECLARED_FIELD_TYPES = Object.freeze(['string', 'string_list']);
const BLOCK_TYPES = Object.freeze([
  'summary',
  'callout',
  'collapsible',
  'divider',
  'image',
  'metric_row',
  'checklist',
  'diff_summary',
  'review_bug_matrix',
]);
const FORBIDDEN_BLOCK_TYPES = Object.freeze(['actions']);
const FIELD_DEF_KEYS = Object.freeze([
  'name',
  'type',
  'required',
  'single_line',
  'max_length',
  'description',
  'hint',
]);
const TOP_LEVEL_KEYS = Object.freeze([
  'template_schema_version',
  'template',
  'version',
  'description',
  'kind',
  'title_template',
  'summary_template',
  'fields',
  'options',
  'subject',
  'blocks',
  'minimal_example',
]);
const SUBJECT_KEYS = Object.freeze(['id_template', 'revision_template']);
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
const BLOCK_ALLOWED_KEYS = Object.freeze({
  summary: ['type', 'when_field', 'markdown'],
  callout: ['type', 'when_field', 'tone', 'title', 'markdown'],
  collapsible: ['type', 'when_field', 'title', 'expanded', 'markdown'],
  divider: ['type', 'when_field'],
  image: ['type', 'when_field', 'img_key', 'alt'],
  metric_row: ['type', 'when_field', 'items'],
  checklist: ['type', 'when_field', 'items'],
  diff_summary: ['type', 'when_field', 'files', 'added', 'deleted', 'key_files', 'details'],
  review_bug_matrix: ['type', 'when_field', 'categories', 'review_links'],
});
const OPTION_ALLOWED_KEYS = Object.freeze(['id', 'label', 'style', 'description', 'button_label', 'recommended']);
const OPTION_FORBIDDEN_KEYS = new Set(['payload']);

const TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const PLACEHOLDER_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const IMG_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MULTILINE_DISALLOWED_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const WHITESPACE_RE = /^\s*$/;
const NEWLINE_GLOBAL_RE = /\r\n?/g;

const REDACTED = '[REDACTED]';
const ACCESSOR_SENTINEL = Object.freeze({ code: 'ACCESSOR' });
const VALIDATED_DEFINITIONS = new WeakSet();
const PREPARED_BY_DEFINITION = new WeakMap();

const HINT_REQUEST_ID_MISSING =
  'Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "req_pr_review_123".';
const HINT_REQUEST_ID_INVALID =
  'Generate a unique request_id, e.g. "req_pr_review_123".';
const HINT_SOURCE_MISSING =
  'Provide source_bot (or the source_agent alias) identifying the producing bot/agent.';
const HINT_SOURCE_INVALID =
  'Provide source_bot (or the source_agent alias) as a non-empty string.';
const HINT_SOURCE_SHORT = 'Use a short bot/agent identifier such as "pr-reviewer".';
const HINT_SOURCE_CONTROL = 'Use a plain bot/agent identifier.';

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwnData(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.prototype.hasOwnProperty.call(desc, 'value')) {
    return { present: true, accessor: true, value: undefined };
  }
  return { present: true, value: desc.value };
}

function readInputOwn(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.prototype.hasOwnProperty.call(desc, 'value')) throw ACCESSOR_SENTINEL;
  return { present: true, value: desc.value };
}

function readArraySlot(array, index) {
  const desc = Object.getOwnPropertyDescriptor(array, String(index));
  if (!desc) return { present: false, value: undefined };
  if (!Object.prototype.hasOwnProperty.call(desc, 'value')) throw ACCESSOR_SENTINEL;
  return { present: true, value: desc.value };
}

function isDenseArray(array) {
  if (!Array.isArray(array)) return false;
  for (let index = 0; index < array.length; index += 1) {
    if (!hasOwn(array, index)) return false;
    const desc = Object.getOwnPropertyDescriptor(array, String(index));
    if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) return false;
  }
  return true;
}

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function childPathSafe(base, key) {
  if (typeof key === 'string' && SAFE_PATH_SEGMENT_RE.test(key)) return `${base}.${key}`;
  return `${base}.[?]`;
}

function containsPlaceholder(value) {
  return typeof value === 'string' && (value.includes('{{') || value.includes('}}'));
}

function normalizeNewlines(value) {
  return value.replace(NEWLINE_GLOBAL_RE, '\n');
}

function truncateText(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => deepClone(item));
  const clone = {};
  for (const key of Object.keys(value)) {
    clone[key] = deepClone(value[key]);
  }
  return clone;
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && Object.prototype.hasOwnProperty.call(desc, 'value')) {
      deepFreeze(desc.value, seen);
    }
  }
  return Object.freeze(value);
}

function contextSecrets(context) {
  if (context === null || typeof context !== 'object') return [];
  const desc = Object.getOwnPropertyDescriptor(context, 'secrets');
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) return [];
  return normalizeTemplateSecrets(desc.value);
}

function issue(field, code, why, hint) {
  return { field, code, why, hint };
}

function finalizeErrors(errors, secrets) {
  const seen = new Set();
  const cleaned = [];
  for (const entry of errors) {
    const field = sanitizeTemplateDiagnostic(entry.field, secrets, 400);
    const code = sanitizeTemplateDiagnostic(entry.code, secrets, 128);
    const why = sanitizeTemplateDiagnostic(entry.why, secrets);
    const hint = sanitizeTemplateDiagnostic(entry.hint, secrets);
    const key = `${field}\u0000${code}\u0000${why}\u0000${hint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push({ field, code, why, hint });
  }
  cleaned.sort(
    (left, right) =>
      compareStrings(left.field, right.field) ||
      compareStrings(left.code, right.code) ||
      compareStrings(left.why, right.why) ||
      compareStrings(left.hint, right.hint),
  );
  return cleaned;
}

function sanitizeEnvelope(envelope, secrets) {
  if (envelope.missing) envelope.missing = finalizeErrors(envelope.missing, secrets);
  if (envelope.errors) envelope.errors = finalizeErrors(envelope.errors, secrets);
  return envelope;
}

function safeRawTemplateName(raw) {
  if (!isPlainObject(raw)) return null;
  const desc = Object.getOwnPropertyDescriptor(raw, 'template');
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) return null;
  if (typeof desc.value !== 'string' || !TEMPLATE_NAME_RE.test(desc.value)) return null;
  return desc.value;
}

function scanForbiddenDeclaration(value, path, errors, seen, depth) {
  if (value === null || typeof value !== 'object') return;
  if (depth > 64 || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) continue;
      scanForbiddenDeclaration(desc.value, `${path}[${index}]`, errors, seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    seen.delete(value);
    return;
  }
  for (const name of names) {
    if (FORBIDDEN_KEY_SET.has(name)) {
      errors.push(
        issue(
          path,
          'FORBIDDEN_KEY',
          'contains a forbidden key',
          'Remove forbidden keys from template declarations.',
        ),
      );
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value')) continue;
    scanForbiddenDeclaration(desc.value, childPathSafe(path, name), errors, seen, depth + 1);
  }
  seen.delete(value);
}

function scrubStaticSingleLine(value, field, errors, secrets, max, min) {
  const scrubbed = sanitizeTemplateText(value, secrets);
  if (SINGLE_LINE_CONTROL_RE.test(scrubbed)) {
    errors.push(
      issue(field, 'INVALID_CONTENT', 'must not contain control characters', 'Remove control characters from this value.'),
    );
    return null;
  }
  const trimmed = scrubbed.trim();
  if (trimmed.length < min) {
    errors.push(
      issue(field, 'INVALID_CONTENT', 'must not be blank', 'Provide a non-blank value.'),
    );
    return null;
  }
  if (trimmed.length > max) {
    errors.push(
      issue(field, 'INVALID_LENGTH', `must be at most ${max} characters`, `Shorten this value to at most ${max} characters.`),
    );
    return null;
  }
  return trimmed;
}

function tokenizeTemplate(raw, path, declaredNames, multiline, errors, secrets) {
  if (raw.length > MAX_EXTERNAL_TEMPLATE_STRING_CHARS) {
    errors.push(
      issue(
        path,
        'INVALID_LENGTH',
        `must be at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters`,
        `Shorten the template string to at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters.`,
      ),
    );
    return null;
  }
  const tokens = [];
  let placeholderCount = 0;

  function pushLiteral(text) {
    if (text.length === 0) return true;
    let literal = sanitizeTemplateText(text, secrets);
    if (multiline) literal = normalizeNewlines(literal);
    const badControl = multiline
      ? MULTILINE_DISALLOWED_RE.test(literal)
      : SINGLE_LINE_CONTROL_RE.test(literal);
    if (badControl) {
      errors.push(
        issue(
          path,
          'INVALID_CONTENT',
          'must not contain disallowed control characters',
          'Remove control characters from the template string.',
        ),
      );
      return false;
    }
    tokens.push(Object.freeze({ kind: 'literal', text: literal }));
    return true;
  }

  let cursor = 0;
  let literalStart = 0;
  while (cursor < raw.length) {
    if (raw.charCodeAt(cursor) === 0x7b && raw.charCodeAt(cursor + 1) === 0x7b) {
      if (!pushLiteral(raw.slice(literalStart, cursor))) return null;
      const close = raw.indexOf('}}', cursor + 2);
      if (close === -1) {
        errors.push(
          issue(
            path,
            'INVALID_PLACEHOLDER_SYNTAX',
            'contains malformed placeholder syntax',
            'Use placeholders of the form {{field_name}}.',
          ),
        );
        return null;
      }
      const inner = raw.slice(cursor + 2, close);
      if (!PLACEHOLDER_NAME_RE.test(inner)) {
        errors.push(
          issue(
            path,
            'INVALID_PLACEHOLDER_SYNTAX',
            'contains malformed placeholder syntax',
            'Use placeholders of the form {{field_name}} without spaces or extra braces.',
          ),
        );
        return null;
      }
      if (!declaredNames.has(inner)) {
        errors.push(
          issue(
            path,
            'UNKNOWN_PLACEHOLDER',
            'references an undeclared field placeholder',
            'Reference only names declared in fields[].name.',
          ),
        );
        return null;
      }
      placeholderCount += 1;
      if (placeholderCount > MAX_EXTERNAL_PLACEHOLDERS_PER_STRING) {
        errors.push(
          issue(
            path,
            'INVALID_LENGTH',
            `must contain at most ${MAX_EXTERNAL_PLACEHOLDERS_PER_STRING} placeholders`,
            `Reduce the number of placeholders to at most ${MAX_EXTERNAL_PLACEHOLDERS_PER_STRING}.`,
          ),
        );
        return null;
      }
      tokens.push(Object.freeze({ kind: 'field', name: inner }));
      cursor = close + 2;
      literalStart = cursor;
      continue;
    }
    if (raw.charCodeAt(cursor) === 0x7d && raw.charCodeAt(cursor + 1) === 0x7d) {
      errors.push(
        issue(
          path,
          'INVALID_PLACEHOLDER_SYNTAX',
          'contains malformed placeholder syntax',
          'Remove stray "}}" or use placeholders of the form {{field_name}}.',
        ),
      );
      return null;
    }
    cursor += 1;
  }
  if (!pushLiteral(raw.slice(literalStart))) return null;

  let scrubbedLength = 0;
  for (const token of tokens) {
    if (token.kind === 'literal') scrubbedLength += token.text.length;
    else scrubbedLength += token.name.length + 4;
    if (scrubbedLength > MAX_EXTERNAL_TEMPLATE_STRING_CHARS) {
      errors.push(
        issue(
          path,
          'INVALID_LENGTH',
          `must be at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters after sanitization`,
          `Shorten the template string to at most ${MAX_EXTERNAL_TEMPLATE_STRING_CHARS} characters.`,
        ),
      );
      return null;
    }
  }
  return tokens;
}

function sanitizeOptionsClone(options, secrets) {
  if (options === null) return undefined;
  return options.map((option) => {
    const cloned = {};
    for (const key of OPTION_ALLOWED_KEYS) {
      if (!hasOwn(option, key)) continue;
      const value = option[key];
      cloned[key] = typeof value === 'string' ? sanitizeTemplateText(value, secrets) : value;
    }
    return cloned;
  });
}

function protocolHint(field) {
  if (field === 'options') {
    return 'Provide static options with unique ids and valid styles for this template kind.';
  }
  if (field === 'goal_id') return 'Provide a non-empty goal_id string or omit it.';
  if (field === 'item_id') return 'Provide a non-empty string/number item_id or omit it.';
  if (field === 'urgency') return 'Use one of: normal, warning, critical.';
  if (field === 'expires_at') return 'Use an ISO-8601 UTC timestamp such as "2026-01-01T00:00:00Z".';
  if (field === 'allow_input') return 'Use a boolean allow_input value.';
  return 'Provide a valid value for this field.';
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

function validateExternalDeclaration(rawInput, secrets) {
  const errors = [];
  const rawTemplateName = safeRawTemplateName(rawInput);
  if (!isPlainObject(rawInput)) {
    errors.push(
      issue(
        '$',
        'INVALID_TYPE',
        'template declaration must be a plain object',
        'Provide a single JSON object describing the external template.',
      ),
    );
    return { ok: false, errors: finalizeErrors(errors, secrets) };
  }

  const forbiddenErrors = [];
  scanForbiddenDeclaration(rawInput, '$', forbiddenErrors, new WeakSet(), 0);
  if (forbiddenErrors.length > 0) {
    return { ok: false, errors: finalizeErrors(forbiddenErrors, secrets) };
  }

  const topKeys = Object.keys(rawInput);
  if (topKeys.some((key) => !TOP_LEVEL_KEYS.includes(key))) {
    errors.push(
      issue(
        '$',
        'UNKNOWN_FIELD',
        'contains an unknown field',
        `Allowed keys: ${TOP_LEVEL_KEYS.join(', ')}.`,
      ),
    );
  }

  let templateName = null;
  let version = null;
  let description = '';
  let kind = 'approval';
  let kindValid = true;
  let declaredNames = new Set();

  const schemaDesc = readOwnData(rawInput, 'template_schema_version');
  if (!schemaDesc.present || schemaDesc.value === undefined) {
    errors.push(
      issue(
        'template_schema_version',
        'MISSING_FIELD',
        'is required',
        `Set template_schema_version to "${EXTERNAL_TEMPLATE_SCHEMA_VERSION}".`,
      ),
    );
  } else if (
    typeof schemaDesc.value !== 'string' ||
    schemaDesc.value !== EXTERNAL_TEMPLATE_SCHEMA_VERSION
  ) {
    errors.push(
      issue(
        'template_schema_version',
        'UNSUPPORTED_TEMPLATE_SCHEMA_VERSION',
        `must be the string "${EXTERNAL_TEMPLATE_SCHEMA_VERSION}"`,
        `Use template_schema_version "${EXTERNAL_TEMPLATE_SCHEMA_VERSION}".`,
      ),
    );
  }

  const templateDesc = readOwnData(rawInput, 'template');
  if (!templateDesc.present || templateDesc.value === undefined) {
    errors.push(
      issue(
        'template',
        'MISSING_FIELD',
        'is required',
        'Provide a template name matching ^[a-z0-9][a-z0-9-]{0,63}$.',
      ),
    );
  } else if (typeof templateDesc.value !== 'string') {
    errors.push(issue('template', 'INVALID_TYPE', 'must be a string', 'Provide a lowercase template name.'));
  } else if (!TEMPLATE_NAME_RE.test(templateDesc.value)) {
    errors.push(
      issue(
        'template',
        'INVALID_CONTENT',
        'must match ^[a-z0-9][a-z0-9-]{0,63}$',
        'Use 1-64 lowercase letters, digits, or hyphens, starting with a letter or digit.',
      ),
    );
  } else {
    templateName = templateDesc.value;
  }

  const versionDesc = readOwnData(rawInput, 'version');
  if (!versionDesc.present || versionDesc.value === undefined) {
    errors.push(
      issue('version', 'MISSING_FIELD', 'is required', 'Provide a short template version such as "1.0.0".'),
    );
  } else if (typeof versionDesc.value !== 'string') {
    errors.push(issue('version', 'INVALID_TYPE', 'must be a string', 'Provide a version string.'));
  } else if (!VERSION_RE.test(versionDesc.value)) {
    errors.push(
      issue(
        'version',
        'INVALID_CONTENT',
        'must match ^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$',
        'Use 1-32 version characters from [0-9A-Za-z._-].',
      ),
    );
  } else {
    version = versionDesc.value;
  }

  const descriptionDesc = readOwnData(rawInput, 'description');
  if (!descriptionDesc.present || descriptionDesc.value === undefined) {
    errors.push(
      issue('description', 'MISSING_FIELD', 'is required', 'Provide a short human-readable description.'),
    );
  } else if (typeof descriptionDesc.value !== 'string') {
    errors.push(issue('description', 'INVALID_TYPE', 'must be a string', 'Provide a plain description string.'));
  } else if (containsPlaceholder(descriptionDesc.value)) {
    errors.push(
      issue(
        'description',
        'PLACEHOLDER_NOT_ALLOWED',
        'must not contain template placeholders',
        'Use placeholders only inside allowed template-string leaf fields.',
      ),
    );
  } else {
    const scrubbed = scrubStaticSingleLine(descriptionDesc.value, 'description', errors, secrets, 200, 1);
    if (scrubbed !== null) description = scrubbed;
  }

  const kindDesc = readOwnData(rawInput, 'kind');
  if (kindDesc.present && kindDesc.value !== undefined) {
    if (typeof kindDesc.value !== 'string') {
      errors.push(issue('kind', 'INVALID_TYPE', 'must be a string', 'Use approval, single_choice, or action_trigger.'));
      kindValid = false;
    } else if (containsPlaceholder(kindDesc.value)) {
      errors.push(
        issue(
          'kind',
          'PLACEHOLDER_NOT_ALLOWED',
          'must not contain template placeholders',
          'Use a static decision kind.',
        ),
      );
      kindValid = false;
    } else if (!DECISION_KINDS.includes(kindDesc.value)) {
      errors.push(
        issue('kind', 'INVALID_CONTENT', 'must be approval, single_choice, or action_trigger', 'Use a supported decision kind.'),
      );
      kindValid = false;
    } else {
      kind = kindDesc.value;
    }
  }
  const kindForValidation = kindValid ? kind : 'approval';

  // Fields
  const normalizedFields = [];
  const seenFieldNames = new Set();
  const fieldsDesc = readOwnData(rawInput, 'fields');
  if (!fieldsDesc.present || fieldsDesc.value === undefined) {
    errors.push(
      issue('fields', 'MISSING_FIELD', 'is required', 'Provide 1-32 declared field definitions.'),
    );
  } else if (!Array.isArray(fieldsDesc.value)) {
    errors.push(
      issue('fields', 'INVALID_TYPE', 'must be an array of field definitions', 'Provide a JSON array of field definitions.'),
    );
  } else if (fieldsDesc.value.length < 1 || fieldsDesc.value.length > MAX_EXTERNAL_FIELDS) {
    errors.push(
      issue(
        'fields',
        'INVALID_LENGTH',
        `must contain between 1 and ${MAX_EXTERNAL_FIELDS} fields`,
        `Provide between 1 and ${MAX_EXTERNAL_FIELDS} field definitions.`,
      ),
    );
  } else if (!isDenseArray(fieldsDesc.value)) {
    errors.push(
      issue('fields', 'INVALID_TYPE', 'must be a dense array of field definitions', 'Remove empty array slots.'),
    );
  } else {
    for (let index = 0; index < fieldsDesc.value.length; index += 1) {
      const rawField = fieldsDesc.value[index];
      const path = `fields[${index}]`;
      if (!isPlainObject(rawField)) {
        errors.push(issue(path, 'INVALID_TYPE', 'must be a plain field definition object', 'Provide a JSON object.'));
        continue;
      }
      if (Object.keys(rawField).some((key) => !FIELD_DEF_KEYS.includes(key))) {
        errors.push(
          issue(
            path,
            'UNKNOWN_FIELD',
            'contains an unknown field',
            `Allowed keys: ${FIELD_DEF_KEYS.join(', ')}.`,
          ),
        );
      }

      const values = {};
      const blocked = new Set();
      for (const key of FIELD_DEF_KEYS) {
        const desc = readOwnData(rawField, key);
        if (!desc.present || desc.value === undefined) continue;
        if (typeof desc.value === 'string' && containsPlaceholder(desc.value)) {
          errors.push(
            issue(
              `${path}.${key}`,
              'PLACEHOLDER_NOT_ALLOWED',
              'must not contain template placeholders',
              'Use placeholders only inside allowed template-string leaf fields.',
            ),
          );
          blocked.add(key);
          continue;
        }
        values[key] = desc.value;
      }

      let fieldName = null;
      if (!hasOwn(values, 'name') && !blocked.has('name')) {
        errors.push(issue(`${path}.name`, 'MISSING_FIELD', 'is required', 'Provide a field name.'));
      } else if (hasOwn(values, 'name')) {
        const rawName = values.name;
        if (typeof rawName !== 'string') {
          errors.push(issue(`${path}.name`, 'INVALID_TYPE', 'must be a string', 'Provide a lowercase field name.'));
        } else if (RESERVED_FIELD_SET.has(rawName)) {
          errors.push(
            issue(
              `${path}.name`,
              'RESERVED_FIELD_NAME',
              'uses a reserved field name',
              'Choose a field name that is not reserved by the HITL protocol.',
            ),
          );
        } else {
          if (seenFieldNames.has(rawName)) {
            errors.push(
              issue(`${path}.name`, 'DUPLICATE_FIELD', 'duplicates another declared field name', 'Use unique field names.'),
            );
          }
          seenFieldNames.add(rawName);
          if (!FIELD_NAME_RE.test(rawName)) {
            errors.push(
              issue(
                `${path}.name`,
                'INVALID_CONTENT',
                'must match ^[a-z][a-z0-9_]{0,39}$',
                'Use 1-40 lowercase letters, digits, or underscores, starting with a letter.',
              ),
            );
          } else {
            fieldName = rawName;
            declaredNames.add(rawName);
          }
        }
      }

      let fieldType = null;
      if (!hasOwn(values, 'type') && !blocked.has('type')) {
        errors.push(issue(`${path}.type`, 'MISSING_FIELD', 'is required', 'Use "string" or "string_list".'));
      } else if (hasOwn(values, 'type')) {
        if (typeof values.type !== 'string') {
          errors.push(issue(`${path}.type`, 'INVALID_TYPE', 'must be a string', 'Use "string" or "string_list".'));
        } else if (!DECLARED_FIELD_TYPES.includes(values.type)) {
          errors.push(
            issue(`${path}.type`, 'INVALID_CONTENT', 'must be "string" or "string_list"', 'Use "string" or "string_list".'),
          );
        } else {
          fieldType = values.type;
        }
      }

      let required = false;
      if (hasOwn(values, 'required')) {
        if (typeof values.required !== 'boolean') {
          errors.push(issue(`${path}.required`, 'INVALID_TYPE', 'must be a boolean', 'Use true or false.'));
        } else {
          required = values.required;
        }
      }

      let singleLine = false;
      if (hasOwn(values, 'single_line')) {
        if (typeof values.single_line !== 'boolean') {
          errors.push(issue(`${path}.single_line`, 'INVALID_TYPE', 'must be a boolean', 'Use true or false.'));
        } else if (fieldType === 'string_list') {
          errors.push(
            issue(
              `${path}.single_line`,
              'INVALID_CONTENT',
              'is not allowed for string_list fields',
              'single_line applies only to string fields; list items are always single-line.',
            ),
          );
        } else {
          singleLine = values.single_line;
        }
      }

      let maxLength = fieldType === 'string_list' ? 200 : 2000;
      let maxLengthExplicit = false;
      if (hasOwn(values, 'max_length')) {
        if (typeof values.max_length !== 'number' || !Number.isInteger(values.max_length)) {
          errors.push(issue(`${path}.max_length`, 'INVALID_TYPE', 'must be an integer', 'Provide a positive integer.'));
        } else {
          const upper = fieldType === 'string_list' ? 2000 : 20000;
          if (values.max_length < 1 || values.max_length > upper) {
            errors.push(
              issue(
                `${path}.max_length`,
                'INVALID_LENGTH',
                `must be between 1 and ${upper}`,
                `Choose max_length between 1 and ${upper}.`,
              ),
            );
          } else if (fieldType !== null) {
            maxLength = values.max_length;
            maxLengthExplicit = true;
          }
        }
      }

      let fieldDescription = '';
      if (hasOwn(values, 'description')) {
        if (typeof values.description !== 'string') {
          errors.push(issue(`${path}.description`, 'INVALID_TYPE', 'must be a string', 'Provide a short description.'));
        } else {
          const scrubbed = scrubStaticSingleLine(values.description, `${path}.description`, errors, secrets, 200, 0);
          if (scrubbed !== null) fieldDescription = scrubbed;
        }
      }
      let hint = '';
      if (hasOwn(values, 'hint')) {
        if (typeof values.hint !== 'string') {
          errors.push(issue(`${path}.hint`, 'INVALID_TYPE', 'must be a string', 'Provide a short hint.'));
        } else {
          const scrubbed = scrubStaticSingleLine(values.hint, `${path}.hint`, errors, secrets, 300, 0);
          if (scrubbed !== null) hint = scrubbed;
        }
      }

      if (fieldName !== null && fieldType !== null) {
        const normalized = {
          name: fieldName,
          type: fieldType,
          required,
          single_line: singleLine,
          max_length: maxLength,
          description: fieldDescription,
          hint: hint.length > 0 ? hint : undefined,
        };
        if (normalized.hint === undefined) delete normalized.hint;
        normalizedFields.push(normalized);
      }
      void maxLengthExplicit;
    }
  }

  // Top-level templates
  const titleDesc = readOwnData(rawInput, 'title_template');
  let titleTokens = null;
  if (!titleDesc.present || titleDesc.value === undefined) {
    errors.push(
      issue('title_template', 'MISSING_FIELD', 'is required', 'Provide a title_template string with optional placeholders.'),
    );
  } else if (typeof titleDesc.value !== 'string') {
    errors.push(issue('title_template', 'INVALID_TYPE', 'must be a string', 'Provide a title_template string.'));
  } else {
    titleTokens = tokenizeTemplate(titleDesc.value, 'title_template', declaredNames, false, errors, secrets);
  }

  const summaryDesc = readOwnData(rawInput, 'summary_template');
  let summaryTokens = null;
  if (!summaryDesc.present || summaryDesc.value === undefined) {
    errors.push(
      issue('summary_template', 'MISSING_FIELD', 'is required', 'Provide a summary_template string with optional placeholders.'),
    );
  } else if (typeof summaryDesc.value !== 'string') {
    errors.push(issue('summary_template', 'INVALID_TYPE', 'must be a string', 'Provide a summary_template string.'));
  } else {
    summaryTokens = tokenizeTemplate(summaryDesc.value, 'summary_template', declaredNames, true, errors, secrets);
  }

  // Subject
  let subject = null;
  const subjectDesc = readOwnData(rawInput, 'subject');
  if (subjectDesc.present && subjectDesc.value !== undefined) {
    if (!isPlainObject(subjectDesc.value)) {
      errors.push(issue('subject', 'INVALID_TYPE', 'must be a plain object', 'Provide subject templates as a JSON object.'));
    } else {
      if (Object.keys(subjectDesc.value).some((key) => !SUBJECT_KEYS.includes(key))) {
        errors.push(
          issue('subject', 'UNKNOWN_FIELD', 'contains an unknown field', 'Allowed keys: id_template, revision_template.'),
        );
      }
      const subjectObj = { idTokens: null, revisionTokens: null };
      const idDesc = readOwnData(subjectDesc.value, 'id_template');
      if (idDesc.present && idDesc.value !== undefined) {
        if (typeof idDesc.value !== 'string') {
          errors.push(issue('subject.id_template', 'INVALID_TYPE', 'must be a string', 'Provide a subject id template.'));
        } else {
          subjectObj.idTokens = tokenizeTemplate(
            idDesc.value,
            'subject.id_template',
            declaredNames,
            false,
            errors,
            secrets,
          );
        }
      }
      const revDesc = readOwnData(subjectDesc.value, 'revision_template');
      if (revDesc.present && revDesc.value !== undefined) {
        if (typeof revDesc.value !== 'string') {
          errors.push(
            issue('subject.revision_template', 'INVALID_TYPE', 'must be a string', 'Provide a subject revision template.'),
          );
        } else {
          subjectObj.revisionTokens = tokenizeTemplate(
            revDesc.value,
            'subject.revision_template',
            declaredNames,
            false,
            errors,
            secrets,
          );
        }
      }
      subject = subjectObj;
    }
  }

  // Options
  const normalizedOptions = [];
  let optionsPresent = false;
  let optionsValid = true;
  let optionsStructuralError = false;
  const optionsDesc = readOwnData(rawInput, 'options');
  if (!optionsDesc.present || optionsDesc.value === undefined) {
    if (kindForValidation !== 'approval') {
      errors.push(
        issue(
          'options',
          'INVALID_OPTION',
          `options are required when kind is ${kindForValidation}`,
          'Provide static options as a JSON array.',
        ),
      );
      optionsValid = false;
    }
  } else {
    optionsPresent = true;
    const rawOptions = optionsDesc.value;
    const minOptions = kindForValidation === 'approval' ? 2 : 1;
    const maxOptions = kindForValidation === 'approval' ? 4 : 10;
    if (!Array.isArray(rawOptions)) {
      errors.push(
        issue('options', 'INVALID_OPTION', 'must be an array of static options', 'Provide static options as a JSON array.'),
      );
      optionsValid = false;
      optionsStructuralError = true;
    } else if (rawOptions.length < minOptions || rawOptions.length > maxOptions) {
      errors.push(
        issue(
          'options',
          'INVALID_OPTION',
          `must contain between ${minOptions} and ${maxOptions} options for kind ${kindForValidation}`,
          'Provide the required number of static options.',
        ),
      );
      optionsValid = false;
      optionsStructuralError = true;
    } else if (!isDenseArray(rawOptions)) {
      errors.push(
        issue('options', 'INVALID_OPTION', 'must be a dense array', 'Remove empty array slots.'),
      );
      optionsValid = false;
      optionsStructuralError = true;
    } else {
      for (let index = 0; index < rawOptions.length; index += 1) {
        const rawOption = rawOptions[index];
        const path = `options[${index}]`;
        if (!isPlainObject(rawOption)) {
          errors.push(issue(path, 'INVALID_OPTION', 'must be a plain static option object', 'Provide a JSON object.'));
          optionsStructuralError = true;
          continue;
        }
        let itemBad = false;
        for (const key of Object.keys(rawOption)) {
          if (OPTION_FORBIDDEN_KEYS.has(key) || !OPTION_ALLOWED_KEYS.includes(key)) {
            errors.push(
              issue(
                path,
                'INVALID_OPTION',
                'contains an unsupported option key',
                'Use only static option keys: id, label, style, description, button_label, recommended.',
              ),
            );
            itemBad = true;
          }
        }
        const sanitized = {};
        for (const key of OPTION_ALLOWED_KEYS) {
          const desc = readOwnData(rawOption, key);
          if (!desc.present || desc.value === undefined) continue;
          if (typeof desc.value === 'string') {
            if (containsPlaceholder(desc.value)) {
              errors.push(
                issue(
                  `${path}.${key}`,
                  'PLACEHOLDER_NOT_ALLOWED',
                  'must not contain template placeholders',
                  'Option labels and fields are static; placeholders are not allowed.',
                ),
              );
              errors.push(
                issue(
                  path,
                  'INVALID_OPTION',
                  'contains a placeholder in a static option',
                  'Use static option strings without placeholders.',
                ),
              );
              itemBad = true;
              continue;
            }
            sanitized[key] = sanitizeTemplateText(desc.value, secrets);
          } else {
            sanitized[key] = desc.value;
          }
        }
        if (itemBad) optionsStructuralError = true;
        normalizedOptions.push(sanitized);
      }
    }
  }

  if (optionsValid && optionsPresent && !optionsStructuralError) {
    const probe = {
      request_id: 'req_external_probe',
      source_bot: 'external-probe',
      kind: kindForValidation,
      title: 'probe',
      summary: 'probe',
      allow_input: false,
      options: normalizedOptions.map((option) => ({ ...option })),
    };
    const probeResult = validateDecisionRequest(probe);
    if (!probeResult.ok) {
      for (const entry of probeResult.errors) {
        const diag = sanitizeProtocolDiagnostic(entry);
        const field = diag.field === '$' ? 'options' : diag.field;
        errors.push(issue(field, 'INVALID_OPTION', diag.why, protocolHint('options')));
      }
      optionsValid = false;
    }
  }

  // Blocks
  const normalizedBlocks = [];
  const blocksDesc = readOwnData(rawInput, 'blocks');
  if (!blocksDesc.present || blocksDesc.value === undefined) {
    errors.push(
      issue('blocks', 'MISSING_FIELD', 'is required', 'Provide 1-32 content block definitions.'),
    );
  } else if (!Array.isArray(blocksDesc.value)) {
    errors.push(
      issue('blocks', 'INVALID_TYPE', 'must be an array of block definitions', 'Provide a JSON array of blocks.'),
    );
  } else if (blocksDesc.value.length < 1 || blocksDesc.value.length > MAX_EXTERNAL_BLOCKS) {
    errors.push(
      issue(
        'blocks',
        'INVALID_LENGTH',
        `must contain between 1 and ${MAX_EXTERNAL_BLOCKS} blocks`,
        `Provide between 1 and ${MAX_EXTERNAL_BLOCKS} block definitions.`,
      ),
    );
  } else if (!isDenseArray(blocksDesc.value)) {
    errors.push(issue('blocks', 'INVALID_TYPE', 'must be a dense array of block definitions', 'Remove empty array slots.'));
  } else {
    for (let index = 0; index < blocksDesc.value.length; index += 1) {
      const rawBlock = blocksDesc.value[index];
      const path = `blocks[${index}]`;
      if (!isPlainObject(rawBlock)) {
        errors.push(issue(path, 'INVALID_TYPE', 'must be a plain block definition object', 'Provide a JSON object.'));
        continue;
      }
      const typeDesc = readOwnData(rawBlock, 'type');
      if (!typeDesc.present || typeDesc.value === undefined) {
        errors.push(issue(`${path}.type`, 'MISSING_FIELD', 'is required', `Use a block type: ${BLOCK_TYPES.join(', ')}.`));
        continue;
      }
      if (typeof typeDesc.value !== 'string') {
        errors.push(issue(`${path}.type`, 'INVALID_TYPE', 'must be a string', 'Use a supported block type.'));
        continue;
      }
      if (containsPlaceholder(typeDesc.value)) {
        errors.push(
          issue(
            `${path}.type`,
            'PLACEHOLDER_NOT_ALLOWED',
            'must not contain template placeholders',
            'Block types are static values.',
          ),
        );
        continue;
      }
      const blockType = typeDesc.value;
      if (FORBIDDEN_BLOCK_TYPES.includes(blockType)) {
        errors.push(
          issue(
            `${path}.type`,
            'FORBIDDEN_BLOCK_TYPE',
            'is not allowed in external template blocks',
            'The actions block is generated internally by the compiler.',
          ),
        );
        continue;
      }
      if (!BLOCK_TYPES.includes(blockType)) {
        errors.push(
          issue(
            `${path}.type`,
            'UNKNOWN_BLOCK_TYPE',
            'is not a supported external block type',
            `Use one of: ${BLOCK_TYPES.join(', ')}.`,
          ),
        );
        continue;
      }
      const allowedKeys = BLOCK_ALLOWED_KEYS[blockType];
      if (Object.keys(rawBlock).some((key) => !allowedKeys.includes(key))) {
        errors.push(
          issue(path, 'UNKNOWN_FIELD', 'contains an unknown field for this block type', `Allowed keys: ${allowedKeys.join(', ')}.`),
        );
      }

      const block = { type: blockType };
      let blockHasError = false;

      const whenDesc = readOwnData(rawBlock, 'when_field');
      if (whenDesc.present && whenDesc.value !== undefined) {
        if (typeof whenDesc.value !== 'string') {
          errors.push(
            issue(`${path}.when_field`, 'INVALID_WHEN_FIELD', 'must be a declared field name', 'Reference a declared field name.'),
          );
          blockHasError = true;
        } else if (containsPlaceholder(whenDesc.value)) {
          errors.push(
            issue(
              `${path}.when_field`,
              'PLACEHOLDER_NOT_ALLOWED',
              'must not contain template placeholders',
              'when_field must name a declared field directly, not via a placeholder.',
            ),
          );
          errors.push(
            issue(`${path}.when_field`, 'INVALID_WHEN_FIELD', 'must be a declared field name', 'Reference a declared field name.'),
          );
          blockHasError = true;
        } else if (!declaredNames.has(whenDesc.value)) {
          errors.push(
            issue(`${path}.when_field`, 'INVALID_WHEN_FIELD', 'must name a declared field', 'Reference a declared field name.'),
          );
          blockHasError = true;
        } else {
          block.whenField = whenDesc.value;
        }
      }

      const readBlockTemplate = (key, multiline, required) => {
        const desc = readOwnData(rawBlock, key);
        if (!desc.present || desc.value === undefined) {
          if (required) {
            errors.push(issue(`${path}.${key}`, 'MISSING_FIELD', 'is required', `Provide a ${key} template string.`));
            blockHasError = true;
          }
          return null;
        }
        if (typeof desc.value !== 'string') {
          errors.push(issue(`${path}.${key}`, 'INVALID_TYPE', 'must be a string', `Provide a ${key} template string.`));
          blockHasError = true;
          return null;
        }
        const tokens = tokenizeTemplate(desc.value, `${path}.${key}`, declaredNames, multiline, errors, secrets);
        if (tokens === null) blockHasError = true;
        return tokens;
      };

      if (blockType === 'summary') {
        block.markdownTokens = readBlockTemplate('markdown', true, true);
      } else if (blockType === 'callout') {
        let tone = 'info';
        const toneDesc = readOwnData(rawBlock, 'tone');
        if (toneDesc.present && toneDesc.value !== undefined) {
          if (typeof toneDesc.value !== 'string') {
            errors.push(issue(`${path}.tone`, 'INVALID_TYPE', 'must be a string', `Use one of: ${CALLOUT_TONES.join(', ')}.`));
            blockHasError = true;
          } else if (containsPlaceholder(toneDesc.value)) {
            errors.push(
              issue(
                `${path}.tone`,
                'PLACEHOLDER_NOT_ALLOWED',
                'must not contain template placeholders',
                'Callout tones are static values.',
              ),
            );
            blockHasError = true;
          } else {
            const scrubbed = sanitizeTemplateText(toneDesc.value, secrets);
            if (!CALLOUT_TONES.includes(scrubbed)) {
              errors.push(
                issue(`${path}.tone`, 'INVALID_CONTENT', `must be one of: ${CALLOUT_TONES.join(', ')}`, 'Use a supported callout tone.'),
              );
              blockHasError = true;
            } else {
              tone = scrubbed;
            }
          }
        }
        block.tone = tone;
        block.titleTokens = readBlockTemplate('title', false, false);
        block.markdownTokens = readBlockTemplate('markdown', true, true);
      } else if (blockType === 'collapsible') {
        block.titleTokens = readBlockTemplate('title', false, true);
        let expanded = false;
        const expandedDesc = readOwnData(rawBlock, 'expanded');
        if (expandedDesc.present && expandedDesc.value !== undefined) {
          if (typeof expandedDesc.value === 'string' && containsPlaceholder(expandedDesc.value)) {
            errors.push(
              issue(
                `${path}.expanded`,
                'PLACEHOLDER_NOT_ALLOWED',
                'must not contain template placeholders',
                'The expanded flag is a static boolean.',
              ),
            );
            blockHasError = true;
          } else if (typeof expandedDesc.value !== 'boolean') {
            errors.push(issue(`${path}.expanded`, 'INVALID_TYPE', 'must be a boolean', 'Use true or false.'));
            blockHasError = true;
          } else {
            expanded = expandedDesc.value;
          }
        }
        block.expanded = expanded;
        block.markdownTokens = readBlockTemplate('markdown', true, true);
      } else if (blockType === 'image') {
        const imgDesc = readOwnData(rawBlock, 'img_key');
        if (!imgDesc.present || imgDesc.value === undefined) {
          errors.push(
            issue(`${path}.img_key`, 'MISSING_FIELD', 'is required', 'Provide an img_key such as "img_release_summary".'),
          );
          blockHasError = true;
        } else if (typeof imgDesc.value !== 'string') {
          errors.push(issue(`${path}.img_key`, 'INVALID_TYPE', 'must be a string', 'Provide an img_key string.'));
          blockHasError = true;
        } else if (containsPlaceholder(imgDesc.value)) {
          errors.push(
            issue(
              `${path}.img_key`,
              'PLACEHOLDER_NOT_ALLOWED',
              'must not contain template placeholders',
              'Image keys are static values.',
            ),
          );
          blockHasError = true;
        } else {
          const scrubbed = sanitizeTemplateText(imgDesc.value, secrets);
          if (!IMG_KEY_RE.test(scrubbed) || scrubbed.includes('..')) {
            errors.push(
              issue(
                `${path}.img_key`,
                'INVALID_CONTENT',
                'must start with "img_" and contain only [A-Za-z0-9._-] without ".."',
                'Use a static image key such as "img_release_summary".',
              ),
            );
            blockHasError = true;
          } else {
            block.imgKey = scrubbed;
          }
        }
        block.altTokens = readBlockTemplate('alt', false, false);
      } else if (
        blockType === 'metric_row' ||
        blockType === 'checklist' ||
        blockType === 'diff_summary' ||
        blockType === 'review_bug_matrix'
      ) {
        // Structured blocks pass their raw JSON through; per-type validation is
        // delegated to the built-in IR validators (one implementation, two entry
        // points) at compile time so an external template cannot smuggle a
        // looser bound past the IR.
        block.raw = rawBlock;
      }

      if (!blockHasError) normalizedBlocks.push(block);
    }
  }

  // Minimal example
  let minimalExample = null;
  const exampleDesc = readOwnData(rawInput, 'minimal_example');
  if (!exampleDesc.present || exampleDesc.value === undefined) {
    errors.push(
      issue(
        'minimal_example',
        'MISSING_FIELD',
        'is required',
        'Provide a minimal_example object that compiles against this template.',
      ),
    );
  } else if (!isPlainObject(exampleDesc.value)) {
    errors.push(
      issue(
        'minimal_example',
        'INVALID_EXAMPLE',
        'minimal_example must be a JSON object',
        'Provide a minimal_example object that compiles against this template.',
      ),
    );
  } else {
    try {
      minimalExample = sanitizeTemplatePayload(exampleDesc.value, secrets);
    } catch {
      errors.push(
        issue(
          'minimal_example',
          'INVALID_EXAMPLE',
          'minimal_example must be a valid JSON-like payload',
          'Provide a minimal_example object that compiles against this template.',
        ),
      );
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors: finalizeErrors(errors, secrets) };
  }

  const frozenTokens = (tokens) => Object.freeze((tokens ?? []).map((token) => Object.freeze({ ...token })));
  const frozenFields = Object.freeze(normalizedFields.map((field) => deepFreeze({ ...field })));
  const frozenOptions = optionsPresent ? Object.freeze(normalizedOptions.map((option) => deepFreeze({ ...option }))) : null;
  const frozenBlocks = Object.freeze(
    normalizedBlocks.map((block) => {
      const entry = { type: block.type };
      if (block.whenField !== undefined) entry.when_field = block.whenField;
      if (block.type === 'summary') {
        entry.markdown = frozenTokens(block.markdownTokens);
      } else if (block.type === 'callout') {
        entry.tone = block.tone;
        if (block.titleTokens !== null) entry.title = frozenTokens(block.titleTokens);
        entry.markdown = frozenTokens(block.markdownTokens);
      } else if (block.type === 'collapsible') {
        entry.title = frozenTokens(block.titleTokens);
        entry.expanded = block.expanded;
        entry.markdown = frozenTokens(block.markdownTokens);
      } else if (block.type === 'image') {
        entry.img_key = block.imgKey;
        if (block.altTokens !== null) entry.alt = frozenTokens(block.altTokens);
      }
      return deepFreeze(entry);
    }),
  );
  const subjectView =
    subject === null
      ? null
      : deepFreeze({
          ...(subject.idTokens !== null ? { id_template: frozenTokens(subject.idTokens) } : {}),
          ...(subject.revisionTokens !== null ? { revision_template: frozenTokens(subject.revisionTokens) } : {}),
        });
  const frozenExample = deepFreeze(deepClone(minimalExample));

  const definition = deepFreeze({
    template_schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
    template: templateName,
    version,
    description,
    kind: kindForValidation,
    title_template: frozenTokens(titleTokens),
    summary_template: frozenTokens(summaryTokens),
    fields: frozenFields,
    options: frozenOptions,
    subject: subjectView,
    blocks: frozenBlocks,
    minimal_example: frozenExample,
  });

  const fieldMap = Object.create(null);
  for (const field of frozenFields) fieldMap[field.name] = field;
  const prepared = Object.freeze({
    name: templateName,
    version,
    description,
    kind: kindForValidation,
    titleTokens: titleTokens === null ? null : frozenTokens(titleTokens),
    summaryTokens: summaryTokens === null ? null : frozenTokens(summaryTokens),
    fields: frozenFields,
    fieldMap,
    fieldNames: new Set(declaredNames),
    options: frozenOptions,
    subjectIdTokens: subject && subject.idTokens !== null ? frozenTokens(subject.idTokens) : null,
    subjectRevisionTokens: subject && subject.revisionTokens !== null ? frozenTokens(subject.revisionTokens) : null,
    blocks: Object.freeze(
      normalizedBlocks.map((block) => {
        const entry = { ...block };
        if (entry.markdownTokens) entry.markdownTokens = frozenTokens(entry.markdownTokens);
        if (entry.titleTokens) entry.titleTokens = frozenTokens(entry.titleTokens);
        if (entry.altTokens) entry.altTokens = frozenTokens(entry.altTokens);
        if (entry.raw) entry.raw = deepClone(entry.raw);
        return Object.freeze(entry);
      }),
    ),
    minimalExample: frozenExample,
  });

  VALIDATED_DEFINITIONS.add(definition);
  PREPARED_BY_DEFINITION.set(definition, prepared);
  return { ok: true, definition };
}

export function validateExternalTemplateDefinition(rawInput, options = {}) {
  const secrets = normalizeTemplateSecrets(options?.secrets);
  const checked = validateExternalDeclaration(rawInput, secrets);
  if (!checked.ok) {
    return {
      ok: false,
      code: 'INVALID_EXTERNAL_TEMPLATE',
      template: safeRawTemplateName(rawInput),
      errors: checked.errors,
    };
  }
  return { ok: true, definition: checked.definition };
}

function hasValue(value) {
  return value !== undefined && value !== null;
}

function fieldHint(field) {
  if (typeof field.hint === 'string' && field.hint.length > 0) return field.hint;
  return `Provide a valid value for "${field.name}".`;
}

function missingEntry(field, why, hint) {
  return { field, code: 'MISSING_FIELD', why, hint };
}

function errorEntry(field, code, why, hint) {
  return { field, code, why, hint };
}

function scanInputForbidden(value, path, depth, seen, state) {
  if (value === null || typeof value !== 'object') return;
  if (depth > MAX_EXTERNAL_INPUT_DEPTH) {
    state.tooDeep = true;
    return;
  }
  if (state.found || state.tooDeep) return;
  if (seen.has(value)) return;
  seen.add(value);
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    seen.delete(value);
    throw ACCESSOR_SENTINEL;
  }
  for (const name of names) {
    if (Array.isArray(value) && name === 'length') continue;
    if (FORBIDDEN_KEY_SET.has(name)) {
      state.found = true;
      state.path = path;
      seen.delete(value);
      return;
    }
    const desc = Object.getOwnPropertyDescriptor(value, name);
    if (!desc) continue;
    if (!Object.prototype.hasOwnProperty.call(desc, 'value')) continue;
    const nextPath = Array.isArray(value) ? `${path}[${name}]` : childPathSafe(path, name);
    scanInputForbidden(desc.value, nextPath, depth + 1, seen, state);
    if (state.found || state.tooDeep) break;
  }
  seen.delete(value);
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

function addSaturated(current, amount, cap) {
  if (amount >= cap || current > cap - amount) return cap;
  return current + amount;
}

function predictTokensLength(tokens, values, leafMax) {
  const limit = leafMax + 1;
  let total = 0;
  for (const token of tokens) {
    let tokenLength = 0;
    if (token.kind === 'literal') {
      tokenLength = token.text.length;
    } else {
      const value = values[token.name];
      if (typeof value === 'string') {
        tokenLength = value.length;
      } else if (Array.isArray(value)) {
        if (value.length > 0) {
          let listLength = 0;
          for (const item of value) {
            listLength = addSaturated(listLength, item.length + 2, limit);
            if (listLength >= limit) break;
          }
          if (listLength < limit) {
            listLength = addSaturated(listLength, value.length - 1, limit);
          }
          tokenLength = listLength;
        }
      }
    }
    total = addSaturated(total, tokenLength, limit);
    if (total > leafMax) return limit;
  }
  return total;
}

function renderTokens(tokens, values, leafMax, path, state, secrets, mode) {
  return renderTokensRaw(tokens, values, leafMax, path, state, secrets, mode);
}

/**
 * UX-005 block-markdown render (REQ-CU-015): the rendered leaf is
 * normalized BEFORE the MAX_BLOCK_MARKDOWN bound is enforced so an
 * oversized rendered block folds (placeholder + folded[] content) instead
 * of failing the template. Callers wire folded[] into collapsible_panel
 * elements downstream.
 */
function renderBlockMarkdown(tokens, values, leafMax, path, state, secrets, folded, profile = FEISHU_CARD_V2_PROFILE) {
  // R2 P1-2: each block normalizes ONCE per block. A shared sink passed to
  // both this function and canFoldRendered (which normalizes again for the
  // probe) would receive duplicate entries; instead this function owns the
  // single normalization and the probe never writes into the sink.
  const predicted = predictTokensLength(tokens, values, leafMax);
  const remaining = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (predicted > remaining) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }
  const rawValue = joinTokens(tokens, values);
  // UX-005 (REQ-CU-015): the rendered leaf is normalized BEFORE the
  // MAX_BLOCK_MARKDOWN bound is enforced so an oversized rendered block
  // folds (placeholder + folded[] content) instead of failing the
  // template; validateBlocks then sees a short, folded markdown leaf.
  // The caller's `folded` sink collects the fold entries so downstream
  // guarded rendering substitutes real collapsible_panel elements (P1-5).
  const normalized = normalizeMarkdownForCard(rawValue, {
    profile,
    folded,
  });
  if (predicted > leafMax && !canFoldRendered(tokens, values, leafMax, folded, profile)) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  // Match renderTokensRaw's multiline contract: the leaf is trimmed.
  const value = normalized.text.trim();
  state.renderedTotal += value.length;
  return { ok: true, value };
}

/**
 * True when the rendered leaf is a single oversized block that the UX-005
 * normalizer folds whole (one block over the budget folds into a
 * placeholder, short enough to pass the bound). Only a leaf dominated by
 * ONE string field value qualifies — list amplification and repeated
 * placeholders still fail closed (pre-existing budget behavior preserved).
 */
function canFoldRendered(tokens, values, leafMax, folded = [], profile = FEISHU_CARD_V2_PROFILE) {
  const fieldTokens = tokens.filter((token) => token.kind === 'field');
  if (fieldTokens.length !== 1) return false;
  const value = values[fieldTokens[0].name];
  if (typeof value !== 'string') return false;
  const rawValue = joinTokens(tokens, values);
  if (rawValue.length <= leafMax) return false;
  // The normalizer emits warnings[] and folded[] as two separate arrays.
  // R2 P1-2: probe foldability with a LOCAL array — never write into the
  // caller's shared sink (renderBlockMarkdown already collected the real
  // fold entry there; a second normalize pass would push a duplicate entry
  // and lose the other block's content).
  const localFolded = [];
  const normalized = normalizeMarkdownForCard(rawValue, {
    profile,
    warnings: [],
    folded: localFolded,
  });
  return (
    localFolded.length === 1 &&
    normalized.text.length <= leafMax &&
    localFolded[0].content.length > leafMax
  );
}

function joinTokens(tokens, values) {
  const pieces = [];
  for (const token of tokens) {
    if (token.kind === 'literal') {
      pieces.push(token.text);
    } else {
      const value = values[token.name];
      if (typeof value === 'string') {
        pieces.push(value);
      } else if (Array.isArray(value)) {
        if (value.length === 0) pieces.push('');
        else pieces.push(value.map((item) => `- ${item}`).join('\n'));
      } else {
        pieces.push('');
      }
    }
  }
  // No scrubbing here: renderTokensRaw applies sanitizeTemplateText with the
  // real secrets AFTER the length prediction; scrubbing twice would double
  // count and could grow the value past the bound.
  return pieces.join('');
}

function renderTokensRaw(tokens, values, leafMax, path, state, secrets, mode) {
  const predicted = predictTokensLength(tokens, values, leafMax);
  const remaining = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (predicted > leafMax && !canFoldRendered(tokens, values, leafMax)) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  if (predicted > remaining) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }

  const pieces = [];
  for (const token of tokens) {
    if (token.kind === 'literal') {
      pieces.push(token.text);
    } else {
      const value = values[token.name];
      if (typeof value === 'string') {
        pieces.push(value);
      } else if (Array.isArray(value)) {
        if (value.length === 0) pieces.push('');
        else pieces.push(value.map((item) => `- ${item}`).join('\n'));
      } else {
        pieces.push('');
      }
    }
  }
  let output = sanitizeTemplateText(pieces.join(''), secrets);

  let finalValue;
  if (mode === 'multiline') {
    output = normalizeNewlines(output);
    if (MULTILINE_DISALLOWED_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain disallowed control characters',
          `Remove control characters from fields used in ${path}.`,
        ),
      };
    }
    output = output.trim();
    if (output.length === 0) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not be blank',
          `Provide content for fields used in ${path}.`,
        ),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  } else if (mode === 'subject') {
    output = output.trim();
    if (output.length === 0) {
      return { ok: true, value: '' };
    }
    if (SINGLE_LINE_CONTROL_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain control characters',
          `Remove control characters from fields used in ${path}.`,
        ),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  } else {
    if (SINGLE_LINE_CONTROL_RE.test(output)) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not contain control characters',
          `Remove control characters or line breaks from fields used in ${path}.`,
        ),
      };
    }
    output = output.trim();
    if (output.length === 0) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_CONTENT',
          'must not be blank',
          `Provide content for fields used in ${path}.`,
        ),
      };
    }
    if (output.length > leafMax) {
      return {
        ok: false,
        error: errorEntry(
          path,
          'INVALID_LENGTH',
          `rendered value must be at most ${leafMax} characters`,
          `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
        ),
      };
    }
    finalValue = output;
  }

  const remainingAfter = MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal;
  if (finalValue.length > leafMax) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        `rendered value must be at most ${leafMax} characters`,
        `Shorten the input fields used in ${path} to stay within ${leafMax} characters.`,
      ),
    };
  }
  if (finalValue.length > remainingAfter) {
    return {
      ok: false,
      error: errorEntry(
        path,
        'INVALID_LENGTH',
        'rendered output exceeds the maximum total rendered length',
        'Reduce template input text and list items so total rendered output stays within 262144 characters.',
      ),
    };
  }
  state.renderedTotal += finalValue.length;
  return { ok: true, value: finalValue };
}

// UX-005 wrapper kept separate so callers that pre-date the normalizer keep
// the raw render; the guarded path above normalizes first.
void renderTokensRaw;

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
      missingEntry('request_id', 'template input must be a plain object', HINT_REQUEST_ID_MISSING),
      missingEntry('source_bot', 'template input must be a plain object', HINT_SOURCE_MISSING),
      ...prepared.fields
        .filter((field) => field.required)
        .map((field) => missingEntry(field.name, 'template input must be a plain object', fieldHint(field))),
    ];
    return sanitizeEnvelope(
      { ok: false, code: 'MISSING_REQUIRED_EVIDENCE', template: prepared.name, missing },
      secrets,
    );
  }

  const forbiddenState = { found: false, tooDeep: false, path: '$' };
  scanInputForbidden(input, '$', 0, new WeakSet(), forbiddenState);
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
    missing.push(missingEntry('request_id', 'is required', HINT_REQUEST_ID_MISSING));
  } else if (typeof requestIdDesc.value !== 'string') {
    missing.push(
      missingEntry(
        'request_id',
        'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
        HINT_REQUEST_ID_INVALID,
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
        ),
      );
    } else {
      requestId = scrubbed;
    }
  }

  // source_bot / source_agent
  const hasSourceBotOwn = hasOwn(input, 'source_bot');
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
    missing.push(missingEntry(sourceField, 'is required', HINT_SOURCE_MISSING));
  } else if (chosenSourceScrubbed.trim().length === 0) {
    missing.push(missingEntry(sourceField, 'must not be blank', HINT_SOURCE_INVALID));
  } else if (chosenSourceScrubbed.length > 64) {
    missing.push(missingEntry(sourceField, 'must be at most 64 characters', HINT_SOURCE_SHORT));
  } else if (SINGLE_LINE_CONTROL_RE.test(chosenSourceScrubbed)) {
    missing.push(missingEntry(sourceField, 'must not contain control characters', HINT_SOURCE_CONTROL));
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
        if (field.required) missing.push(missingEntry(field.name, 'is required', hint));
        continue;
      }
      if (typeof desc.value !== 'string') {
        if (field.required) missing.push(missingEntry(field.name, 'must be a string', hint));
        else errors.push(errorEntry(field.name, 'INVALID_TYPE', 'must be a string', hint));
        continue;
      }
      let scrubbed = sanitizeTemplateText(desc.value, secrets);
      countScrubbed(scrubbed.length);
      if (!field.single_line) scrubbed = normalizeNewlines(scrubbed);
      const badControl = field.single_line
        ? SINGLE_LINE_CONTROL_RE.test(scrubbed)
        : MULTILINE_DISALLOWED_RE.test(scrubbed);
      if (badControl) {
        if (field.required) {
          missing.push(missingEntry(field.name, 'must not contain control characters', hint));
        } else {
          errors.push(errorEntry(field.name, 'INVALID_CONTENT', 'must not contain control characters', hint));
        }
        continue;
      }
      const trimmed = scrubbed.trim();
      if (trimmed.length === 0) {
        if (field.required) missing.push(missingEntry(field.name, 'must not be blank', hint));
        continue;
      }
      if (trimmed.length > field.max_length) {
        const why = `must be at most ${field.max_length} characters`;
        if (field.required) missing.push(missingEntry(field.name, why, hint));
        else errors.push(errorEntry(field.name, 'INVALID_LENGTH', why, hint));
        continue;
      }
      values[field.name] = trimmed;
      continue;
    }

    // string_list
    if (!present) {
      if (field.required) missing.push(missingEntry(field.name, 'is required', hint));
      continue;
    }
    if (!Array.isArray(desc.value)) {
      if (field.required) missing.push(missingEntry(field.name, 'must be an array of strings', hint));
      else errors.push(errorEntry(field.name, 'INVALID_TYPE', 'must be an array of strings', hint));
      continue;
    }
    const list = desc.value;
    if (list.length === 0) {
      if (field.required) missing.push(missingEntry(field.name, 'must contain at least one item', hint));
      continue;
    }
    if (list.length > MAX_EXTERNAL_LIST_ITEMS) {
      const why = `must contain at most ${MAX_EXTERNAL_LIST_ITEMS} items`;
      if (field.required) missing.push(missingEntry(field.name, why, hint));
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
        errors.push(
          errorEntry(itemPath, 'INVALID_LENGTH', `must be at most ${field.max_length} characters`, hint),
        );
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
      const hint = protocolHint(top);
      if (top === 'options' || (diag.code !== 'MISSING_FIELD' && diag.code !== 'MISSING_OPTIONS')) {
        errors.push(errorEntry(diag.field, diag.code, diag.why, hint));
      } else if (top !== 'options') {
        missing.push(missingEntry(diag.field, diag.why, hint));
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
      { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [summaryResult.error] },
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
        secrets,
        externalFolded,
        profile,
      );
      if (!normalized.ok) {
        return sanitizeEnvelope(
          { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [normalized.error] },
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
            { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [rendered.error] },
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
        secrets,
        externalFolded,
        profile,
      );
      if (!normalized.ok) {
        return sanitizeEnvelope(
          { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [normalized.error] },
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
          { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [titleRendered.error] },
          secrets,
        );
      }
      const normalized = renderBlockMarkdown(
        block.markdownTokens,
        values,
        MAX_BLOCK_MARKDOWN,
        `${path}.markdown`,
        renderState,
        secrets,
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
            { ok: false, code: 'INVALID_TEMPLATE_INPUT', template: prepared.name, missing: [], errors: [rendered.error] },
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
      renderedBlocks.push(
        interpolateRawBlock(block.raw, values, prepared.fieldNames),
      );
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
      const hint = protocolHint(top);
      if (diag.code === 'MISSING_FIELD' && top !== 'options') {
        protocolMissing.push(missingEntry(diag.field, diag.why, hint));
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
        errors: protocolErrors.length > 0 ? protocolErrors : [errorEntry('$', 'INVALID_CONTENT', 'request failed protocol validation', 'Provide valid input matching this template.')],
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
      const allowedCodes = new Set(['INVALID_CONTENT', 'INVALID_LENGTH', 'INVALID_TYPE', 'UNKNOWN_FIELD', 'MISSING_FIELD']);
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
        typeof w.message === 'string'
          ? w.message
          : `template warning ${w.code}`,
        typeof w.suggestion === 'string'
          ? w.suggestion
          : 'Review the compiled template content.',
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
  const headerContent = safeResult.card && safeResult.card.header && safeResult.card.header.title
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

function compileErrorEnvelope(preparedName, secrets) {
  return sanitizeEnvelope(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: preparedName,
      missing: [],
      errors: [
        errorEntry(
          '$',
          'TEMPLATE_COMPILE_ERROR',
          'template compilation failed unexpectedly',
          'Check the template definitions and input shape, then try again.',
        ),
      ],
    },
    secrets,
  );
}

function activeCompileProfile(context) {
  if (context && typeof context === 'object') {
    if (context.capabilityProfile !== undefined) return context.capabilityProfile;
    if (context.profile !== undefined) return context.profile;
  }
  return FEISHU_CARD_V2_PROFILE;
}

function runCompile(prepared, input, context) {
  const secrets = contextSecrets(context);
  try {
    return compileWithPrepared(prepared, input, secrets, activeCompileProfile(context));
  } catch {
    return compileErrorEnvelope(prepared.name, secrets);
  }
}

function runValidate(prepared, input, context) {
  const secrets = contextSecrets(context);
  try {
    const compiled = compileWithPrepared(prepared, input, secrets, activeCompileProfile(context));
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
    return compileErrorEnvelope(prepared.name, secrets);
  }
}

function baseJsonSchema(prepared) {
  const properties = {
    request_id: {
      type: 'string',
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
      description: 'Unique request identifier (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric).',
    },
    source_bot: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: 'Producing bot/agent identifier.',
    },
    source_agent: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      description: 'Alias for source_bot.',
    },
    goal_id: {
      type: ['string', 'null'],
      description: 'Optional non-empty goal identifier.',
    },
    item_id: {
      type: ['string', 'number', 'null'],
      description: 'Optional non-empty string or finite number item identifier.',
    },
    urgency: {
      type: 'string',
      enum: ['normal', 'warning', 'critical'],
      default: 'normal',
      description: 'Optional urgency level.',
    },
    expires_at: {
      type: 'string',
      format: 'date-time',
      description: 'Optional ISO-8601 UTC timestamp after which the decision expires.',
    },
    allow_input: {
      type: 'boolean',
      default: false,
      description: 'Optional approval input toggle; defaults to false.',
    },
  };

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

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: `agent-lark-ui ${prepared.name} external template input`,
    description: prepared.description,
    type: 'object',
    additionalProperties: false,
    required,
    anyOf: [
      { required: ['source_bot'] },
      { required: ['source_agent'] },
    ],
    properties,
  };
}

export function buildExternalTemplate(input, options = {}) {
  const secrets = normalizeTemplateSecrets(options?.secrets);
  let prepared;
  if (input !== null && typeof input === 'object' && VALIDATED_DEFINITIONS.has(input)) {
    prepared = PREPARED_BY_DEFINITION.get(input);
  } else {
    const validated = validateExternalTemplateDefinition(input, { secrets });
    if (!validated.ok) {
      throw new TemplateValidationError(validated);
    }
    prepared = PREPARED_BY_DEFINITION.get(validated.definition);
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
      errors: finalizeErrors([issue('minimal_example', 'INVALID_EXAMPLE', why, hint)], secrets),
    };
    throw new TemplateValidationError(result);
  }

  const baseSchema = deepFreeze(deepClone({
    template: prepared.name,
    schema_version: EXTERNAL_TEMPLATE_SCHEMA_VERSION,
    json_schema: baseJsonSchema(prepared),
    minimal_example: prepared.minimalExample,
  }));

  const getSchema = (context = {}) => {
    const runtimeSecrets = contextSecrets(context);
    const clone = deepClone(baseSchema);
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
