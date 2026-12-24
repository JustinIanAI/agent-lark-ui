/**
 * Pluggable template registry for `agent-lark-ui`.
 *
 * Built-in templates (currently `pr-review`) live alongside external/custom
 * templates registered by callers via `registerTemplate()`, without editing
 * library source.
 */

import { validateBlocks } from '../blocks.mjs';
import { validateDecisionRequest } from '../hitl-protocol.mjs';
import { sanitizeL4Warnings } from '../l4-pipeline.mjs';
import { contractChangeTemplate } from './contract-change.mjs';
import { executionBlockedTemplate } from './execution-blocked.mjs';
import { prReviewTemplate } from './pr-review.mjs';
import { releaseApprovalTemplate } from './release-approval.mjs';
import { riskAuthorizationTemplate } from './risk-authorization.mjs';
import { infoRequestTemplate } from './info-request.mjs';
import { resourceCoordinationTemplate } from './resource-coordination.mjs';
import {
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateText,
} from './sanitize.mjs';
import { techDecisionTemplate } from './tech-decision.mjs';

export const TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const BUILTIN_TEMPLATE_NAMES = Object.freeze([
  'contract-change',
  'execution-blocked',
  'info-request',
  'pr-review',
  'release-approval',
  'resource-coordination',
  'risk-authorization',
  'tech-decision',
]);

export class TemplateRegistryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TemplateRegistryError';
  }
}

const registry = new Map();
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cloneTemplateValue(value, seen, path) {
  if (typeof value === 'function') {
    if (seen.has(value)) return seen.get(value);
    const fn = value;
    const wrapped = Object.freeze(function (...args) {
      return fn.apply(this, args);
    });
    seen.set(value, wrapped);
    return wrapped;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new TemplateRegistryError(
        `Template definition array at ${path} must be a plain array.`,
      );
    }
    const cloned = [];
    seen.set(value, cloned);
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new TemplateRegistryError(
          `Template definition array at ${path} must not be sparse.`,
        );
      }
      cloned.push(
        cloneTemplateValue(value[index], seen, `${path}[${index}]`),
      );
    }
    return cloned;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TemplateRegistryError(
      `Template definition value at ${path} must be a plain object.`,
    );
  }
  const cloned = prototype === null ? Object.create(null) : {};
  seen.set(value, cloned);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw new TemplateRegistryError(
        `Template definition contains an unsupported symbol key at ${path}.`,
      );
    }
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TemplateRegistryError(
        `Template definition contains forbidden key "${key}" at ${path}.`,
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      throw new TemplateRegistryError(
        `Template definition property "${path}.${key}" must be a data property.`,
      );
    }
    Object.defineProperty(cloned, key, {
      value: cloneTemplateValue(descriptor.value, seen, `${path}.${key}`),
      enumerable: descriptor.enumerable,
      configurable: true,
      writable: true,
    });
  }
  return cloned;
}

function deepFreezeValue(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreezeValue(value[key], seen);
  }
  return Object.freeze(value);
}

/**
 * Register a template definition.
 *
 * A template definition is a plain object with:
 *   - `name` (required): lowercase slug matching /^[a-z0-9][a-z0-9-]{0,63}$/
 *   - `compile(input)` (required): returns `{ ok: true, ... }` or a structured
 *     `{ ok: false, code, template, missing }` validation error
 *   - `getSchema()` (optional): returns the self-describing schema object
 *   - `validate(input)` (optional): validation entry point
 *   - `version` / `description` (optional metadata)
 *
 * @param {object} templateDef
 * @returns {object} frozen registered template definition
 */
export function registerTemplate(templateDef) {
  if (
    typeof templateDef !== 'object' ||
    templateDef === null ||
    Array.isArray(templateDef)
  ) {
    throw new TemplateRegistryError('Template definition must be an object.');
  }
  const cloned = deepFreezeValue(
    cloneTemplateValue(templateDef, new WeakMap(), 'template'),
  );
  const { name } = cloned;
  if (typeof name !== 'string' || !TEMPLATE_NAME_RE.test(name)) {
    throw new TemplateRegistryError(
      'Template name must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
    );
  }
  if (typeof cloned.compile !== 'function') {
    throw new TemplateRegistryError(
      `Template "${name}" must provide a compile(input) function.`,
    );
  }
  if (
    cloned.compileAsync !== undefined &&
    typeof cloned.compileAsync !== 'function'
  ) {
    throw new TemplateRegistryError(
      `Template "${name}" compileAsync must be a function when provided.`,
    );
  }
  if (cloned.validate !== undefined && typeof cloned.validate !== 'function') {
    throw new TemplateRegistryError(
      `Template "${name}" validate must be a function when provided.`,
    );
  }
  if (
    cloned.getSchema !== undefined &&
    typeof cloned.getSchema !== 'function'
  ) {
    throw new TemplateRegistryError(
      `Template "${name}" getSchema must be a function when provided.`,
    );
  }
  if (registry.has(name)) {
    const error = new TemplateRegistryError(
      `Template "${name}" is already registered.`,
    );
    error.code = 'TEMPLATE_NAME_CONFLICT';
    throw error;
  }
  registry.set(name, cloned);
  return cloned;
}

/**
 * Look up a registered template by name.
 *
 * @param {string} name
 * @returns {object|null}
 */
export function getTemplate(name) {
  if (typeof name !== 'string') return null;
  return registry.get(name) ?? null;
}

/**
 * List registered template names (sorted).
 *
 * @returns {string[]}
 */
export function listTemplates() {
  return [...registry.keys()].sort();
}

function sanitizeDiagnosticEntries(entries, secrets) {
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const copy = { ...entry };
    for (const key of ['field', 'code', 'why', 'hint', 'message']) {
      if (typeof copy[key] === 'string') {
        copy[key] = sanitizeTemplateDiagnostic(copy[key], secrets);
      }
    }
    return copy;
  });
}

function sanitizeCompileErrorResult(result, secrets) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return result;
  }
  const copy = { ...result };
  if (typeof copy.template === 'string') {
    copy.template = sanitizeTemplateDiagnostic(copy.template, secrets, 128);
  }
  if (typeof copy.message === 'string') {
    copy.message = sanitizeTemplateDiagnostic(copy.message, secrets);
  }
  if (copy.missing !== undefined) {
    copy.missing = sanitizeDiagnosticEntries(copy.missing, secrets);
  }
  if (copy.errors !== undefined) {
    copy.errors = sanitizeDiagnosticEntries(copy.errors, secrets);
  }
  return sanitizeTemplatePayload(copy, secrets);
}

function validateCompiledRequest(request) {
  if (
    request &&
    typeof request === 'object' &&
    !Array.isArray(request) &&
    request.protocol === 'agent_hitl_v1'
  ) {
    const legacy = { ...request };
    delete legacy.protocol;
    return validateDecisionRequest(legacy);
  }
  return validateDecisionRequest(request);
}

function firstErrorLine(error, fallback = 'template compilation failed') {
  if (!(error instanceof Error) || typeof error.message !== 'string') {
    return fallback;
  }
  const first = error.message.split(/\r?\n/)[0];
  return first.trim() !== '' ? first : fallback;
}

function compileBoundsFailure(templateName, secrets, code, why, hint) {
  return sanitizeTemplatePayload(
    {
      ok: false,
      code: 'TEMPLATE_COMPILE_ERROR',
      template: sanitizeTemplateDiagnostic(templateName, secrets, 128),
      missing: [],
      errors: [
        {
          field: '$',
          code,
          why: sanitizeTemplateDiagnostic(why, secrets),
          hint: sanitizeTemplateDiagnostic(
            hint ??
              'Fix template output so the sanitized payload satisfies the safe semantic blocks and agent_hitl_v1 bounds.',
            secrets,
          ),
        },
      ],
    },
    secrets,
  );
}

function finalizeCompileResult(result, templateName, secrets) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return compileBoundsFailure(
      templateName,
      secrets,
      'INVALID_TEMPLATE_RESULT',
      'template compile() must return a result object',
      'Return a structured compile result object.',
    );
  }
  let sanitized;
  try {
    sanitized = sanitizeTemplatePayload(result, secrets);
  } catch (error) {
    return compileBoundsFailure(
      templateName,
      secrets,
      'SANITIZED_BOUNDS_ERROR',
      error instanceof Error
        ? error.message
        : 'failed to sanitize template result',
      'Fix template output so it stays within sanitizable bounds.',
    );
  }
  if (
    Array.isArray(sanitized.warnings) &&
    sanitized.warnings !== undefined
  ) {
    sanitized.warnings = sanitizeL4Warnings(sanitized.warnings);
  }
  if (sanitized.ok === false) {
    return sanitizeCompileErrorResult(sanitized, secrets);
  }
  if (sanitized.ok === true) {
    if (
      Object.prototype.hasOwnProperty.call(sanitized, 'request') &&
      sanitized.request !== undefined &&
      !validateCompiledRequest(sanitized.request).ok
    ) {
      return compileBoundsFailure(
        templateName,
        secrets,
        'SANITIZED_BOUNDS_ERROR',
        'sanitized template request violates agent_hitl_v1 bounds',
      );
    }
    if (
      Object.prototype.hasOwnProperty.call(sanitized, 'blocks') &&
      sanitized.blocks !== undefined
    ) {
      if (!Array.isArray(sanitized.blocks) || !validateBlocks(sanitized.blocks).ok) {
        return compileBoundsFailure(
          templateName,
          secrets,
          'SANITIZED_BOUNDS_ERROR',
          'sanitized template blocks violate safe semantic blocks bounds',
        );
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(sanitized, 'card') &&
      sanitized.card !== undefined &&
      (!sanitized.card ||
        typeof sanitized.card !== 'object' ||
        Array.isArray(sanitized.card))
    ) {
      return compileBoundsFailure(
        templateName,
        secrets,
        'INVALID_TEMPLATE_RESULT',
        'template card must be an object',
        'Return a Card 2.0 object from template compile().',
      );
    }
    if (
      sanitized.card &&
      typeof sanitized.card === 'object' &&
      sanitized.card.schema !== undefined &&
      sanitized.card.schema !== '2.0'
    ) {
      return compileBoundsFailure(
        templateName,
        secrets,
        'SANITIZED_BOUNDS_ERROR',
        'sanitized template card violates Card 2.0 bounds',
      );
    }
  }
  return sanitized;
}

/**
 * Compile input with a named template. Unknown template names return a
 * structured failure instead of throwing.
 *
 * @param {string} name
 * @param {unknown} input
 * @returns {object}
 */
export function compileTemplate(name, input, context = {}) {
  const template = getTemplate(name);
  const secrets = normalizeTemplateSecrets(context?.secrets);
  if (!template) {
    const safeName = sanitizeTemplateDiagnostic(name, secrets, 128);
    return sanitizeTemplatePayload(
      {
        ok: false,
        code: 'UNKNOWN_TEMPLATE',
        template: safeName,
        missing: [],
        errors: [
          {
            field: 'template',
            code: 'UNKNOWN_TEMPLATE',
            why: `template "${safeName}" is not registered`,
            hint: `Available templates: ${listTemplates().join(', ')}`,
          },
        ],
      },
      secrets,
    );
  }
  let result;
  try {
    result = template.compile(input, context);
  } catch (error) {
    return compileBoundsFailure(
      template.name,
      secrets,
      error?.code ?? 'COMPILE_ERROR',
      firstErrorLine(error),
    );
  }
  return finalizeCompileResult(result, template.name, secrets);
}

/**
 * Asynchronously compile input with a named template. Invokes
 * `template.compileAsync(input, context)` when defined or falls back to
 * synchronous `template.compile(input, context)`, then runs
 * `finalizeCompileResult`.
 *
 * @param {string} name
 * @param {unknown} input
 * @param {object} [context]
 * @returns {Promise<object>}
 */
export async function compileTemplateAsync(name, input, context = {}) {
  const template = getTemplate(name);
  const secrets = normalizeTemplateSecrets(context?.secrets);
  if (!template) {
    const safeName = sanitizeTemplateDiagnostic(name, secrets, 128);
    return sanitizeTemplatePayload(
      {
        ok: false,
        code: 'UNKNOWN_TEMPLATE',
        template: safeName,
        missing: [],
        errors: [
          {
            field: 'template',
            code: 'UNKNOWN_TEMPLATE',
            why: `template "${safeName}" is not registered`,
            hint: `Available templates: ${listTemplates().join(', ')}`,
          },
        ],
      },
      secrets,
    );
  }
  let result;
  try {
    result =
      typeof template.compileAsync === 'function'
        ? await template.compileAsync(input, context)
        : template.compile(input, context);
  } catch (error) {
    return compileBoundsFailure(
      template.name,
      secrets,
      error?.code ?? 'COMPILE_ERROR',
      firstErrorLine(error),
    );
  }
  return finalizeCompileResult(result, template.name, secrets);
}

function catalogContextSecrets(context) {
  if (
    typeof context !== 'object' ||
    context === null ||
    !Object.prototype.hasOwnProperty.call(context, 'secrets')
  ) {
    return [];
  }
  return normalizeTemplateSecrets(context.secrets);
}

function catalogCollisionError(field, name, message) {
  const error = new TemplateRegistryError(message);
  error.code = 'TEMPLATE_NAME_CONFLICT';
  error.errors = [
    {
      field,
      code: 'TEMPLATE_NAME_CONFLICT',
      why: message,
      hint: 'Use a unique template name that does not collide with built-ins or registered templates.',
    },
  ];
  return error;
}

/**
 * Create a frozen per-invocation template catalog overlay.
 *
 * Base registry entries are snapshotted at construction; optional external
 * template objects are layered on top after collision checks.
 */
export function createTemplateCatalog({ external = [] } = {}) {
  if (!Array.isArray(external)) {
    throw new TemplateRegistryError('Template catalog external must be an array.');
  }
  const baseEntries = new Map(registry.entries());
  const overlay = new Map();
  const names = new Set(baseEntries.keys());

  for (let index = 0; index < external.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(external, index)) {
      throw new TemplateRegistryError(
        `Template catalog external array must not be sparse at external[${index}].`,
      );
    }
    const item = external[index];
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item)
    ) {
      throw new TemplateRegistryError('Template catalog external item must be an object.');
    }
    const { name } = item;
    if (typeof name !== 'string' || !TEMPLATE_NAME_RE.test(name)) {
      throw new TemplateRegistryError(
        'Template name must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
      );
    }
    if (typeof item.compile !== 'function') {
      throw new TemplateRegistryError(
        `Template "${name}" must provide a compile(input) function.`,
      );
    }
    if (
      item.compileAsync !== undefined &&
      typeof item.compileAsync !== 'function'
    ) {
      throw new TemplateRegistryError(
        `Template "${name}" compileAsync must be a function when provided.`,
      );
    }
    if (item.validate !== undefined && typeof item.validate !== 'function') {
      throw new TemplateRegistryError(
        `Template "${name}" validate must be a function when provided.`,
      );
    }
    if (
      item.getSchema !== undefined &&
      typeof item.getSchema !== 'function'
    ) {
      throw new TemplateRegistryError(
        `Template "${name}" getSchema must be a function when provided.`,
      );
    }
    if (names.has(name) || BUILTIN_TEMPLATE_NAMES.includes(name)) {
      throw catalogCollisionError(
        `external[${index}].name`,
        name,
        `Template "${name}" collides with an existing or built-in template.`,
      );
    }
    names.add(name);
    overlay.set(name, Object.freeze(item));
  }

  const namesSorted = () => [...names].sort();
  const getCatalogTemplate = (name) => {
    if (typeof name !== 'string') return null;
    return overlay.get(name) ?? baseEntries.get(name) ?? null;
  };

  const listTemplateDescriptors = (context = {}) => {
    const secrets = catalogContextSecrets(context);
    const descriptors = namesSorted().map((name) => {
      const template = getCatalogTemplate(name);
      const source = overlay.has(name)
        ? 'external'
        : BUILTIN_TEMPLATE_NAMES.includes(name)
          ? 'builtin'
          : 'custom';
      return {
        name,
        version: template?.version ?? null,
        description: template?.description ?? '',
        source,
      };
    });
    return sanitizeTemplatePayload(descriptors, secrets);
  };

  const compileCatalogTemplate = (name, input, context = {}) => {
    const secrets = catalogContextSecrets(context);
    const template = getCatalogTemplate(name);
    if (!template) {
      const safeName = sanitizeTemplateDiagnostic(name, secrets, 128);
      return sanitizeTemplatePayload(
        {
          ok: false,
          code: 'UNKNOWN_TEMPLATE',
          template: safeName,
          missing: [],
          errors: [
            {
              field: 'template',
              code: 'UNKNOWN_TEMPLATE',
              why: `template "${safeName}" is not registered`,
              hint: `Available templates: ${namesSorted().join(', ')}`,
            },
          ],
        },
        secrets,
      );
    }
    let result;
    try {
      result = template.compile(input, context);
    } catch (error) {
      return compileBoundsFailure(
        template.name,
        secrets,
        error?.code ?? 'COMPILE_ERROR',
        firstErrorLine(error),
      );
    }
    return finalizeCompileResult(result, template.name, secrets);
  };

  const compileCatalogTemplateAsync = async (name, input, context = {}) => {
    const secrets = catalogContextSecrets(context);
    const template = getCatalogTemplate(name);
    if (!template) {
      const safeName = sanitizeTemplateDiagnostic(name, secrets, 128);
      return sanitizeTemplatePayload(
        {
          ok: false,
          code: 'UNKNOWN_TEMPLATE',
          template: safeName,
          missing: [],
          errors: [
            {
              field: 'template',
              code: 'UNKNOWN_TEMPLATE',
              why: `template "${safeName}" is not registered`,
              hint: `Available templates: ${namesSorted().join(', ')}`,
            },
          ],
        },
        secrets,
      );
    }
    let result;
    try {
      result =
        typeof template.compileAsync === 'function'
          ? await template.compileAsync(input, context)
          : template.compile(input, context);
    } catch (error) {
      return compileBoundsFailure(
        template.name,
        secrets,
        error?.code ?? 'COMPILE_ERROR',
        firstErrorLine(error),
      );
    }
    return finalizeCompileResult(result, template.name, secrets);
  };

  return Object.freeze({
    listTemplates: () => namesSorted(),
    getTemplate: getCatalogTemplate,
    listTemplateDescriptors,
    compileTemplate: compileCatalogTemplate,
    compileTemplateAsync: compileCatalogTemplateAsync,
  });
}

registerTemplate(prReviewTemplate);
registerTemplate(contractChangeTemplate);
registerTemplate(techDecisionTemplate);
registerTemplate(executionBlockedTemplate);
registerTemplate(releaseApprovalTemplate);
registerTemplate(riskAuthorizationTemplate);
registerTemplate(infoRequestTemplate);
registerTemplate(resourceCoordinationTemplate);
