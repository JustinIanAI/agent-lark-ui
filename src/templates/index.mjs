/**
 * Pluggable template registry for `agent-lark-ui`.
 *
 * Built-in templates (currently `pr-review`) live alongside external/custom
 * templates registered by callers via `registerTemplate()`, without editing
 * library source.
 */

import { prReviewTemplate } from './pr-review.mjs';

export const TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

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
    throw new TemplateRegistryError(`Template "${name}" is already registered.`);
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

/**
 * Compile input with a named template. Unknown template names return a
 * structured failure instead of throwing.
 *
 * @param {string} name
 * @param {unknown} input
 * @returns {object}
 */
export function compileTemplate(name, input) {
  const template = getTemplate(name);
  if (!template) {
    return {
      ok: false,
      code: 'UNKNOWN_TEMPLATE',
      template: name,
      missing: [],
      errors: [
        {
          field: 'template',
          code: 'UNKNOWN_TEMPLATE',
          why: `template "${name}" is not registered`,
          hint: `Available templates: ${listTemplates().join(', ')}`,
        },
      ],
    };
  }
  return template.compile(input);
}

registerTemplate(prReviewTemplate);
