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
  const { name } = templateDef;
  if (typeof name !== 'string' || !TEMPLATE_NAME_RE.test(name)) {
    throw new TemplateRegistryError(
      'Template name must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
    );
  }
  if (typeof templateDef.compile !== 'function') {
    throw new TemplateRegistryError(
      `Template "${name}" must provide a compile(input) function.`,
    );
  }
  if (
    templateDef.validate !== undefined &&
    typeof templateDef.validate !== 'function'
  ) {
    throw new TemplateRegistryError(
      `Template "${name}" validate must be a function when provided.`,
    );
  }
  if (
    templateDef.getSchema !== undefined &&
    typeof templateDef.getSchema !== 'function'
  ) {
    throw new TemplateRegistryError(
      `Template "${name}" getSchema must be a function when provided.`,
    );
  }
  if (registry.has(name)) {
    throw new TemplateRegistryError(`Template "${name}" is already registered.`);
  }
  registry.set(name, templateDef);
  return templateDef;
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
