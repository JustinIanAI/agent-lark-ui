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

import { deepFreeze, isPlainObject } from './internal/utils.mjs';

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
  'table',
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

export const TABLE_WIDTH_STRATEGIES = Object.freeze([
  'px_scroll',
  'percent_fit',
  'auto',
]);

export const TABLE_CELL_RICH_TEXT_MODES = Object.freeze([
  'lark_md',
  'plain_text',
]);

export const TABLE_ROW_HEIGHTS = Object.freeze([
  'low',
  'middle',
  'high',
  'auto',
]);

export const TABLE_ROW_HEIGHT_PX_RE = /^(?:3[2-9]|[4-9]\d|1[01]\d|12[0-4])px$/;
const TABLE_ROW_MAX_HEIGHT_RE = /^(?:3[2-9]|[4-9]\d|[1-9]\d{2})px$/;

export function isValidTableRowHeight(value) {
  return (
    typeof value === 'string' &&
    (TABLE_ROW_HEIGHTS.includes(value) ||
      value === 'medium' ||
      TABLE_ROW_HEIGHT_PX_RE.test(value))
  );
}

/**
 * Default data-driven table capability policy (UX-009). Every table layout,
 * width, pagination, freeze, row-height and rich-text decision reads from a
 * profile's `table` object; future IM profiles override fields here instead
 * of editing the renderer.
 */
export const DEFAULT_TABLE_PROFILE = Object.freeze({
  native_table_supported: true,
  width_strategy: 'px_scroll',
  column_px_bounds: Object.freeze({ min: 100, max: 260 }),
  freeze_first_column: Object.freeze({ supported: true, auto_min_columns: 3 }),
  pagination: Object.freeze({
    supported: true,
    default_page_size: 10,
    max_page_size: 10,
  }),
  row_height: 'auto',
  row_max_height: null,
  header_lines: 2,
  cell_rich_text: 'lark_md',
  hard_limits: Object.freeze({
    max_columns: 50,
    max_rows: 100,
    max_tables_per_card: 5,
    disallow_code_fence: true,
  }),
});

const TABLE_PROFILE_FIELDS = Object.freeze([
  'native_table_supported',
  'width_strategy',
  'column_px_bounds',
  'freeze_first_column',
  'pagination',
  'row_height',
  'row_max_height',
  'header_lines',
  'cell_rich_text',
  'hard_limits',
]);

function cloneTableProfileDefaults() {
  return {
    native_table_supported: DEFAULT_TABLE_PROFILE.native_table_supported,
    width_strategy: DEFAULT_TABLE_PROFILE.width_strategy,
    column_px_bounds: { ...DEFAULT_TABLE_PROFILE.column_px_bounds },
    freeze_first_column: { ...DEFAULT_TABLE_PROFILE.freeze_first_column },
    pagination: { ...DEFAULT_TABLE_PROFILE.pagination },
    row_height: DEFAULT_TABLE_PROFILE.row_height,
    row_max_height: DEFAULT_TABLE_PROFILE.row_max_height,
    header_lines: DEFAULT_TABLE_PROFILE.header_lines,
    cell_rich_text: DEFAULT_TABLE_PROFILE.cell_rich_text,
    hard_limits: { ...DEFAULT_TABLE_PROFILE.hard_limits },
  };
}

function pushNestedUnknownFields(errors, value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push({
        code: 'UNKNOWN_FIELD',
        path: `${path}.${key}`,
        message: 'is not part of the table capability profile',
      });
    }
  }
}

function checkIntegerField(errors, value, path, [min, max]) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push({ code: 'INVALID_TYPE', path, message: 'must be an integer' });
    return false;
  }
  if (value < min || value > max) {
    errors.push({
      code: 'INVALID_LENGTH',
      path,
      message: `must be between ${min} and ${max}`,
    });
    return false;
  }
  return true;
}

/**
 * Validate `profile.table` (deep-merging omitted nested fields from
 * DEFAULT_TABLE_PROFILE) and return a fresh normalized object. Validation
 * failures are pushed onto `errors`; invalid values keep their defaults so
 * normalization always returns a complete shape.
 */
function normalizeTableProfileInput(input, errors, path = '$.table') {
  const normalized = cloneTableProfileDefaults();
  if (input === undefined) return normalized;
  if (!isPlainObject(input, { allowNullPrototype: false })) {
    errors.push({ code: 'INVALID_TYPE', path, message: 'must be a plain object' });
    return normalized;
  }
  pushNestedUnknownFields(errors, input, TABLE_PROFILE_FIELDS, path);

  if (input.native_table_supported !== undefined) {
    if (typeof input.native_table_supported !== 'boolean') {
      errors.push({
        code: 'INVALID_TYPE',
        path: `${path}.native_table_supported`,
        message: 'must be a boolean',
      });
    } else {
      normalized.native_table_supported = input.native_table_supported;
    }
  }

  if (input.width_strategy !== undefined) {
    if (
      typeof input.width_strategy !== 'string' ||
      !TABLE_WIDTH_STRATEGIES.includes(input.width_strategy)
    ) {
      errors.push({
        code: 'INVALID_CONTENT',
        path: `${path}.width_strategy`,
        message: `must be one of ${TABLE_WIDTH_STRATEGIES.join(', ')}`,
      });
    } else {
      normalized.width_strategy = input.width_strategy;
    }
  }

  if (input.column_px_bounds !== undefined) {
    if (!isPlainObject(input.column_px_bounds, { allowNullPrototype: false })) {
      errors.push({
        code: 'INVALID_TYPE',
        path: `${path}.column_px_bounds`,
        message: 'must be a plain object',
      });
    } else {
      const bounds = input.column_px_bounds;
      pushNestedUnknownFields(
        errors,
        bounds,
        ['min', 'max'],
        `${path}.column_px_bounds`,
      );
      for (const key of ['min', 'max']) {
        if (bounds[key] === undefined) continue;
        if (
          checkIntegerField(
            errors,
            bounds[key],
            `${path}.column_px_bounds.${key}`,
            [80, 600],
          )
        ) {
          normalized.column_px_bounds[key] = bounds[key];
        }
      }
      if (normalized.column_px_bounds.min > normalized.column_px_bounds.max) {
        errors.push({
          code: 'INVALID_CONTENT',
          path: `${path}.column_px_bounds`,
          message: 'min must be less than or equal to max',
        });
      }
    }
  }

  if (input.freeze_first_column !== undefined) {
    if (!isPlainObject(input.freeze_first_column, { allowNullPrototype: false })) {
      errors.push({
        code: 'INVALID_TYPE',
        path: `${path}.freeze_first_column`,
        message: 'must be a plain object',
      });
    } else {
      const freeze = input.freeze_first_column;
      pushNestedUnknownFields(
        errors,
        freeze,
        ['supported', 'auto_min_columns'],
        `${path}.freeze_first_column`,
      );
      if (freeze.supported !== undefined) {
        if (typeof freeze.supported !== 'boolean') {
          errors.push({
            code: 'INVALID_TYPE',
            path: `${path}.freeze_first_column.supported`,
            message: 'must be a boolean',
          });
        } else {
          normalized.freeze_first_column.supported = freeze.supported;
        }
      }
      if (freeze.auto_min_columns !== undefined) {
        if (
          checkIntegerField(
            errors,
            freeze.auto_min_columns,
            `${path}.freeze_first_column.auto_min_columns`,
            [1, 50],
          )
        ) {
          normalized.freeze_first_column.auto_min_columns =
            freeze.auto_min_columns;
        }
      }
    }
  }

  if (input.pagination !== undefined) {
    if (!isPlainObject(input.pagination, { allowNullPrototype: false })) {
      errors.push({
        code: 'INVALID_TYPE',
        path: `${path}.pagination`,
        message: 'must be a plain object',
      });
    } else {
      const pagination = input.pagination;
      pushNestedUnknownFields(
        errors,
        pagination,
        ['supported', 'default_page_size', 'max_page_size'],
        `${path}.pagination`,
      );
      if (pagination.supported !== undefined) {
        if (typeof pagination.supported !== 'boolean') {
          errors.push({
            code: 'INVALID_TYPE',
            path: `${path}.pagination.supported`,
            message: 'must be a boolean',
          });
        } else {
          normalized.pagination.supported = pagination.supported;
        }
      }
      if (pagination.default_page_size !== undefined) {
        if (
          checkIntegerField(
            errors,
            pagination.default_page_size,
            `${path}.pagination.default_page_size`,
            [1, 100],
          )
        ) {
          normalized.pagination.default_page_size = pagination.default_page_size;
        }
      }
      if (pagination.max_page_size !== undefined) {
        if (
          checkIntegerField(
            errors,
            pagination.max_page_size,
            `${path}.pagination.max_page_size`,
            [1, 100],
          )
        ) {
          normalized.pagination.max_page_size = pagination.max_page_size;
        }
      }
      if (
        normalized.pagination.default_page_size >
        normalized.pagination.max_page_size
      ) {
        errors.push({
          code: 'INVALID_CONTENT',
          path: `${path}.pagination`,
          message: 'default_page_size must be less than or equal to max_page_size',
        });
      }
    }
  }

  if (input.row_height !== undefined) {
    if (!isValidTableRowHeight(input.row_height)) {
      errors.push({
        code: 'INVALID_CONTENT',
        path: `${path}.row_height`,
        message: `must be one of ${TABLE_ROW_HEIGHTS.join(', ')}, legacy alias medium, or a 32px..124px height`,
      });
    } else {
      normalized.row_height = input.row_height;
    }
  }

  if (input.row_max_height !== undefined) {
    if (input.row_max_height === null) {
      normalized.row_max_height = null;
    } else if (
      typeof input.row_max_height !== 'string' ||
      !TABLE_ROW_MAX_HEIGHT_RE.test(input.row_max_height)
    ) {
      errors.push({
        code: 'INVALID_ROW_MAX_HEIGHT',
        path: `${path}.row_max_height`,
        message: 'must be null or match ^(?:3[2-9]|[4-9]\\d|[1-9]\\d{2})px$ (32px..999px)',
      });
    } else {
      normalized.row_max_height = input.row_max_height;
    }
  }

  if (input.header_lines !== undefined) {
    if (checkIntegerField(errors, input.header_lines, `${path}.header_lines`, [1, 10])) {
      normalized.header_lines = input.header_lines;
    }
  }

  if (input.cell_rich_text !== undefined) {
    if (
      typeof input.cell_rich_text !== 'string' ||
      !TABLE_CELL_RICH_TEXT_MODES.includes(input.cell_rich_text)
    ) {
      errors.push({
        code: 'INVALID_CONTENT',
        path: `${path}.cell_rich_text`,
        message: `must be one of ${TABLE_CELL_RICH_TEXT_MODES.join(', ')}`,
      });
    } else {
      normalized.cell_rich_text = input.cell_rich_text;
    }
  }

  if (input.hard_limits !== undefined) {
    if (!isPlainObject(input.hard_limits, { allowNullPrototype: false })) {
      errors.push({
        code: 'INVALID_TYPE',
        path: `${path}.hard_limits`,
        message: 'must be a plain object',
      });
    } else {
      const limits = input.hard_limits;
      pushNestedUnknownFields(
        errors,
        limits,
        [
          'max_columns',
          'max_rows',
          'max_tables_per_card',
          'disallow_code_fence',
        ],
        `${path}.hard_limits`,
      );
      if (limits.max_columns !== undefined) {
        if (
          checkIntegerField(
            errors,
            limits.max_columns,
            `${path}.hard_limits.max_columns`,
            [1, 1000],
          )
        ) {
          normalized.hard_limits.max_columns = limits.max_columns;
        }
      }
      if (limits.max_rows !== undefined) {
        if (
          checkIntegerField(
            errors,
            limits.max_rows,
            `${path}.hard_limits.max_rows`,
            [1, 100000],
          )
        ) {
          normalized.hard_limits.max_rows = limits.max_rows;
        }
      }
      if (limits.max_tables_per_card !== undefined) {
        if (
          checkIntegerField(
            errors,
            limits.max_tables_per_card,
            `${path}.hard_limits.max_tables_per_card`,
            [1, 100],
          )
        ) {
          normalized.hard_limits.max_tables_per_card = limits.max_tables_per_card;
        }
      }
      if (limits.disallow_code_fence !== undefined) {
        if (typeof limits.disallow_code_fence !== 'boolean') {
          errors.push({
            code: 'INVALID_TYPE',
            path: `${path}.hard_limits.disallow_code_fence`,
            message: 'must be a boolean',
          });
        } else {
          normalized.hard_limits.disallow_code_fence = limits.disallow_code_fence;
        }
      }
    }
  }

  return normalized;
}

/**
 * Resolve the effective table capability policy from any (validated or
 * hand-built) IM profile, filling omitted `table` fields from
 * DEFAULT_TABLE_PROFILE. Pure and non-throwing.
 */
export function resolveTableProfile(profile = FEISHU_CARD_V2_PROFILE) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const table = activeProfile.table;
  if (!isPlainObject(table, { allowNullPrototype: false })) {
    return cloneTableProfileDefaults();
  }
  const defaults = cloneTableProfileDefaults();
  return {
    ...defaults,
    ...table,
    column_px_bounds: {
      ...defaults.column_px_bounds,
      ...(isPlainObject(table.column_px_bounds, { allowNullPrototype: false }) ? table.column_px_bounds : {}),
    },
    freeze_first_column: {
      ...defaults.freeze_first_column,
      ...(isPlainObject(table.freeze_first_column, { allowNullPrototype: false }) ? table.freeze_first_column : {}),
    },
    pagination: {
      ...defaults.pagination,
      ...(isPlainObject(table.pagination, { allowNullPrototype: false }) ? table.pagination : {}),
    },
    hard_limits: {
      ...defaults.hard_limits,
      ...(isPlainObject(table.hard_limits, { allowNullPrototype: false }) ? table.hard_limits : {}),
    },
  };
}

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
  if (!isPlainObject(input, { allowNullPrototype: false })) {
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
    if (!isPlainObject(input.intent_header_templates, { allowNullPrototype: false })) {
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

  normalizeTableProfileInput(input.table, errors);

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
  normalized.table = normalizeTableProfileInput(input.table, []);
  return deepFreeze(normalized, { ownDataOnly: false });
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
    table: cloneTableProfileDefaults(),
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
  } else if (!isPlainObject(templates, { allowNullPrototype: false })) {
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
