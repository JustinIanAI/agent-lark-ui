/**
 * External declarative JSON template schema validator.
 *
 * Validates raw external template declarations fail-closed, tokenizes allowed
 * template strings via `external-interpolation.mjs`, and caches frozen
 * prepared descriptors keyed by validated definition object identity.
 */

import { CALLOUT_TONES } from '../blocks.mjs';
import { DECISION_KINDS, validateDecisionRequest } from '../hitl-protocol.mjs';
import { SINGLE_LINE_CONTROL_RE, containsPlaceholder, tokenizeTemplate } from './external-interpolation.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';
import { deepFreeze, errorEntry, isDenseArray, isPlainObject, protocolHint, scanForbiddenKeys } from './shared.mjs';

export const EXTERNAL_TEMPLATE_SCHEMA_VERSION = '1.0';
export const MAX_EXTERNAL_FIELDS = 32;
export const MAX_EXTERNAL_BLOCKS = 32;
export const MAX_EXTERNAL_LIST_ITEMS = 20;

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

export const EXTERNAL_PROTOCOL_HINT_OPTS = Object.freeze({
  allowInputHint: 'Use a boolean allow_input value.',
  optionsHint: 'Provide static options with unique ids and valid styles for this template kind.',
});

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
const FIELD_DEF_KEYS = Object.freeze(['name', 'type', 'required', 'single_line', 'max_length', 'description', 'hint']);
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
const IMG_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;

const VALIDATED_DEFINITIONS = new WeakSet();
const PREPARED_BY_DEFINITION = new WeakMap();

const issue = errorEntry;

function readOwnData(object, key) {
  const desc = Object.getOwnPropertyDescriptor(object, key);
  if (!desc) return { present: false, value: undefined };
  if (!Object.hasOwn(desc, 'value')) {
    return { present: true, accessor: true, value: undefined };
  }
  return { present: true, value: desc.value };
}

function compareStrings(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function finalizeErrors(errors, secrets) {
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

export function sanitizeEnvelope(envelope, secrets) {
  if (envelope.missing) envelope.missing = finalizeErrors(envelope.missing, secrets);
  if (envelope.errors) envelope.errors = finalizeErrors(envelope.errors, secrets);
  return envelope;
}

export function sanitizeOptionsClone(options, secrets) {
  if (options === null) return undefined;
  return options.map((option) => {
    const cloned = {};
    for (const key of OPTION_ALLOWED_KEYS) {
      if (!Object.hasOwn(option, key)) continue;
      const value = option[key];
      cloned[key] = typeof value === 'string' ? sanitizeTemplateText(value, secrets) : value;
    }
    return cloned;
  });
}

export function getPreparedByDefinition(input) {
  if (input !== null && typeof input === 'object' && VALIDATED_DEFINITIONS.has(input)) {
    return PREPARED_BY_DEFINITION.get(input) ?? null;
  }
  return null;
}

function safeRawTemplateName(raw) {
  if (!isPlainObject(raw)) return null;
  const desc = Object.getOwnPropertyDescriptor(raw, 'template');
  if (!desc || !Object.hasOwn(desc, 'value')) return null;
  if (typeof desc.value !== 'string' || !TEMPLATE_NAME_RE.test(desc.value)) return null;
  return desc.value;
}

function scrubStaticSingleLine(value, field, errors, secrets, max, min) {
  const scrubbed = sanitizeTemplateText(value, secrets);
  if (SINGLE_LINE_CONTROL_RE.test(scrubbed)) {
    errors.push(
      issue(
        field,
        'INVALID_CONTENT',
        'must not contain control characters',
        'Remove control characters from this value.',
      ),
    );
    return null;
  }
  const trimmed = scrubbed.trim();
  if (trimmed.length < min) {
    errors.push(issue(field, 'INVALID_CONTENT', 'must not be blank', 'Provide a non-blank value.'));
    return null;
  }
  if (trimmed.length > max) {
    errors.push(
      issue(
        field,
        'INVALID_LENGTH',
        `must be at most ${max} characters`,
        `Shorten this value to at most ${max} characters.`,
      ),
    );
    return null;
  }
  return trimmed;
}

function validateDeclaredFields(rawInput, errors, secrets) {
  const normalizedFields = [];
  const declaredNames = new Set();
  const seenFieldNames = new Set();
  const fieldsDesc = readOwnData(rawInput, 'fields');
  if (!fieldsDesc.present || fieldsDesc.value === undefined) {
    errors.push(issue('fields', 'MISSING_FIELD', 'is required', 'Provide 1-32 declared field definitions.'));
    return { normalizedFields, declaredNames };
  }
  if (!Array.isArray(fieldsDesc.value)) {
    errors.push(
      issue(
        'fields',
        'INVALID_TYPE',
        'must be an array of field definitions',
        'Provide a JSON array of field definitions.',
      ),
    );
    return { normalizedFields, declaredNames };
  }
  if (fieldsDesc.value.length < 1 || fieldsDesc.value.length > MAX_EXTERNAL_FIELDS) {
    errors.push(
      issue(
        'fields',
        'INVALID_LENGTH',
        `must contain between 1 and ${MAX_EXTERNAL_FIELDS} fields`,
        `Provide between 1 and ${MAX_EXTERNAL_FIELDS} field definitions.`,
      ),
    );
    return { normalizedFields, declaredNames };
  }
  if (!isDenseArray(fieldsDesc.value, { rejectAccessors: true })) {
    errors.push(
      issue('fields', 'INVALID_TYPE', 'must be a dense array of field definitions', 'Remove empty array slots.'),
    );
    return { normalizedFields, declaredNames };
  }

  for (let index = 0; index < fieldsDesc.value.length; index += 1) {
    const rawField = fieldsDesc.value[index];
    const path = `fields[${index}]`;
    if (!isPlainObject(rawField)) {
      errors.push(issue(path, 'INVALID_TYPE', 'must be a plain field definition object', 'Provide a JSON object.'));
      continue;
    }
    if (Object.keys(rawField).some((key) => !FIELD_DEF_KEYS.includes(key))) {
      errors.push(
        issue(path, 'UNKNOWN_FIELD', 'contains an unknown field', `Allowed keys: ${FIELD_DEF_KEYS.join(', ')}.`),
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
    if (!Object.hasOwn(values, 'name') && !blocked.has('name')) {
      errors.push(issue(`${path}.name`, 'MISSING_FIELD', 'is required', 'Provide a field name.'));
    } else if (Object.hasOwn(values, 'name')) {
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
            issue(
              `${path}.name`,
              'DUPLICATE_FIELD',
              'duplicates another declared field name',
              'Use unique field names.',
            ),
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
    if (!Object.hasOwn(values, 'type') && !blocked.has('type')) {
      errors.push(issue(`${path}.type`, 'MISSING_FIELD', 'is required', 'Use "string" or "string_list".'));
    } else if (Object.hasOwn(values, 'type')) {
      if (typeof values.type !== 'string') {
        errors.push(issue(`${path}.type`, 'INVALID_TYPE', 'must be a string', 'Use "string" or "string_list".'));
      } else if (!DECLARED_FIELD_TYPES.includes(values.type)) {
        errors.push(
          issue(
            `${path}.type`,
            'INVALID_CONTENT',
            'must be "string" or "string_list"',
            'Use "string" or "string_list".',
          ),
        );
      } else {
        fieldType = values.type;
      }
    }

    let required = false;
    if (Object.hasOwn(values, 'required')) {
      if (typeof values.required !== 'boolean') {
        errors.push(issue(`${path}.required`, 'INVALID_TYPE', 'must be a boolean', 'Use true or false.'));
      } else {
        required = values.required;
      }
    }

    let singleLine = false;
    if (Object.hasOwn(values, 'single_line')) {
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
    if (Object.hasOwn(values, 'max_length')) {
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
        }
      }
    }

    let fieldDescription = '';
    if (Object.hasOwn(values, 'description')) {
      if (typeof values.description !== 'string') {
        errors.push(issue(`${path}.description`, 'INVALID_TYPE', 'must be a string', 'Provide a short description.'));
      } else {
        const scrubbed = scrubStaticSingleLine(values.description, `${path}.description`, errors, secrets, 200, 0);
        if (scrubbed !== null) fieldDescription = scrubbed;
      }
    }
    let hint = '';
    if (Object.hasOwn(values, 'hint')) {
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
        ...(hint.length > 0 ? { hint } : {}),
      };
      normalizedFields.push(normalized);
    }
  }
  return { normalizedFields, declaredNames };
}

function validateDeclaredOptions(rawInput, kindForValidation, errors, secrets) {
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
        issue(
          'options',
          'INVALID_OPTION',
          'must be an array of static options',
          'Provide static options as a JSON array.',
        ),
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
    } else if (!isDenseArray(rawOptions, { rejectAccessors: true })) {
      errors.push(issue('options', 'INVALID_OPTION', 'must be a dense array', 'Remove empty array slots.'));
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
        errors.push(issue(field, 'INVALID_OPTION', diag.why, protocolHint('options', EXTERNAL_PROTOCOL_HINT_OPTS)));
      }
    }
  }

  return { normalizedOptions, optionsPresent };
}

function validateDeclaredBlocks(rawInput, declaredNames, errors, secrets) {
  const normalizedBlocks = [];
  const blocksDesc = readOwnData(rawInput, 'blocks');
  if (!blocksDesc.present || blocksDesc.value === undefined) {
    errors.push(issue('blocks', 'MISSING_FIELD', 'is required', 'Provide 1-32 content block definitions.'));
    return normalizedBlocks;
  }
  if (!Array.isArray(blocksDesc.value)) {
    errors.push(
      issue('blocks', 'INVALID_TYPE', 'must be an array of block definitions', 'Provide a JSON array of blocks.'),
    );
    return normalizedBlocks;
  }
  if (blocksDesc.value.length < 1 || blocksDesc.value.length > MAX_EXTERNAL_BLOCKS) {
    errors.push(
      issue(
        'blocks',
        'INVALID_LENGTH',
        `must contain between 1 and ${MAX_EXTERNAL_BLOCKS} blocks`,
        `Provide between 1 and ${MAX_EXTERNAL_BLOCKS} block definitions.`,
      ),
    );
    return normalizedBlocks;
  }
  if (!isDenseArray(blocksDesc.value, { rejectAccessors: true })) {
    errors.push(
      issue('blocks', 'INVALID_TYPE', 'must be a dense array of block definitions', 'Remove empty array slots.'),
    );
    return normalizedBlocks;
  }

  for (let index = 0; index < blocksDesc.value.length; index += 1) {
    const rawBlock = blocksDesc.value[index];
    const path = `blocks[${index}]`;
    if (!isPlainObject(rawBlock)) {
      errors.push(issue(path, 'INVALID_TYPE', 'must be a plain block definition object', 'Provide a JSON object.'));
      continue;
    }
    const typeDesc = readOwnData(rawBlock, 'type');
    if (!typeDesc.present || typeDesc.value === undefined) {
      errors.push(
        issue(`${path}.type`, 'MISSING_FIELD', 'is required', `Use a block type: ${BLOCK_TYPES.join(', ')}.`),
      );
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
        issue(
          path,
          'UNKNOWN_FIELD',
          'contains an unknown field for this block type',
          `Allowed keys: ${allowedKeys.join(', ')}.`,
        ),
      );
    }

    /** @type {Record<string, any>} */
    const block = { type: blockType };
    let blockHasError = false;

    const whenDesc = readOwnData(rawBlock, 'when_field');
    if (whenDesc.present && whenDesc.value !== undefined) {
      if (typeof whenDesc.value !== 'string') {
        errors.push(
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must be a declared field name',
            'Reference a declared field name.',
          ),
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
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must be a declared field name',
            'Reference a declared field name.',
          ),
        );
        blockHasError = true;
      } else if (!declaredNames.has(whenDesc.value)) {
        errors.push(
          issue(
            `${path}.when_field`,
            'INVALID_WHEN_FIELD',
            'must name a declared field',
            'Reference a declared field name.',
          ),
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
          errors.push(
            issue(`${path}.tone`, 'INVALID_TYPE', 'must be a string', `Use one of: ${CALLOUT_TONES.join(', ')}.`),
          );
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
              issue(
                `${path}.tone`,
                'INVALID_CONTENT',
                `must be one of: ${CALLOUT_TONES.join(', ')}`,
                'Use a supported callout tone.',
              ),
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
      block.raw = rawBlock;
    }

    if (!blockHasError) normalizedBlocks.push(block);
  }

  return normalizedBlocks;
}

export function validateExternalDeclaration(rawInput, secrets) {
  const errors = [];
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
  scanForbiddenKeys(rawInput, '$', forbiddenErrors, new WeakSet(), {
    includeNonEnumerable: true,
    ownDataOnly: true,
    maxDepth: 64,
    safePath: true,
    why: 'contains a forbidden key',
    hint: 'Remove forbidden keys from template declarations.',
    backtrackSeen: true,
  });
  if (forbiddenErrors.length > 0) {
    return { ok: false, errors: finalizeErrors(forbiddenErrors, secrets) };
  }

  if (Object.keys(rawInput).some((key) => !TOP_LEVEL_KEYS.includes(key))) {
    errors.push(
      issue('$', 'UNKNOWN_FIELD', 'contains an unknown field', `Allowed keys: ${TOP_LEVEL_KEYS.join(', ')}.`),
    );
  }

  let templateName = null;
  let version = null;
  let description = '';
  let kind = 'approval';
  let kindValid = true;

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
  } else if (typeof schemaDesc.value !== 'string' || schemaDesc.value !== EXTERNAL_TEMPLATE_SCHEMA_VERSION) {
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
      issue('template', 'MISSING_FIELD', 'is required', 'Provide a template name matching ^[a-z0-9][a-z0-9-]{0,63}$.'),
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
    errors.push(issue('version', 'MISSING_FIELD', 'is required', 'Provide a short template version such as "1.0.0".'));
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
    errors.push(issue('description', 'MISSING_FIELD', 'is required', 'Provide a short human-readable description.'));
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
        issue(
          'kind',
          'INVALID_CONTENT',
          'must be approval, single_choice, or action_trigger',
          'Use a supported decision kind.',
        ),
      );
      kindValid = false;
    } else {
      kind = kindDesc.value;
    }
  }
  const kindForValidation = kindValid ? kind : 'approval';

  const { normalizedFields, declaredNames } = validateDeclaredFields(rawInput, errors, secrets);

  const titleDesc = readOwnData(rawInput, 'title_template');
  let titleTokens = null;
  if (!titleDesc.present || titleDesc.value === undefined) {
    errors.push(
      issue(
        'title_template',
        'MISSING_FIELD',
        'is required',
        'Provide a title_template string with optional placeholders.',
      ),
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
      issue(
        'summary_template',
        'MISSING_FIELD',
        'is required',
        'Provide a summary_template string with optional placeholders.',
      ),
    );
  } else if (typeof summaryDesc.value !== 'string') {
    errors.push(issue('summary_template', 'INVALID_TYPE', 'must be a string', 'Provide a summary_template string.'));
  } else {
    summaryTokens = tokenizeTemplate(summaryDesc.value, 'summary_template', declaredNames, true, errors, secrets);
  }

  let subject = null;
  const subjectDesc = readOwnData(rawInput, 'subject');
  if (subjectDesc.present && subjectDesc.value !== undefined) {
    if (!isPlainObject(subjectDesc.value)) {
      errors.push(
        issue('subject', 'INVALID_TYPE', 'must be a plain object', 'Provide subject templates as a JSON object.'),
      );
    } else {
      if (Object.keys(subjectDesc.value).some((key) => !SUBJECT_KEYS.includes(key))) {
        errors.push(
          issue(
            'subject',
            'UNKNOWN_FIELD',
            'contains an unknown field',
            'Allowed keys: id_template, revision_template.',
          ),
        );
      }
      const subjectObj = { idTokens: null, revisionTokens: null };
      const idDesc = readOwnData(subjectDesc.value, 'id_template');
      if (idDesc.present && idDesc.value !== undefined) {
        if (typeof idDesc.value !== 'string') {
          errors.push(
            issue('subject.id_template', 'INVALID_TYPE', 'must be a string', 'Provide a subject id template.'),
          );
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
            issue(
              'subject.revision_template',
              'INVALID_TYPE',
              'must be a string',
              'Provide a subject revision template.',
            ),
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

  const { normalizedOptions, optionsPresent } = validateDeclaredOptions(rawInput, kindForValidation, errors, secrets);
  const normalizedBlocks = validateDeclaredBlocks(rawInput, declaredNames, errors, secrets);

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
  const frozenOptions = optionsPresent
    ? Object.freeze(normalizedOptions.map((option) => deepFreeze({ ...option })))
    : null;
  const frozenBlocks = Object.freeze(
    normalizedBlocks.map((block) => {
      /** @type {Record<string, any>} */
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
  const frozenExample = deepFreeze(structuredClone(minimalExample));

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
        /** @type {Record<string, any>} */
        const entry = { ...block };
        if (entry.markdownTokens) entry.markdownTokens = frozenTokens(entry.markdownTokens);
        if (entry.titleTokens) entry.titleTokens = frozenTokens(entry.titleTokens);
        if (entry.altTokens) entry.altTokens = frozenTokens(entry.altTokens);
        if (entry.raw) entry.raw = structuredClone(entry.raw);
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
