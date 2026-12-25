/**
 * `BaseDecisionTemplate` — Shared base class for built-in decision templates.
 *
 * Unifies:
 *   - `.toTemplate()` returning a frozen plain object literal compatible with
 *     `src/templates/index.mjs`'s `cloneTemplateValue()` validation
 *   - common envelope field validation and `MISSING_REQUIRED_EVIDENCE` /
 *     `INVALID_TEMPLATE_INPUT` diagnostic structure generation
 *   - the standard sync & async compilation lifecycle: input redaction and
 *     sanitization, `layoutHint` validation, sync/async surface composition
 *     (`composeBlockSurfaceSync` / `composeBlockSurface`), invoking subclass
 *     `buildContentBlocks` for semantic `blocks[]` IR, Card 2.0 building and
 *     `fitsCardBudget` checking, and outward `sanitizeTemplatePayload`
 *   - common envelope JSON Schema composition (`buildEnvelopeJsonSchema`) and
 *     `getSchema()` sanitization
 *   - decoupling template subclasses from concrete IM rendering details such as
 *     `hitl-card.mjs` (card construction stays in the base/rendering layer)
 */

import { MAX_BLOCKS, validateBlocks } from '../blocks.mjs';
import { fitsCardBudget, measureCardBudget } from '../card-budget.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { validateDecisionRequest } from '../hitl-protocol.mjs';
import { ComposerError, LAYOUT_HINTS, composeBlockSurface, composeBlockSurfaceSync } from '../ui-composer.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeProtocolDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';
import {
  TemplateValidationError,
  buildCard,
  checkSparseArray,
  compileError,
  contextSecrets,
  deepFreeze,
  errorEntry,
  isPlainObject,
  missingEntry,
  protocolHint,
  sanitizeDiagnostics,
  sanitizeInputValue,
  scanForbiddenKeys,
  truncateText,
  validateSourceBot,
} from './shared.mjs';

export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const MAX_REQUEST_ID = 128;
export const MAX_IMAGES = 5;
export const MAX_TABLES = 3;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const ENVELOPE_PREFIX_FIELDS = Object.freeze(['request_id', 'source_bot', 'source_agent', 'goal_id', 'item_id']);

export const ENVELOPE_SUFFIX_FIELDS = Object.freeze([
  'images',
  'tables',
  'options',
  'urgency',
  'expires_at',
  'allow_input',
]);

export const COMMON_ENVELOPE_FIELDS = Object.freeze([...ENVELOPE_PREFIX_FIELDS, ...ENVELOPE_SUFFIX_FIELDS]);

const DEFAULT_ALLOW_INPUT_HINT = 'Use a boolean; true opts into the remark form on desktop.';

/**
 * Compose a frozen Draft 2020-12 JSON Schema by merging the standard
 * `agent_hitl_v1` envelope fields with template-specific domain properties.
 *
 * @param {{
 *   $id?: string,
 *   title: string,
 *   description: string,
 *   required?: string[],
 *   properties?: Record<string, object>,
 *   propertyOrder?: string[],
 *   defaultOptions?: readonly object[],
 *   optionsDescription?: string,
 *   allowInputDefault?: boolean,
 *   allowInputDescription?: string,
 *   includeImages?: boolean,
 *   includeTables?: boolean,
 *   includeOptions?: boolean,
 * }} spec
 * @returns {object} deep-frozen JSON Schema
 */
export function buildEnvelopeJsonSchema(spec) {
  const {
    $id,
    title,
    description,
    required = [],
    properties = {},
    propertyOrder,
    defaultOptions = [],
    optionsDescription,
    allowInputDefault = false,
    allowInputDescription,
    includeImages = true,
    includeTables = true,
    includeOptions = true,
  } = spec;

  const mergedRequired = required.includes('request_id') ? [...required] : ['request_id', ...required];

  const optionsSchema = {
    type: 'array',
    minItems: 2,
    maxItems: 4,
    ...(defaultOptions.length > 0 ? { default: defaultOptions.map((option) => ({ ...option })) } : {}),
    ...(optionsDescription !== undefined ? { description: optionsDescription } : {}),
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
  };

  const allowInputSchema = {
    type: 'boolean',
    default: allowInputDefault,
    ...(allowInputDescription !== undefined ? { description: allowInputDescription } : {}),
  };

  const mergedProperties = {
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
    ...properties,
    ...(includeImages
      ? {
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
        }
      : {}),
    ...(includeTables
      ? {
          tables: {
            type: 'array',
            maxItems: MAX_TABLES,
            items: { type: 'object' },
          },
        }
      : {}),
    ...(includeOptions ? { options: optionsSchema } : {}),
    urgency: { enum: ['normal', 'warning', 'critical'] },
    expires_at: { type: 'string', format: 'date-time' },
    allow_input: allowInputSchema,
  };

  /** @type {Record<string, any>} */
  let orderedProperties = mergedProperties;
  if (Array.isArray(propertyOrder) && propertyOrder.length > 0) {
    orderedProperties = {};
    for (const key of propertyOrder) {
      if (Object.hasOwn(mergedProperties, key)) {
        orderedProperties[key] = mergedProperties[key];
      }
    }
    for (const key of Object.keys(mergedProperties)) {
      if (!Object.hasOwn(orderedProperties, key)) {
        orderedProperties[key] = mergedProperties[key];
      }
    }
  }

  return deepFreeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...($id !== undefined ? { $id } : {}),
    title,
    description,
    type: 'object',
    additionalProperties: false,
    required: mergedRequired,
    anyOf: [{ required: ['source_bot'] }, { required: ['source_agent'] }],
    properties: orderedProperties,
  });
}

export function resolveActiveProfile(ctx) {
  if (ctx && typeof ctx === 'object') {
    if (ctx.capabilityProfile !== undefined) return ctx.capabilityProfile;
    if (ctx.profile !== undefined) return ctx.profile;
  }
  return FEISHU_CARD_V2_PROFILE;
}

function isValidLayoutHint(layoutHint) {
  return typeof layoutHint === 'string' && LAYOUT_HINTS.includes(layoutHint);
}

function isOptionsProtocolField(field) {
  return field === 'options' || field.startsWith('options.') || field.startsWith('options[');
}

function formatProtocolErrors(protocolErrors, allowInputHint, { optionsErrorsAsMissing = false } = {}) {
  const missing = [];
  const errors = [];
  for (const entry of protocolErrors) {
    const diagnostic = sanitizeProtocolDiagnostic(entry);
    if (optionsErrorsAsMissing && isOptionsProtocolField(diagnostic.field)) {
      missing.push(missingEntry(diagnostic.field, diagnostic.why, protocolHint('options', { allowInputHint })));
      continue;
    }
    const topField = diagnostic.field === '$' ? '$' : diagnostic.field.split('.')[0].split('[')[0];
    errors.push(
      errorEntry(diagnostic.field, diagnostic.code, diagnostic.why, protocolHint(topField, { allowInputHint })),
    );
  }
  return { missing, errors };
}

/**
 * Base class for built-in decision templates.
 *
 * Subclasses override domain hooks (`getDomainFields`, `getRequiredFields`,
 * `validateDomainFields`, `buildContentBlocks`, and optionally
 * `sanitizeDomainInput`, `getNonObjectHint`, `getSubjectBinding`,
 * `repairExample`, `buildFallbackExample`, `collectCompileWarnings`).
 */
export class BaseDecisionTemplate {
  /**
   * @param {Record<string, any>} [config]
   */
  constructor(config = {}) {
    if (!config || typeof config !== 'object') {
      throw new TypeError('BaseDecisionTemplate requires a configuration object.');
    }
    if (typeof config.name !== 'string' || config.name.trim() === '') {
      throw new TypeError('BaseDecisionTemplate requires a non-empty string name.');
    }
    this.name = config.name;
    this.version = config.version ?? '1.0';
    this.schemaVersion = config.schemaVersion ?? this.version;
    this.source = config.source;
    this.templateSchemaVersion = config.templateSchemaVersion;
    this.description = config.description ?? '';
    this.titlePrefix = config.titlePrefix ?? config.name;
    this.defaultOptions = config.defaultOptions ?? Object.freeze([]);
    this.allowInputDefault = config.allowInputDefault ?? false;
    this.allowInputHint = config.allowInputHint ?? DEFAULT_ALLOW_INPUT_HINT;
    this.exampleBot = config.exampleBot ?? 'ops-lead';
    this.exampleRequestId = config.exampleRequestId ?? `req_${this.name.replace(/-/g, '_')}_123`;
    this.redactTemplate = config.redactTemplate ?? true;
    this.sanitizeInputKeys = config.sanitizeInputKeys ?? false;
    this.sourceBotCheckOwnProperty = config.sourceBotCheckOwnProperty ?? true;
    this.optionsErrorsAsMissing = config.optionsErrorsAsMissing ?? false;
    this.tableErrorField = config.tableErrorField ?? null;
    this.tableErrorValueLabel = config.tableErrorValueLabel ?? null;
    this.sanitizedBoundsErrorCode = config.sanitizedBoundsErrorCode ?? 'SANITIZED_BOUNDS_ERROR';
    this.missingCode = config.missingCode;
    this.jsonSchema = config.jsonSchema ?? null;
    this.minimalExample = config.minimalExample ?? null;
  }

  /**
   * Domain-specific top-level input field names (excluding common envelope
   * fields). Subclasses should override.
   *
   * @returns {readonly string[]}
   */
  getDomainFields() {
    return [];
  }

  /**
   * Required domain field paths reported when input is not a plain object
   * (in addition to `request_id` and `source_bot`). Subclasses should override.
   *
   * @returns {readonly string[]}
   */
  getRequiredFields() {
    return [];
  }

  /**
   * Hint message used when input is not a plain object.
   *
   * @returns {string}
   */
  getNonObjectHint() {
    const required = ['request_id', 'source_bot (or source_agent)', ...this.getRequiredFields()];
    return `Provide a JSON object with ${required.join(', ')}.`;
  }

  /**
   * Subclass hook for domain-specific input sanitization (e.g. structured URL
   * scrubbing and multiline normalization) after generic `sanitizeInputValue`.
   *
   * @param {object} input sanitized shallow/deep clone
   * @param {object} _rawInput original raw input
   * @param {string[]} _secrets normalized secrets
   * @returns {object}
   */
  sanitizeDomainInput(input, _rawInput, _secrets) {
    return input;
  }

  /**
   * Subclass hook for validating domain-specific fields.
   *
   * Must return an object with:
   *   - `title` (string)
   *   - `summary` (string)
   *   - `subjectId` (string, optional)
   *   - `subjectRevision` (string, optional)
   *   - `kind` (string, optional, defaults to `'approval'`)
   *   - `probeSummary` (string, optional, used during protocol probing)
   *   - plus any domain-specific prepared fields needed by `buildContentBlocks`
   *
   * @param {object} _input
   * @param {object[]} _missing
   * @param {object[]} _errors
   * @returns {object}
   */
  validateDomainFields(_input, _missing, _errors) {
    return {
      title: this.name,
      summary: this.name,
    };
  }

  /**
   * Subclass hook that produces semantic `blocks[]` IR for the template body
   * (excluding the trailing `actions` block, which the base appends
   * automatically if absent).
   *
   * @param {object} _prepared
   * @param {{ profile?: object, layoutHint?: string }} [_options]
   * @returns {object[]}
   */
  buildContentBlocks(_prepared, _options) {
    throw new Error(`${this.constructor.name} must implement buildContentBlocks(prepared).`);
  }

  /**
   * Optional hook returning locked `subject_id` binding metadata so outward
   * sanitization never silently degrades protocol identity strings.
   *
   * Security note: subclasses that emit a `subject_id` on `prepared.request`
   * MUST override this hook if they require the `SECRET_IN_SUBJECT` fail-closed
   * check; omitting it (returning `null`) skips the `SECRET_IN_SUBJECT` check.
   *
   * @param {object} _prepared
   * @returns {{ subjectId: string, rawId: string, idField: string } | null}
   */
  getSubjectBinding(_prepared) {
    return null;
  }

  /**
   * Optional hook for collecting template-specific compile warnings.
   *
   * @param {object} _prepared
   * @returns {object[]}
   */
  collectCompileWarnings(_prepared) {
    return [];
  }

  /**
   * Optional hook for repairing a sanitized minimal example in `getSchema()`.
   *
   * @param {unknown} sanitized
   * @param {string[]} _secrets
   * @returns {unknown}
   */
  repairExample(sanitized, _secrets) {
    return sanitized;
  }

  /**
   * Optional hook returning a secret-free fallback minimal example if
   * `repairExample()` cannot produce a valid one.
   *
   * @param {string[]} _secrets
   * @returns {unknown}
   */
  buildFallbackExample(_secrets) {
    return null;
  }

  /**
   * Optional hook returning a template-specific header template color (e.g.
   * `'red'`, `'orange'`, `'green'`). Returning `null` or `undefined` delegates
   * to the rendering layer's default header template.
   *
   * @param {object} _prepared
   * @returns {string | null | undefined}
   */
  resolveHeaderTemplate(_prepared) {
    return undefined;
  }

  /**
   * Optional hook mapping a `renderCard()` failure to a `{ message, code, field }`
   * error descriptor (e.g. mapping TableSpec failures to `'alternatives'`,
   * `'allocation_options'`, or `'unblock_options'`).
   *
   * @param {any} error
   * @returns {{ message: string, code: string, field: string, hint?: string }}
   */
  formatRenderError(error) {
    if (this.tableErrorField) {
      const isTableError =
        error?.name === 'TableSpecError' ||
        error?.name === 'BlocksValidationError' ||
        /table/i.test(error?.message ?? '');
      if (isTableError) {
        const label = this.tableErrorValueLabel ?? this.tableErrorField;
        return {
          message: `comparison table exceeds safe TableSpec limits; shorten ${label} values`,
          code: error?.code ?? 'COMPILE_ERROR',
          field: this.tableErrorField,
        };
      }
    }
    return {
      message: error instanceof Error ? error.message : 'card rendering failed',
      code: error?.code ?? 'COMPILE_ERROR',
      field: '$',
    };
  }

  /**
   * Optional hook formatting unexpected compilation errors caught by `compile()`
   * and `compileAsync()`.
   *
   * @param {any} error
   * @returns {{ message: string, code: string, field: string, hint?: string }}
   */
  formatUnexpectedCompileError(error) {
    return {
      message: error instanceof Error ? error.message : 'template compilation failed',
      code: error?.code ?? 'COMPILE_ERROR',
      field: '$',
    };
  }

  /**
   * Optional hook formatting compile warnings for the outward compile result.
   * Returning `undefined` omits the `warnings` property.
   *
   * @param {object[]} guardWarnings
   * @param {string[]} _secrets
   * @returns {object[] | undefined}
   */
  formatCompileWarnings(guardWarnings, _secrets) {
    if (guardWarnings.length === 0) return undefined;
    return sanitizeL4Warnings(
      guardWarnings.map((warning) => {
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

  /**
   * Optional hook sanitizing a failed validation envelope.
   *
   * @param {object} result
   * @param {string[]} secrets
   * @returns {object}
   */
  sanitizeFailedValidation(result, secrets) {
    return sanitizeDiagnostics(result, secrets, {
      redactTemplate: this.redactTemplate,
    });
  }

  /**
   * Sanitize raw input using the shared value sanitizer + domain hook.
   *
   * @param {unknown} rawInput
   * @param {string[]} secrets
   * @returns {any}
   */
  sanitizeInput(rawInput, secrets) {
    if (!isPlainObject(rawInput)) return rawInput;
    const input = sanitizeInputValue(rawInput, secrets, {
      sanitizeKeys: this.sanitizeInputKeys,
    });
    return this.sanitizeDomainInput(input, rawInput, secrets);
  }

  /**
   * Validate `request_id` envelope field.
   *
   * @param {object} input
   * @param {object[]} missing
   * @returns {string|null}
   */
  validateRequestId(input, missing) {
    const ex = this.exampleRequestId;
    const code = this.missingCode;
    if (input.request_id === undefined || input.request_id === null) {
      missing.push(
        missingEntry(
          'request_id',
          'is required',
          `Generate a unique request_id (1-128 chars of [A-Za-z0-9._:-], starting alphanumeric), e.g. "${ex}".`,
          code,
        ),
      );
      return null;
    }
    if (typeof input.request_id !== 'string') {
      missing.push(missingEntry('request_id', 'must be a string', `Generate a unique request_id, e.g. "${ex}".`, code));
      return null;
    }
    if (input.request_id.trim() === '') {
      missing.push(
        missingEntry('request_id', 'must not be blank', `Generate a unique request_id, e.g. "${ex}".`, code),
      );
      return null;
    }
    if (input.request_id.length > MAX_REQUEST_ID) {
      missing.push(
        missingEntry(
          'request_id',
          `must be at most ${MAX_REQUEST_ID} characters`,
          `Generate a unique request_id, e.g. "${ex}".`,
          code,
        ),
      );
      return null;
    }
    if (SINGLE_LINE_CONTROL_RE.test(input.request_id)) {
      missing.push(
        missingEntry(
          'request_id',
          'must not contain control characters',
          `Generate a unique request_id, e.g. "${ex}".`,
          code,
        ),
      );
      return null;
    }
    if (!REQUEST_ID_RE.test(input.request_id)) {
      missing.push(
        missingEntry(
          'request_id',
          'must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric',
          `Generate a unique request_id, e.g. "${ex}".`,
          code,
        ),
      );
      return null;
    }
    return input.request_id;
  }

  /**
   * Build the standardized `MISSING_REQUIRED_EVIDENCE` envelope.
   *
   * @param {object[]} missing
   * @param {object[]} [errors]
   * @returns {object}
   */
  buildMissingEvidenceResult(missing, errors = []) {
    const result = {
      ok: false,
      code: 'MISSING_REQUIRED_EVIDENCE',
      template: this.name,
      missing,
    };
    if (errors.length > 0) result.errors = errors;
    return result;
  }

  /**
   * Build the standardized `INVALID_TEMPLATE_INPUT` envelope.
   *
   * @param {object[]} errors
   * @returns {object}
   */
  buildInvalidInputResult(errors) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_INPUT',
      template: this.name,
      missing: [],
      errors,
    };
  }

  /**
   * Internal validation pipeline shared by `validate()`, `compile()`,
   * `compileAsync()`, and `getSchema()`.
   *
   * @param {unknown} rawInput
   * @param {string[]} [secrets]
   * @param {object} [_profile]
   * @returns {{ ok: true, prepared: object } | { ok: false, code: string, template: string, missing: object[], errors?: object[] }}
   */
  validateInternal(rawInput, secrets = [], _profile = FEISHU_CARD_V2_PROFILE) {
    const missing = [];
    const errors = [];

    if (isPlainObject(rawInput)) {
      scanForbiddenKeys(rawInput, '$', errors);
    }
    const input = this.sanitizeInput(rawInput, secrets);

    if (!isPlainObject(input)) {
      const hint = this.getNonObjectHint();
      const nonObjectMissing = ['request_id', 'source_bot', ...this.getRequiredFields()].map((field) =>
        missingEntry(field, 'template input must be a plain object', hint),
      );
      return this.buildMissingEvidenceResult(nonObjectMissing, errors);
    }

    const allowedFields = [...ENVELOPE_PREFIX_FIELDS, ...this.getDomainFields(), ...ENVELOPE_SUFFIX_FIELDS];
    const topLevelHint = `Allowed fields: ${allowedFields.join(', ')}.`;
    for (const key of Object.keys(input)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!allowedFields.includes(key)) {
        errors.push(errorEntry('$', 'UNKNOWN_FIELD', `is not part of ${this.name}`, topLevelHint));
      }
    }

    const requestId = this.validateRequestId(input, missing);
    const sourceBot = validateSourceBot(input, missing, {
      exampleBot: this.exampleBot,
      checkOwnProperty: this.sourceBotCheckOwnProperty,
    });

    const domain = this.validateDomainFields(input, missing, errors) ?? {};
    const kind = domain.kind ?? 'approval';

    for (const field of ['images', 'tables', 'options']) {
      if (field === 'options' && this.optionsErrorsAsMissing) {
        if (input.options !== undefined) {
          if (!Array.isArray(input.options)) {
            missing.push(
              missingEntry(
                'options',
                'must be an array of 2-4 options when provided; omit options to use the defaults',
                protocolHint('options', { allowInputHint: this.allowInputHint }),
              ),
            );
          } else {
            for (let index = 0; index < input.options.length; index += 1) {
              if (!Object.hasOwn(input.options, index)) {
                missing.push(
                  missingEntry(
                    `options[${index}]`,
                    'sparse array holes are not allowed',
                    protocolHint('options', { allowInputHint: this.allowInputHint }),
                  ),
                );
              }
            }
          }
        }
        continue;
      }
      checkSparseArray(errors, input[field], field);
      if (input[field] === null) {
        errors.push(
          errorEntry(
            field,
            'INVALID_TYPE',
            'must be an array',
            protocolHint(field, { allowInputHint: this.allowInputHint }),
          ),
        );
      } else if (input[field] !== undefined && !Array.isArray(input[field])) {
        errors.push(
          errorEntry(
            field,
            'INVALID_TYPE',
            'must be an array',
            protocolHint(field, { allowInputHint: this.allowInputHint }),
          ),
        );
      } else if (field === 'images' && input[field]?.length > MAX_IMAGES) {
        errors.push(
          errorEntry(
            field,
            'INVALID_LENGTH',
            `must contain at most ${MAX_IMAGES} items`,
            protocolHint('images', { allowInputHint: this.allowInputHint }),
          ),
        );
      } else if (field === 'tables' && input[field]?.length > MAX_TABLES) {
        errors.push(
          errorEntry(
            field,
            'INVALID_LENGTH',
            `must contain at most ${MAX_TABLES} items`,
            protocolHint('tables', { allowInputHint: this.allowInputHint }),
          ),
        );
      }
    }

    /** @type {Record<string, any>} */
    const probe = {
      request_id: requestId ?? `req_${this.name.replace(/-/g, '_')}_probe`,
      source_bot: sourceBot ?? `${this.name.slice(0, 20)}-probe`,
      kind,
      title: 'probe',
      summary: domain.probeSummary ?? domain.summary ?? 'probe',
      allow_input: typeof input.allow_input === 'boolean' ? input.allow_input : this.allowInputDefault,
    };
    if (
      input.options !== undefined &&
      input.options !== null &&
      (!this.optionsErrorsAsMissing || Array.isArray(input.options))
    ) {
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
      const formatted = formatProtocolErrors(probeResult.errors, this.allowInputHint, {
        optionsErrorsAsMissing: this.optionsErrorsAsMissing,
      });
      missing.push(...formatted.missing);
      errors.push(...formatted.errors);
    }

    if (missing.length > 0) {
      return this.buildMissingEvidenceResult(missing, errors);
    }
    if (errors.length > 0) {
      return this.buildInvalidInputResult(errors);
    }

    const options = input.options !== undefined ? input.options : this.defaultOptions.map((option) => ({ ...option }));

    const candidate = {
      request_id: requestId,
      source_bot: sourceBot,
      kind,
      title: truncateText(domain.title ?? this.name, 200),
      summary: domain.summary ?? '',
      options,
      allow_input: input.allow_input !== undefined ? input.allow_input : this.allowInputDefault,
    };
    if (domain.subjectId !== undefined) {
      candidate.subject_id = domain.subjectId;
    }
    if (domain.subjectRevision !== undefined) {
      candidate.subject_revision = domain.subjectRevision;
    }
    if (domain.detailMarkdown !== undefined && domain.detailMarkdown !== null) {
      candidate.detail_markdown = domain.detailMarkdown;
    }
    if (input.goal_id !== undefined) candidate.goal_id = input.goal_id;
    if (input.item_id !== undefined) candidate.item_id = input.item_id;
    if (input.urgency !== undefined) candidate.urgency = input.urgency;
    if (input.expires_at !== undefined) candidate.expires_at = input.expires_at;
    if (input.images !== undefined) candidate.images = input.images;
    if (input.tables !== undefined) candidate.tables = input.tables;

    const protocolResult = validateDecisionRequest(candidate);
    if (!protocolResult.ok) {
      const formatted = formatProtocolErrors(protocolResult.errors, this.allowInputHint, {
        optionsErrorsAsMissing: this.optionsErrorsAsMissing,
      });
      if (formatted.missing.length > 0) {
        return this.buildMissingEvidenceResult(formatted.missing, formatted.errors);
      }
      return this.buildInvalidInputResult(formatted.errors);
    }

    return {
      ok: true,
      prepared: {
        ...domain,
        request: protocolResult.request,
      },
    };
  }

  /**
   * Public validation entry point.
   *
   * @param {unknown} input
   * @param {object} [context]
   * @returns {{ ok: boolean, template: string, schema_version?: string, code?: string, missing?: any[], errors?: any[] }}
   */
  validate(input, context = {}) {
    const secrets = contextSecrets(context);
    let result;
    try {
      result = this.validateInternal(input, secrets);
    } catch (error) {
      return sanitizeDiagnostics(
        this.buildInvalidInputResult([
          errorEntry(
            '$',
            'INVALID_INPUT',
            error instanceof Error ? error.message : 'invalid template input',
            'Provide a plain JSON object without throwing getters or invalid proxies.',
          ),
        ]),
        secrets,
        { redactTemplate: this.redactTemplate },
      );
    }
    if (!result.ok) {
      return sanitizeDiagnostics(result, secrets, {
        redactTemplate: this.redactTemplate,
      });
    }
    const sanitized = sanitizeTemplatePayload(
      {
        ok: true,
        template: this.name,
        schema_version: this.schemaVersion,
      },
      secrets,
    );
    return {
      ok: true,
      template: sanitized.template,
      schema_version: sanitized.schema_version,
      ...(this.source !== undefined ? { source: this.source } : {}),
    };
  }

  /**
   * Public asserting validation entry point.
   *
   * @param {unknown} input
   * @param {object} [context]
   * @returns {{ ok: true, template: string, schema_version: string }}
   * @throws {TemplateValidationError}
   */
  assertValid(input, context = {}) {
    const result = this.validate(input, context);
    if (!result.ok) throw new TemplateValidationError(result);
    return /** @type {{ ok: true, template: string, schema_version: string }} */ (result);
  }

  /**
   * Assemble semantic `blocks[]` IR from subclass `buildContentBlocks` and
   * append the trailing `actions` block if not already included.
   *
   * @param {object} prepared
   * @param {{ activeProfile?: object, layoutHint?: string }} [options]
   * @returns {object[]}
   */
  _assembleBlocks(prepared, { activeProfile = FEISHU_CARD_V2_PROFILE, layoutHint = 'detailed' } = {}) {
    const contentBlocks = this.buildContentBlocks(prepared, {
      profile: activeProfile,
      layoutHint,
    });
    if (!Array.isArray(contentBlocks)) {
      throw new TypeError('buildContentBlocks() must return an array of blocks.');
    }
    const blocks = [...contentBlocks];
    const last = blocks[blocks.length - 1];
    if (!last || last.type !== 'actions') {
      blocks.push({ type: 'actions', request: prepared.request });
    }
    return blocks;
  }

  /**
   * Render semantic `blocks[]` into a Card 2.0 using the base rendering layer
   * (keeping IM card rendering decoupled from template subclasses).
   *
   * @param {object} prepared
   * @param {object[]} blocks
   * @param {{ profile: object, warnings: object[], applyBudgetGuard: boolean }} options
   * @returns {object}
   */
  renderCard(prepared, blocks, { profile, warnings, applyBudgetGuard }) {
    const headerTemplate = this.resolveHeaderTemplate(prepared);
    return buildCard(prepared.request, blocks, {
      titlePrefix: this.titlePrefix,
      profile,
      warnings,
      applyBudgetGuard,
      headerTemplate: headerTemplate ?? undefined,
    });
  }

  /**
   * Finalize compiled blocks into Card 2.0, enforce `fitsCardBudget`, sanitize
   * the outward payload, verify post-sanitization bounds, and re-bind locked
   * `subject_id` if applicable.
   *
   * @param {object} prepared
   * @param {object[]} blocks
   * @param {string[]} secrets
   * @param {{ activeProfile: object, applyBudgetGuard: boolean, guardWarnings: object[] }} options
   * @returns {object}
   */
  _finalizeCompilation(prepared, blocks, secrets, { activeProfile, applyBudgetGuard, guardWarnings }) {
    const extraWarnings = this.collectCompileWarnings(prepared);
    if (Array.isArray(extraWarnings) && extraWarnings.length > 0) {
      guardWarnings.push(...extraWarnings);
    }

    let card;
    try {
      card = this.renderCard(prepared, blocks, {
        profile: activeProfile,
        warnings: guardWarnings,
        applyBudgetGuard,
      });
    } catch (error) {
      const formatted = this.formatRenderError(error);
      return compileError(this.name, secrets, formatted.message, formatted.code, formatted.field, {
        redactTemplate: this.redactTemplate,
      });
    }

    if (
      applyBudgetGuard &&
      !fitsCardBudget(card, activeProfile) &&
      !guardWarnings.some((warning) => warning.code === 'CARD_BUDGET_UNFIT')
    ) {
      const measured = measureCardBudget(card, activeProfile);
      guardWarnings.push({
        code: 'CARD_BUDGET_UNFIT',
        message: `card still exceeds the profile budget (${measured.byte_length} bytes / ${measured.element_count} elements)`,
        suggestion:
          'Reduce passive card content (appendices, tables, code blocks) — interactive decision controls cannot be folded.',
        bytes_over: measured.bytes_over,
        elements_over: measured.elements_over,
      });
    }

    /** @type {Record<string, any>} */
    const result = {
      ok: true,
      template: this.name,
      schema_version: this.schemaVersion,
      ...(this.source !== undefined ? { source: this.source } : {}),
      request: prepared.request,
      blocks,
      card,
    };
    const formattedWarnings = this.formatCompileWarnings(guardWarnings, secrets);
    if (formattedWarnings !== undefined) {
      result.warnings = formattedWarnings;
    }

    let sanitized;
    try {
      sanitized = sanitizeTemplatePayload(result, secrets);
    } catch {
      return compileError(
        this.name,
        secrets,
        'compiled output failed sanitization',
        this.sanitizedBoundsErrorCode,
        '$',
        { redactTemplate: this.redactTemplate },
      );
    }
    if (
      sanitized.card &&
      typeof sanitized.card === 'object' &&
      sanitized.card.body &&
      typeof sanitized.card.body === 'object' &&
      Object.hasOwn(sanitized.card.body, 'elements')
    ) {
      sanitized.elements = structuredClone(sanitized.card.body.elements);
    }
    const blockCheck = validateBlocks(sanitized.blocks);
    if (!blockCheck.ok) {
      return compileError(
        this.name,
        secrets,
        'sanitized output exceeds safe semantic block bounds',
        this.sanitizedBoundsErrorCode,
        '$',
        { redactTemplate: this.redactTemplate },
      );
    }
    const requestCheck = validateDecisionRequest(sanitized.request);
    if (!requestCheck.ok) {
      return compileError(
        this.name,
        secrets,
        'sanitized request exceeds agent_hitl_v1 bounds',
        this.sanitizedBoundsErrorCode,
        '$',
        { redactTemplate: this.redactTemplate },
      );
    }
    const headerContent = sanitized.card?.header?.title?.content;
    if (
      !sanitized.card ||
      sanitized.card.schema !== '2.0' ||
      typeof headerContent !== 'string' ||
      headerContent.length === 0 ||
      headerContent.length > 200
    ) {
      return compileError(
        this.name,
        secrets,
        'sanitized card violates Card 2.0 bounds',
        this.sanitizedBoundsErrorCode,
        '$',
        { redactTemplate: this.redactTemplate },
      );
    }

    const subjectBinding = this.getSubjectBinding(prepared);
    if (
      subjectBinding &&
      typeof sanitized.request?.subject_id === 'string' &&
      sanitized.request.subject_id !== subjectBinding.subjectId
    ) {
      const safeRawId = sanitizeTemplateText(subjectBinding.rawId, secrets);
      if (safeRawId !== subjectBinding.rawId) {
        return compileError(
          this.name,
          secrets,
          `${subjectBinding.idField} must not contain configured secrets`,
          'SECRET_IN_SUBJECT',
          subjectBinding.idField,
          { redactTemplate: this.redactTemplate },
        );
      }
      const secretList = normalizeTemplateSecrets(secrets);
      const subjectOverlap = secretList.some((secret) => subjectBinding.subjectId.includes(secret));
      if (subjectOverlap) {
        return compileError(
          this.name,
          secrets,
          'subject_id must not overlap configured secrets',
          'SECRET_IN_SUBJECT',
          'subject_id',
          { redactTemplate: this.redactTemplate },
        );
      }
      sanitized.request.subject_id = subjectBinding.subjectId;
      for (const block of sanitized.blocks) {
        if (block?.type === 'actions' && block.request && typeof block.request === 'object') {
          block.request.subject_id = subjectBinding.subjectId;
        }
      }
    }

    return sanitized;
  }

  /**
   * Synchronous surface composition shared by `compile()` and the no-adapter
   * fast path of `compileAsync()`.
   *
   * @param {object} prepared
   * @param {{ activeProfile: object, layoutHint: string, secrets: string[] }} options
   * @returns {{ ok: true, blocks: object[] } | { ok: false, error: object }}
   */
  _composeBlocksSync(prepared, { activeProfile, layoutHint, secrets }) {
    const rawBlocks = this._assembleBlocks(prepared, { activeProfile, layoutHint });
    if (rawBlocks.length > MAX_BLOCKS) {
      return {
        ok: false,
        error: compileError(
          this.name,
          secrets,
          `compiled card exceeds the maximum of ${MAX_BLOCKS} blocks`,
          'MAX_BLOCKS_EXCEEDED',
          '$',
          { redactTemplate: this.redactTemplate },
        ),
      };
    }
    return {
      ok: true,
      blocks: composeBlockSurfaceSync(rawBlocks, {
        profile: activeProfile,
        layoutHint,
      }).blocks,
    };
  }

  /**
   * Asynchronous surface composition for `compileAsync()`, delegating to
   * `_composeBlocksSync()` when no adapter is provided.
   *
   * @param {object} prepared
   * @param {{
   *   activeProfile: object,
   *   layoutHint: string,
   *   adapter: object|string|null|undefined,
   *   composerTimeoutMs?: number|null,
   *   secrets: string[],
   *   guardWarnings: object[],
   * }} options
   * @returns {Promise<{ ok: true, blocks: object[] } | { ok: false, error: object }>}
   */
  async _composeBlocksAsync(
    prepared,
    { activeProfile, layoutHint, adapter, composerTimeoutMs, secrets, guardWarnings },
  ) {
    if (adapter === null || adapter === undefined) {
      return this._composeBlocksSync(prepared, {
        activeProfile,
        layoutHint,
        secrets,
      });
    }
    const composeOpts = {
      profile: activeProfile,
      layoutHint,
      adapter,
      ...(composerTimeoutMs !== undefined ? { timeoutMs: composerTimeoutMs } : {}),
    };
    const rawBlocks = this._assembleBlocks(prepared, { activeProfile, layoutHint });
    if (rawBlocks.length > MAX_BLOCKS) {
      return {
        ok: false,
        error: compileError(
          this.name,
          secrets,
          `compiled card exceeds the maximum of ${MAX_BLOCKS} blocks`,
          'MAX_BLOCKS_EXCEEDED',
          '$',
          { redactTemplate: this.redactTemplate },
        ),
      };
    }
    const composed = await composeBlockSurface(rawBlocks, composeOpts);
    if (composed.warnings.length > 0) {
      guardWarnings.push(...composed.warnings);
    }
    if (composed.blocks.length > MAX_BLOCKS) {
      return {
        ok: false,
        error: compileError(
          this.name,
          secrets,
          `compiled card exceeds the maximum of ${MAX_BLOCKS} blocks`,
          'MAX_BLOCKS_EXCEEDED',
          '$',
          { redactTemplate: this.redactTemplate },
        ),
      };
    }
    return { ok: true, blocks: composed.blocks };
  }

  /**
   * Synchronous compilation lifecycle (compatible with the synchronous
   * template registry contract).
   *
   * @param {unknown} input
   * @param {object} [context]
   * @returns {object}
   */
  compile(input, context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    const secrets = contextSecrets(ctx);
    const { layoutHint = 'detailed', applyBudgetGuard = true, adapter = null } = ctx;

    if (ctx.layoutHint !== undefined && !isValidLayoutHint(layoutHint)) {
      return sanitizeDiagnostics(
        {
          ok: false,
          code: 'INVALID_LAYOUT_HINT',
          template: this.name,
          missing: [],
          errors: [
            errorEntry(
              '$',
              'INVALID_LAYOUT_HINT',
              'layout_hint must be one of compact | executive | detailed',
              'Pass a valid layout_hint through the compile context (CLI --layout-hint / MCP send_decision_card.layout_hint).',
            ),
          ],
        },
        secrets,
        { redactTemplate: this.redactTemplate },
      );
    }

    try {
      const activeProfile = resolveActiveProfile(ctx);
      const validated = this.validateInternal(input, secrets, activeProfile);
      if (!validated.ok) {
        return this.sanitizeFailedValidation(validated, secrets);
      }
      const { prepared } = validated;
      const guardWarnings = [];

      if (adapter !== null && adapter !== undefined) {
        guardWarnings.push({
          code: 'COMPOSER_ADAPTER_FALLBACK',
          reason: 'error',
          adapter: typeof adapter === 'string' ? adapter : (adapter?.name ?? 'adapter'),
          message: 'adapter composition is only delivered through compileAsync',
        });
      }

      const composed = this._composeBlocksSync(prepared, {
        activeProfile,
        layoutHint,
        secrets,
      });
      if (!composed.ok) return /** @type {any} */ (composed).error;

      return this._finalizeCompilation(prepared, composed.blocks, secrets, {
        activeProfile,
        applyBudgetGuard,
        guardWarnings,
      });
    } catch (error) {
      const formatted = this.formatUnexpectedCompileError(error);
      return compileError(this.name, secrets, formatted.message, formatted.code, formatted.field, {
        redactTemplate: this.redactTemplate,
        ...(formatted.hint !== undefined ? { hint: formatted.hint } : {}),
      });
    }
  }

  /**
   * Asynchronous compilation lifecycle supporting async composer adapters
   * via `composeBlockSurface` with timeout/fallback.
   *
   * `ComposerError` (e.g. invalid `layoutHint`) rejects the promise; genuine
   * compilation errors degrade to structured `TEMPLATE_COMPILE_ERROR` envelopes.
   *
   * @param {unknown} input
   * @param {object} [context]
   * @returns {Promise<object>}
   */
  async compileAsync(input, context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    const secrets = contextSecrets(ctx);
    const { layoutHint = 'detailed', applyBudgetGuard = true, composerTimeoutMs, adapter = null } = ctx;

    if (ctx.layoutHint !== undefined && !isValidLayoutHint(layoutHint)) {
      throw new ComposerError('INVALID_LAYOUT_HINT', 'layout_hint must be one of compact | executive | detailed');
    }

    try {
      const activeProfile = resolveActiveProfile(ctx);
      const validated = this.validateInternal(input, secrets, activeProfile);
      if (!validated.ok) {
        return this.sanitizeFailedValidation(validated, secrets);
      }
      const { prepared } = validated;
      const guardWarnings = [];

      const composed = await this._composeBlocksAsync(prepared, {
        activeProfile,
        layoutHint,
        adapter,
        composerTimeoutMs,
        secrets,
        guardWarnings,
      });
      if (!composed.ok) return /** @type {any} */ (composed).error;

      return this._finalizeCompilation(prepared, composed.blocks, secrets, {
        activeProfile,
        applyBudgetGuard,
        guardWarnings,
      });
    } catch (error) {
      if (error instanceof ComposerError) throw error;
      const formatted = this.formatUnexpectedCompileError(error);
      return compileError(this.name, secrets, formatted.message, formatted.code, formatted.field, {
        redactTemplate: this.redactTemplate,
        ...(formatted.hint !== undefined ? { hint: formatted.hint } : {}),
      });
    }
  }

  /**
   * Sanitize and repair the minimal example so it remains secret-free and
   * valid under configured secrets.
   *
   * @param {unknown} example
   * @param {string[]} secrets
   * @returns {unknown}
   */
  sanitizeExample(example, secrets) {
    const secretList = normalizeTemplateSecrets(secrets);
    let sanitized = sanitizeTemplatePayload(JSON.parse(JSON.stringify(example)), secretList);
    sanitized = this.repairExample(sanitized, secretList);
    if (this.validateInternal(sanitized, secretList).ok) return sanitized;
    const fallback = this.buildFallbackExample(secretList);
    if (fallback !== null && this.validateInternal(fallback, secretList).ok) {
      return fallback;
    }
    return sanitized;
  }

  /**
   * Return a freshly sanitized self-describing schema payload.
   *
   * @param {object} [context]
   * @returns {{ template: string, schema_version: string, json_schema: object, minimal_example: any }}
   */
  getSchema(context = {}) {
    const secrets = contextSecrets(context);
    return {
      template: sanitizeTemplateText(this.name, secrets),
      schema_version: sanitizeTemplateText(this.schemaVersion, secrets),
      json_schema: sanitizeTemplatePayload(JSON.parse(JSON.stringify(this.jsonSchema)), secrets),
      minimal_example: this.sanitizeExample(JSON.parse(JSON.stringify(this.minimalExample)), secrets),
    };
  }

  /**
   * Return a frozen plain object literal compatible with
   * `src/templates/index.mjs`'s `cloneTemplateValue()` validation.
   *
   * @returns {Readonly<Record<string, any>>}
   */
  toTemplate() {
    return Object.freeze({
      name: this.name,
      version: this.version,
      description: this.description,
      ...(this.source !== undefined ? { source: this.source } : {}),
      ...(this.templateSchemaVersion !== undefined ? { template_schema_version: this.templateSchemaVersion } : {}),
      validate: (input, context) => this.validate(input, context),
      compile: (input, context) => this.compile(input, context),
      compileAsync: (input, context) => this.compileAsync(input, context),
      getSchema: (context) => this.getSchema(context),
    });
  }
}
