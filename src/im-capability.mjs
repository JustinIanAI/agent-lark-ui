/**
 * Declarative data-driven IM capability profile for `agent-lark-ui`.
 *
 * The profile is the ONLY source of card limits: every UX-005 normalization
 * threshold, budget-guard limit, table-renderer limit and composer allowlist
 * reads from the injected profile, so a second IM target is a data change,
 * not a renderer edit. This module is pure data + pure validators: importing
 * it performs zero I/O.
 *
 * M2 ships exactly one built-in profile — `feishu_card_v2` — with zero empty
 * stub adapters for other IMs.
 */

export class ImCapabilityProfile extends Error {
  /**
   * @param {{code: string, path: string, message: string}} issue
   */
  constructor(issue) {
    super(`im capability profile validation failed: ${issue.code}@${issue.path}: ${issue.message}`);
    this.name = 'ImCapabilityProfile';
    this.code = issue.code;
    this.path = issue.path;
    this.message = issue.message;
  }
}

const PROFILE_FIELDS = Object.freeze([
  'profile_id',
  'im',
  'card_scheme',
  'card_byte_limit',
  'element_limit',
  'native_table_max_columns',
  'native_table_max_rows',
  'native_table_max_cell_visual_width',
  'native_table_max_cell_lines',
  'max_block_markdown',
  'max_blocks',
  'max_block_depth',
  'supported_markdown_subset',
  'supported_elements',
  'collapsible_supported',
  'link_supported',
  'button_supported',
  'form_supported',
  'markdown_cell_links_supported',
  'allowed_block_types',
  'intent_header_templates',
]);

const NUMERIC_LIMITS = Object.freeze({
  card_byte_limit: [1, 1_000_000],
  element_limit: [1, 10_000],
  native_table_max_columns: [1, 20],
  native_table_max_rows: [1, 10_000],
  native_table_max_cell_visual_width: [1, 200],
  native_table_max_cell_lines: [1, 1000],
  max_block_markdown: [1, 100_000],
  max_blocks: [1, 512],
  max_block_depth: [1, 4],
});

const CAPABILITY_FLAGS = Object.freeze([
  'collapsible_supported',
  'link_supported',
  'button_supported',
  'form_supported',
  'markdown_cell_links_supported',
]);

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export const OFFICIAL_CARD_HEADER_COLORS = Object.freeze([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
]);

export const INTENT_KINDS = Object.freeze([
  'success',
  'info',
  'warning',
  'error',
]);

export const DEFAULT_INTENT_HEADER_TEMPLATES = Object.freeze({
  success: 'green',
  info: 'blue',
  warning: 'orange',
  error: 'red',
});

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function reject(issue) {
  throw new ImCapabilityProfile(issue);
}

function requireString(errors, value, path, { max } = {}) {
  if (typeof value !== 'string') {
    errors.push({ code: 'INVALID_TYPE', path, message: 'must be a string' });
    return;
  }
  if (value.trim() === '') {
    errors.push({ code: 'INVALID_CONTENT', path, message: 'must not be blank' });
    return;
  }
  if (CONTROL_CHAR_RE.test(value)) {
    errors.push({ code: 'INVALID_CONTENT', path, message: 'must not contain control characters' });
    return;
  }
  if (max !== undefined && value.length > max) {
    errors.push({ code: 'INVALID_LENGTH', path, message: `must be at most ${max} characters` });
  }
}

function requireFlag(errors, value, path) {
  if (typeof value !== 'boolean') {
    errors.push({ code: 'INVALID_TYPE', path, message: 'must be a boolean' });
  }
}

function validateProfile(input) {
  if (!isPlainObject(input)) {
    reject({ code: 'INVALID_TYPE', path: '$', message: 'profile must be a plain object' });
  }
  const errors = [];
  for (const key of Object.keys(input)) {
    if (!PROFILE_FIELDS.includes(key)) {
      errors.push({ code: 'UNKNOWN_FIELD', path: `$.${key}`, message: 'is not part of a capability profile' });
    }
  }

  requireString(errors, input.profile_id, '$.profile_id', { max: 128 });
  requireString(errors, input.im, '$.im', { max: 64 });
  requireString(errors, input.card_scheme, '$.card_scheme', { max: 16 });

  for (const [field, [min, max]] of Object.entries(NUMERIC_LIMITS)) {
    const value = input[field];
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      errors.push({ code: 'INVALID_TYPE', path: `$.${field}`, message: 'must be an integer' });
    } else if (value < min || value > max) {
      errors.push({
        code: 'INVALID_LENGTH',
        path: `$.${field}`,
        message: `must be between ${min} and ${max}`,
      });
    }
  }

  if (
    !Array.isArray(input.supported_markdown_subset) ||
    input.supported_markdown_subset.length === 0
  ) {
    errors.push({
      code: 'INVALID_LENGTH',
      path: '$.supported_markdown_subset',
      message: 'must be a non-empty array of markdown subset names',
    });
  } else {
    input.supported_markdown_subset.forEach((token, index) => {
      requireString(errors, token, `$.supported_markdown_subset[${index}]`, { max: 64 });
    });
  }

  if (!Array.isArray(input.supported_elements) || input.supported_elements.length === 0) {
    errors.push({
      code: 'INVALID_LENGTH',
      path: '$.supported_elements',
      message: 'must be a non-empty array of element names',
    });
  } else {
    input.supported_elements.forEach((token, index) => {
      requireString(errors, token, `$.supported_elements[${index}]`, { max: 64 });
    });
  }

  for (const flag of CAPABILITY_FLAGS) {
    requireFlag(errors, input[flag], `$.${flag}`);
  }


  if (input.intent_header_templates !== undefined) {
    if (!isPlainObject(input.intent_header_templates)) {
      errors.push({
        code: 'INVALID_TYPE',
        path: '$.intent_header_templates',
        message: 'must be a plain object',
      });
    } else {
      const templates = input.intent_header_templates;
      for (const key of Object.keys(templates)) {
        if (!INTENT_KINDS.includes(key)) {
          errors.push({
            code: 'UNKNOWN_FIELD',
            path: `$.intent_header_templates.${key}`,
            message: 'is not a supported intent kind',
          });
        }
      }
      for (const kind of INTENT_KINDS) {
        if (!Object.prototype.hasOwnProperty.call(templates, kind)) {
          errors.push({
            code: 'INVALID_TYPE',
            path: `$.intent_header_templates.${kind}`,
            message: 'is required',
          });
          continue;
        }
        const value = templates[kind];
        if (typeof value !== 'string') {
          errors.push({
            code: 'INVALID_TYPE',
            path: `$.intent_header_templates.${kind}`,
            message: 'must be a string',
          });
        } else if (!OFFICIAL_CARD_HEADER_COLORS.includes(value)) {
          errors.push({
            code: 'INVALID_CONTENT',
            path: `$.intent_header_templates.${kind}`,
            message: `must be one of ${OFFICIAL_CARD_HEADER_COLORS.join(', ')}`,
          });
        }
      }
    }
  }

  if (
    !Array.isArray(input.allowed_block_types) ||
    input.allowed_block_types.length === 0
  ) {
    errors.push({
      code: 'INVALID_LENGTH',
      path: '$.allowed_block_types',
      message: 'must be a non-empty array of block type names',
    });
  } else {
    input.allowed_block_types.forEach((token, index) => {
      requireString(errors, token, `$.allowed_block_types[${index}]`, { max: 64 });
    });
  }

  if (errors.length > 0) {
    errors.sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.code.localeCompare(right.code),
    );
    const first = errors[0];
    reject({ code: first.code, path: first.path, message: first.message });
  }
}

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

/**
 * Validate, deep-freeze and return an IM capability profile.
 *
 * @param {unknown} input
 * @returns {object} frozen capability profile
 * @throws {ImCapabilityProfile} fail-closed on any invalid input
 */
export function createImCapabilityProfile(input) {
  validateProfile(input);
  const normalized = structuredClone(input);
  if (normalized.intent_header_templates === undefined) {
    normalized.intent_header_templates = { ...DEFAULT_INTENT_HEADER_TEMPLATES };
  }
  return deepFreeze(normalized);
}

export const FEISHU_CARD_V2_PROFILE = Object.freeze(
  createImCapabilityProfile({
    profile_id: 'feishu_card_v2',
    im: 'feishu',
    card_scheme: '2.0',
    card_byte_limit: 28672,
    element_limit: 200,
    native_table_max_columns: 5,
    native_table_max_rows: 100,
    native_table_max_cell_visual_width: 120,
    native_table_max_cell_lines: 4,
    max_block_markdown: 20_000,
    max_blocks: 64,
    max_block_depth: 2,
    supported_markdown_subset: [
      'atx_heading',
      'bold',
      'italic',
      'inline_code',
      'link',
      'autolink',
      'unordered_list',
      'ordered_list',
      'blockquote',
      'fence',
      'pipe_table',
      'emoji',
    ],
    supported_elements: [
      'markdown',
      'table',
      'collapsible_panel',
      'img',
      'hr',
      'button',
      'form',
      'input',
      'select_static',
      'column_set',
    ],
    collapsible_supported: true,
    link_supported: true,
    button_supported: true,
    form_supported: true,
    markdown_cell_links_supported: true,
    allowed_block_types: [
      'summary',
      'table',
      'callout',
      'collapsible',
      'image',
      'divider',
      'actions',
      'metric_row',
      'checklist',
      'diff_summary',
      'review_bug_matrix',
      'review_round_matrix',
    ],
    intent_header_templates: {
      success: 'green',
      info: 'blue',
      warning: 'orange',
      error: 'red',
    },
  }),
);

/**
 * Resolve the semantic header color for an intent through the active
 * capability profile (`intent_header_templates`). Defaults to the frozen
 * FEISHU_CARD_V2_PROFILE mapping when a profile omits the field.
 *
 * @param {unknown} intent
 * @param {object} [profile]
 * @returns {string} official Card 2.0 header color
 * @throws {RangeError} INVALID_INTENT for non-string or unknown intent
 */
export function headerTemplateForIntent(
  intent,
  profile = FEISHU_CARD_V2_PROFILE,
) {
  if (typeof intent !== 'string' || !INTENT_KINDS.includes(intent)) {
    const error = new RangeError(
      'intent must be one of success, info, warning, error.',
    );
    error.code = 'INVALID_INTENT';
    throw error;
  }
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const templates = activeProfile.intent_header_templates;
  let mapped;
  if (templates === undefined) {
    mapped = DEFAULT_INTENT_HEADER_TEMPLATES[intent];
  } else if (!isPlainObject(templates)) {
    throw new ImCapabilityProfile({
      code: 'INVALID_TYPE',
      path: '$.intent_header_templates',
      message: 'must be a plain object',
    });
  } else {
    mapped = templates[intent];
  }
  if (!OFFICIAL_CARD_HEADER_COLORS.includes(mapped)) {
    throw new ImCapabilityProfile({
      code: 'INVALID_CONTENT',
      path: `$.intent_header_templates.${intent}`,
      message: `must be one of ${OFFICIAL_CARD_HEADER_COLORS.join(', ')}`,
    });
  }
  return mapped;
}

/**
 * Shared table-cell threshold predicate (UX-007 / REQ-W3-013): both
 * `table-card.resolveNormalizedMode` and `card-budget.degradeOversizedTables`
 * MUST call this one function so custom profiles apply consistently.
 * A cell exceeds the profile when its visual width is over
 * `native_table_max_cell_visual_width`, it contains a fenced code delimiter,
 * or its line count exceeds `native_table_max_cell_lines`. A newline alone
 * does not switch layouts.
 *
 * @param {{visualWidth?: number, text?: string}} cell
 * @param {object} [profile]
 * @returns {boolean}
 */
export function tableCellExceedsProfile(
  { visualWidth, text } = {},
  profile = FEISHU_CARD_V2_PROFILE,
) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const width =
    typeof visualWidth === 'number' && Number.isFinite(visualWidth)
      ? visualWidth
      : 0;
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (width > activeProfile.native_table_max_cell_visual_width) return true;
  if (/```/.test(source)) return true;
  if (source.split('\n').length > activeProfile.native_table_max_cell_lines) {
    return true;
  }
  return false;
}
