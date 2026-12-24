/**
 * Feishu/Lark Card 2.0 table renderer (UX-009 "a table is a table").
 *
 * `TableSpec` is the IM-agnostic upper layer: pure semantic columns/rows plus
 * optional `freeze_first_column`, `page_size` and `mode`. The lower layer is
 * `ImCapabilityProfile.table`, which drives every capability and layout
 * decision so future IM profiles (WeCom / DingTalk / Slack / Teams) adapt
 * through data, not renderer edits.
 *
 * Layout resolution (`mode: "auto"`):
 *   - `native_table` by default — ordinary medium/long text stays a native
 *     table (with px widths in the profile's `column_px_bounds`; wide tables
 *     scroll horizontally natively).
 *   - `kv_cards` only when the profile sets `native_table_supported: false`,
 *     a hard limit is exceeded (`max_columns`, `max_rows`,
 *     `max_tables_per_card`, or a code fence when `disallow_code_fence`), or
 *     the caller explicitly asks for it.
 *   - `wide_fallback` is an explicit opt-in mode (optional zoomable `img` +
 *     metadata note, or an honest notice followed by full kv_cards blocks).
 *
 * Pure functions only: no I/O, no credentials.
 */

import { buildImageElement, measureVisualWidth } from './card-primitives.mjs';
import {
  FEISHU_CARD_V2_PROFILE,
  resolveTableProfile,
} from './im-capability.mjs';

// R2 P2-1: the built-in profile is the single source of these limits —
// exported as derived views for back-compat, never as independent constants.
export const NATIVE_TABLE_MAX_COLUMNS = FEISHU_CARD_V2_PROFILE.native_table_max_columns;
export const NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH = FEISHU_CARD_V2_PROFILE.native_table_max_cell_visual_width;
export const TABLE_MODES = Object.freeze([
  'auto',
  'native_table',
  'kv_cards',
  'wide_fallback',
]);
export const TABLE_DATA_TYPES = Object.freeze([
  'text',
  'lark_md',
  'number',
  'markdown',
  'options',
]);
export const TABLE_ROW_HEIGHTS = Object.freeze(['low', 'middle', 'high', 'auto']);
export const TABLE_ROW_HEIGHT_ALIASES = Object.freeze({ medium: 'middle' });
export const ROW_HEIGHT_PX_RE = /^(?:3[2-9]|[4-9]\d|1[01]\d|12[0-4])px$/;
export const TABLE_ALIGNMENTS = Object.freeze(['left', 'center', 'right']);
export const TABLE_OPTION_COLORS = Object.freeze([
  'blue',
  'green',
  'orange',
  'red',
  'purple',
  'grey',
  'turquoise',
  'indigo',
  'wathet',
  'yellow',
  'carmine',
  'violet',
  'lime',
]);

const DEFAULT_TABLE_PROFILE_DEFAULTS = resolveTableProfile(FEISHU_CARD_V2_PROFILE);
const DEFAULT_PAGE_SIZE = DEFAULT_TABLE_PROFILE_DEFAULTS.pagination.default_page_size;
const MIN_PAGE_SIZE = 1;
const MAX_PAGE_SIZE = DEFAULT_TABLE_PROFILE_DEFAULTS.pagination.max_page_size;
export const DEFAULT_ROW_HEIGHT = 'auto';
export const DEFAULT_ROW_MAX_HEIGHT = DEFAULT_TABLE_PROFILE_DEFAULTS.row_max_height;
export const ROW_MAX_HEIGHT_RE = /^(?:3[2-9]|[4-9]\d|[1-9]\d{2})px$/;
export const ROW_HEIGHT_PX_ERROR =
  'must match ^(?:3[2-9]|[4-9]\\d|[1-9]\\d{2})px$ (32px..999px)';

export function isValidRowHeight(value) {
  return (
    typeof value === 'string' &&
    (TABLE_ROW_HEIGHTS.includes(value) ||
      value === 'medium' ||
      ROW_HEIGHT_PX_RE.test(value))
  );
}

export function normalizeFeishuRowHeight(value) {
  return TABLE_ROW_HEIGHT_ALIASES[value] ?? value;
}
const DEFAULT_MODE = 'auto';
const DEFAULT_DATA_TYPE = 'lark_md';
const WIDTH_WEIGHT_VISUAL_CAP = 48;
const DEFAULT_OPTION_COLOR = 'blue';
const MAX_TITLE_LENGTH = 200;
const MAX_COLUMN_NAME_LENGTH = 64;
const MAX_DISPLAY_NAME_LENGTH = 200;
const MAX_COLUMN_WIDTH_LENGTH = 32;
const MAX_PILL_TEXT_LENGTH = 200;
const MAX_CELL_TEXT_LENGTH = 10_000;
const MAX_IMAGE_KEY_LENGTH = 256;
const MAX_IMAGE_ALT_LENGTH = 200;

const TABLE_FIELDS = Object.freeze([
  'title',
  'columns',
  'rows',
  'page_size',
  'row_height',
  'row_max_height',
  'freeze_first_column',
  'mode',
  'wide_image',
]);
const COLUMN_FIELDS = Object.freeze([
  'name',
  'display_name',
  'data_type',
  'width',
  'horizontal_align',
]);
const PILL_FIELDS = Object.freeze(['text', 'color']);
const WIDE_IMAGE_FIELDS = Object.freeze(['img_key', 'alt']);

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const IMAGE_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;

const HEADER_TEMPLATES = Object.freeze([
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

export class TableSpecError extends Error {
  /**
   * @param {{code: string, path: string, message: string}[]} errors
   */
  constructor(errors) {
    super(
      `TableSpec validation failed: ${errors
        .map((entry) => `${entry.code}@${entry.path}`)
        .join(', ')}`,
    );
    this.name = 'TableSpecError';
    this.errors = errors;
  }
}

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function issue(code, path, message) {
  return { code, path, message };
}

function checkString(errors, value, path, { max, allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    errors.push(issue('INVALID_TYPE', path, 'must be a string'));
    return false;
  }
  if (!allowEmpty && value.trim() === '') {
    errors.push(issue('INVALID_CONTENT', path, 'must not be blank'));
    return false;
  }
  if (max && value.length > max) {
    errors.push(issue('INVALID_LENGTH', path, `must be at most ${max} characters`));
    return false;
  }
  if (CONTROL_CHAR_RE.test(value)) {
    errors.push(issue('INVALID_CONTENT', path, 'must not contain control characters'));
    return false;
  }
  return true;
}

function validateWideImage(errors, value) {
  if (!isPlainObject(value)) {
    errors.push(issue('INVALID_TYPE', '$.wide_image', 'must be an object'));
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!WIDE_IMAGE_FIELDS.includes(key)) {
      errors.push(
        issue(
          'UNKNOWN_FIELD',
          `$.wide_image.${key}`,
          'is not part of TableSpec.wide_image',
        ),
      );
    }
  }
  const entry = {};
  if (!('img_key' in value)) {
    errors.push(issue('MISSING_FIELD', '$.wide_image.img_key', 'is required'));
  } else {
    const valid = checkString(errors, value.img_key, '$.wide_image.img_key', {
      max: MAX_IMAGE_KEY_LENGTH,
    });
    if (
      valid &&
      (!IMAGE_KEY_RE.test(value.img_key) || value.img_key.includes('..'))
    ) {
      errors.push(
        issue(
          'INVALID_IMAGE_KEY',
          '$.wide_image.img_key',
          'must start with "img_" and contain only [A-Za-z0-9._-] (no "..")',
        ),
      );
    }
    entry.img_key = value.img_key;
  }
  if (value.alt !== undefined) {
    const altValue = typeof value.alt === 'string' ? value.alt.trim() : value.alt;
    if (
      checkString(errors, altValue, '$.wide_image.alt', {
        max: MAX_IMAGE_ALT_LENGTH,
      })
    ) {
      entry.alt = altValue;
    }
  }
  return entry;
}

function normalizePill(errors, value, path) {
  if (!isPlainObject(value)) {
    errors.push(issue('INVALID_TYPE', path, 'must be an option pill object'));
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!PILL_FIELDS.includes(key)) {
      errors.push(
        issue('UNKNOWN_FIELD', `${path}.${key}`, 'is not part of an option pill'),
      );
    }
  }
  let text;
  if (!('text' in value)) {
    errors.push(issue('MISSING_FIELD', `${path}.text`, 'is required'));
  } else if (typeof value.text !== 'string') {
    errors.push(issue('INVALID_TYPE', `${path}.text`, 'must be a string'));
  } else {
    const trimmed = value.text.trim();
    if (trimmed === '') {
      errors.push(issue('INVALID_CONTENT', `${path}.text`, 'must not be blank'));
    } else if (trimmed.length > MAX_PILL_TEXT_LENGTH) {
      errors.push(
        issue(
          'INVALID_LENGTH',
          `${path}.text`,
          `must be at most ${MAX_PILL_TEXT_LENGTH} characters`,
        ),
      );
    } else if (CONTROL_CHAR_RE.test(trimmed)) {
      errors.push(
        issue('INVALID_CONTENT', `${path}.text`, 'must not contain control characters'),
      );
    } else {
      text = trimmed;
    }
  }
  let color = DEFAULT_OPTION_COLOR;
  if (value.color !== undefined) {
    if (typeof value.color !== 'string' || !TABLE_OPTION_COLORS.includes(value.color)) {
      errors.push(
        issue(
          'INVALID_OPTION_COLOR',
          `${path}.color`,
          `must be one of ${TABLE_OPTION_COLORS.join(', ')}`,
        ),
      );
    } else {
      color = value.color;
    }
  }
  return text === undefined ? null : { text, color };
}

function validateOptionsCell(errors, value, path) {
  if (isPlainObject(value)) {
    const pill = normalizePill(errors, value, path);
    return pill ? [pill] : [];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      errors.push(
        issue('INVALID_LENGTH', path, 'must contain at least one option pill'),
      );
      return [];
    }
    const pills = [];
    for (let index = 0; index < value.length; index += 1) {
      const pillPath = `${path}[${index}]`;
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        errors.push(
          issue('SPARSE_ARRAY', pillPath, 'sparse array holes are not allowed'),
        );
        continue;
      }
      const pill = normalizePill(errors, value[index], pillPath);
      if (pill) pills.push(pill);
    }
    return pills;
  }
  errors.push(
    issue('INVALID_TYPE', path, 'must be an option pill object or an array of pills'),
  );
  return [];
}

function validateCell(errors, value, dataType, path) {
  if (dataType === 'options') {
    return validateOptionsCell(errors, value, path);
  }
  if (dataType === 'number') {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        errors.push(issue('INVALID_CONTENT', path, 'must be a finite number'));
        return null;
      }
      return value;
    }
    if (typeof value === 'string') {
      if (value.length > MAX_CELL_TEXT_LENGTH) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            path,
            `must be at most ${MAX_CELL_TEXT_LENGTH} characters`,
          ),
        );
        return null;
      }
      if (CONTROL_CHAR_RE.test(value)) {
        errors.push(
          issue('INVALID_CONTENT', path, 'must not contain control characters'),
        );
        return null;
      }
      return value;
    }
    errors.push(issue('INVALID_TYPE', path, 'must be a finite number or a string'));
    return null;
  }
  // text / markdown
  if (typeof value === 'string') {
    if (value.length > MAX_CELL_TEXT_LENGTH) {
      errors.push(
        issue(
          'INVALID_LENGTH',
          path,
          `must be at most ${MAX_CELL_TEXT_LENGTH} characters`,
        ),
      );
      return null;
    }
    if (CONTROL_CHAR_RE.test(value)) {
      errors.push(
        issue('INVALID_CONTENT', path, 'must not contain control characters'),
      );
      return null;
    }
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  errors.push(issue('INVALID_TYPE', path, 'must be a string'));
  return null;
}

/**
 * Validate and normalize a TableSpec without throwing.
 *
 * @param {unknown} input
 * @param {{profile?: object}} [options]
 * @returns {{ok: boolean, errors: object[], table: object|null}}
 */
export function validateTableSpec(input, options = {}) {
  const errors = [];
  if (!isPlainObject(input)) {
    return {
      ok: false,
      errors: [issue('INVALID_TYPE', '$', 'TableSpec must be a plain object')],
      table: null,
    };
  }
  const activeProfile =
    options?.profile === undefined || options?.profile === null
      ? FEISHU_CARD_V2_PROFILE
      : options.profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const pagination = tableProfile.pagination;
  const maxPageSize = Math.max(
    MIN_PAGE_SIZE,
    Number.isInteger(pagination.max_page_size)
      ? pagination.max_page_size
      : MAX_PAGE_SIZE,
  );
  const defaultPageSize = Math.min(
    maxPageSize,
    Math.max(
      MIN_PAGE_SIZE,
      Number.isInteger(pagination.default_page_size)
        ? pagination.default_page_size
        : DEFAULT_PAGE_SIZE,
    ),
  );
  const defaultRowHeight = isValidRowHeight(tableProfile.row_height)
    ? tableProfile.row_height
    : DEFAULT_ROW_HEIGHT;

  for (const key of Object.keys(input)) {
    if (!TABLE_FIELDS.includes(key)) {
      errors.push(
        issue('UNKNOWN_FIELD', `$.${key}`, 'is not part of TableSpec'),
      );
    }
  }

  let title;
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') {
      errors.push(issue('INVALID_TYPE', '$.title', 'must be a string'));
    } else {
      const trimmed = input.title.trim();
      if (trimmed === '') {
        errors.push(issue('INVALID_CONTENT', '$.title', 'must not be blank'));
      } else if (trimmed.length > MAX_TITLE_LENGTH) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            '$.title',
            `must be at most ${MAX_TITLE_LENGTH} characters`,
          ),
        );
      } else if (CONTROL_CHAR_RE.test(trimmed)) {
        errors.push(
          issue('INVALID_CONTENT', '$.title', 'must not contain control characters'),
        );
      } else {
        title = trimmed;
      }
    }
  }

  let pageSize = defaultPageSize;
  if (input.page_size !== undefined) {
    if (typeof input.page_size !== 'number' || !Number.isInteger(input.page_size)) {
      errors.push(issue('INVALID_TYPE', '$.page_size', 'must be an integer'));
    } else if (input.page_size < MIN_PAGE_SIZE || input.page_size > maxPageSize) {
      errors.push(
        issue(
          'INVALID_LENGTH',
          '$.page_size',
          `must be between ${MIN_PAGE_SIZE} and ${maxPageSize}`,
        ),
      );
    } else {
      pageSize = input.page_size;
    }
  }

  let rowHeight = defaultRowHeight;
  if (input.row_height !== undefined) {
    if (!isValidRowHeight(input.row_height)) {
      errors.push(
        issue(
          'INVALID_ROW_HEIGHT',
          '$.row_height',
          `must be one of ${TABLE_ROW_HEIGHTS.join(', ')}, legacy alias medium, or a 32px..124px height`,
        ),
      );
    } else {
      rowHeight = input.row_height;
    }
  }

  let rowMaxHeight;
  if (input.row_max_height !== undefined) {
    const validFormat =
      typeof input.row_max_height === 'string' &&
      ROW_MAX_HEIGHT_RE.test(input.row_max_height);
    if (!validFormat) {
      errors.push(
        issue(
          'INVALID_ROW_MAX_HEIGHT',
          '$.row_max_height',
          ROW_HEIGHT_PX_ERROR,
        ),
      );
    } else if (rowHeight !== 'auto') {
      errors.push(
        issue(
          'INVALID_ROW_MAX_HEIGHT',
          '$.row_max_height',
          'row_max_height is only valid with row_height auto',
        ),
      );
    } else {
      rowMaxHeight = input.row_max_height;
    }
  }

  let freezeFirstColumn;
  if (input.freeze_first_column !== undefined) {
    if (typeof input.freeze_first_column !== 'boolean') {
      errors.push(
        issue(
          'INVALID_TYPE',
          '$.freeze_first_column',
          'must be a boolean',
        ),
      );
    } else {
      freezeFirstColumn = input.freeze_first_column;
    }
  }

  let mode = DEFAULT_MODE;
  if (input.mode !== undefined) {
    if (typeof input.mode !== 'string' || !TABLE_MODES.includes(input.mode)) {
      errors.push(
        issue('INVALID_MODE', '$.mode', `must be one of ${TABLE_MODES.join(', ')}`),
      );
    } else {
      mode = input.mode;
    }
  }

  let wideImage;
  if (input.wide_image !== undefined) {
    const normalized = validateWideImage(errors, input.wide_image);
    if (normalized && typeof normalized.img_key === 'string') {
      wideImage = normalized;
    }
  }

  // Columns
  const normalizedColumns = [];
  const columnDefs = [];
  const seenNames = new Set();
  if (!Array.isArray(input.columns)) {
    errors.push(issue('INVALID_TYPE', '$.columns', 'must be an array'));
  } else if (input.columns.length === 0) {
    errors.push(
      issue('INVALID_LENGTH', '$.columns', 'must contain at least one column'),
    );
  } else {
    for (let index = 0; index < input.columns.length; index += 1) {
      const path = `$.columns[${index}]`;
      if (!Object.prototype.hasOwnProperty.call(input.columns, index)) {
        errors.push(
          issue('SPARSE_ARRAY', path, 'sparse array holes are not allowed'),
        );
        continue;
      }
      const column = input.columns[index];
      if (!isPlainObject(column)) {
        errors.push(issue('INVALID_TYPE', path, 'must be an object'));
        continue;
      }
      for (const key of Object.keys(column)) {
        if (!COLUMN_FIELDS.includes(key)) {
          errors.push(
            issue('UNKNOWN_FIELD', `${path}.${key}`, 'is not part of a table column'),
          );
        }
      }

      let name;
      if (!('name' in column)) {
        errors.push(issue('MISSING_FIELD', `${path}.name`, 'is required'));
      } else if (typeof column.name !== 'string') {
        errors.push(issue('INVALID_TYPE', `${path}.name`, 'must be a string'));
      } else if (column.name.trim() === '') {
        errors.push(issue('INVALID_CONTENT', `${path}.name`, 'must not be blank'));
      } else if (column.name.trim() !== column.name) {
        errors.push(
          issue('INVALID_CONTENT', `${path}.name`, 'must not have surrounding spaces'),
        );
      } else if (column.name.length > MAX_COLUMN_NAME_LENGTH) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            `${path}.name`,
            `must be at most ${MAX_COLUMN_NAME_LENGTH} characters`,
          ),
        );
      } else if (CONTROL_CHAR_RE.test(column.name)) {
        errors.push(
          issue('INVALID_CONTENT', `${path}.name`, 'must not contain control characters'),
        );
      } else if (seenNames.has(column.name)) {
        errors.push(
          issue(
            'DUPLICATE_COLUMN_NAME',
            `${path}.name`,
            `duplicate column name "${column.name}"`,
          ),
        );
      } else {
        seenNames.add(column.name);
        name = column.name;
      }

      let displayName;
      if (!('display_name' in column)) {
        errors.push(issue('MISSING_FIELD', `${path}.display_name`, 'is required'));
      } else if (typeof column.display_name !== 'string') {
        errors.push(issue('INVALID_TYPE', `${path}.display_name`, 'must be a string'));
      } else {
        const trimmed = column.display_name.trim();
        if (trimmed === '') {
          errors.push(
            issue('INVALID_CONTENT', `${path}.display_name`, 'must not be blank'),
          );
        } else if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
          errors.push(
            issue(
              'INVALID_LENGTH',
              `${path}.display_name`,
              `must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
            ),
          );
        } else if (CONTROL_CHAR_RE.test(trimmed)) {
          errors.push(
            issue(
              'INVALID_CONTENT',
              `${path}.display_name`,
              'must not contain control characters',
            ),
          );
        } else {
          displayName = trimmed;
        }
      }

      let dataType = DEFAULT_DATA_TYPE;
      if (column.data_type !== undefined) {
        if (
          typeof column.data_type !== 'string' ||
          !TABLE_DATA_TYPES.includes(column.data_type)
        ) {
          errors.push(
            issue(
              'INVALID_DATA_TYPE',
              `${path}.data_type`,
              `must be one of ${TABLE_DATA_TYPES.join(', ')}`,
            ),
          );
        } else {
          dataType = column.data_type;
        }
      }

      let width;
      if (column.width !== undefined) {
        if (typeof column.width !== 'string') {
          errors.push(issue('INVALID_TYPE', `${path}.width`, 'must be a string'));
        } else {
          const trimmed = column.width.trim();
          if (trimmed === '') {
            errors.push(issue('INVALID_CONTENT', `${path}.width`, 'must not be blank'));
          } else if (trimmed.length > MAX_COLUMN_WIDTH_LENGTH) {
            errors.push(
              issue(
                'INVALID_LENGTH',
                `${path}.width`,
                `must be at most ${MAX_COLUMN_WIDTH_LENGTH} characters`,
              ),
            );
          } else if (CONTROL_CHAR_RE.test(trimmed)) {
            errors.push(
              issue(
                'INVALID_CONTENT',
                `${path}.width`,
                'must not contain control characters',
              ),
            );
          } else {
            width = trimmed;
          }
        }
      }

      let horizontalAlign;
      if (column.horizontal_align !== undefined) {
        if (
          typeof column.horizontal_align !== 'string' ||
          !TABLE_ALIGNMENTS.includes(column.horizontal_align)
        ) {
          errors.push(
            issue(
              'INVALID_ALIGNMENT',
              `${path}.horizontal_align`,
              `must be one of ${TABLE_ALIGNMENTS.join(', ')}`,
            ),
          );
        } else {
          horizontalAlign = column.horizontal_align;
        }
      }

      if (name !== undefined) {
        columnDefs.push({ name, data_type: dataType });
      }
      if (name !== undefined && displayName !== undefined) {
        const normalized = {
          name,
          display_name: displayName,
          data_type: dataType,
        };
        if (width !== undefined) normalized.width = width;
        if (horizontalAlign !== undefined) {
          normalized.horizontal_align = horizontalAlign;
        }
        normalizedColumns.push(normalized);
      }
    }
  }

  // Rows
  const normalizedRows = [];
  const knownNames = new Set(columnDefs.map((column) => column.name));
  if (!Array.isArray(input.rows)) {
    errors.push(issue('INVALID_TYPE', '$.rows', 'must be an array'));
  } else {
    for (let rowIndex = 0; rowIndex < input.rows.length; rowIndex += 1) {
      const rowPath = `$.rows[${rowIndex}]`;
      if (!Object.prototype.hasOwnProperty.call(input.rows, rowIndex)) {
        errors.push(
          issue('SPARSE_ARRAY', rowPath, 'sparse array holes are not allowed'),
        );
        continue;
      }
      const row = input.rows[rowIndex];
      if (!isPlainObject(row)) {
        errors.push(issue('INVALID_TYPE', rowPath, 'must be an object'));
        continue;
      }
      for (const key of Object.keys(row)) {
        if (!knownNames.has(key)) {
          errors.push(
            issue(
              'UNKNOWN_FIELD',
              `${rowPath}.${key}`,
              `is not a column name in TableSpec.columns`,
            ),
          );
        }
      }
      const normalizedRow = {};
      for (const column of columnDefs) {
        const cellPath = `${rowPath}.${column.name}`;
        if (!(column.name in row)) {
          errors.push(issue('MISSING_FIELD', cellPath, 'is required'));
          continue;
        }
        const normalizedCell = validateCell(
          errors,
          row[column.name],
          column.data_type,
          cellPath,
        );
        if (normalizedCell !== null) {
          normalizedRow[column.name] = normalizedCell;
        }
      }
      normalizedRows.push(normalizedRow);
    }
  }

  if (errors.length > 0) {
    errors.sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.code.localeCompare(right.code),
    );
    return { ok: false, errors, table: null };
  }

  const table = {
    columns: normalizedColumns,
    rows: normalizedRows,
    page_size: pageSize,
    row_height: rowHeight,
    mode,
  };
  if (rowHeight === 'auto' && rowMaxHeight !== undefined) {
    table.row_max_height = rowMaxHeight;
  }
  if (freezeFirstColumn !== undefined) {
    table.freeze_first_column = freezeFirstColumn;
  }
  if (title !== undefined) table.title = title;
  if (wideImage !== undefined) table.wide_image = wideImage;
  return { ok: true, errors: [], table };
}

/**
 * @param {unknown} input
 * @param {{profile?: object}} [options]
 * @returns {object} normalized TableSpec
 * @throws {TableSpecError}
 */
export function assertValidTableSpec(input, options) {
  const result = validateTableSpec(input, options);
  if (!result.ok) throw new TableSpecError(result.errors);
  return result.table;
}

/**
 * @param {unknown} input
 * @param {{profile?: object}} [options]
 * @returns {object} normalized TableSpec
 */
export function normalizeTableSpec(input, options) {
  return assertValidTableSpec(input, options);
}

function cellToPlainText(column, value) {
  if (column.data_type === 'options') {
    const pills = Array.isArray(value) ? value : [value];
    return pills.map((pill) => String(pill?.text ?? '')).join(' / ');
  }
  return String(value ?? '');
}

function isAsciiMarkdownPunctuation(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function unescapeMarkdownDestination(raw) {
  let result = '';
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (
      ch === '\\' &&
      index + 1 < raw.length &&
      isAsciiMarkdownPunctuation(raw[index + 1])
    ) {
      result += raw[index + 1];
      index += 1;
    } else {
      result += ch;
    }
  }
  return result;
}

function countMarkdownBacktickRun(text, index) {
  let runLength = 1;
  while (index + runLength < text.length && text[index + runLength] === '`') {
    runLength += 1;
  }
  return runLength;
}

/**
 * Find the closing backtick run of a code span starting at `index`, matching
 * the opening run length exactly per CommonMark. Returns the index just past
 * the closing run, or -1 when the backtick run is unmatched (literal).
 */
function findMarkdownCodeSpanEnd(text, index, runLength = countMarkdownBacktickRun(text, index)) {
  let search = index + runLength;
  while (search < text.length) {
    if (text[search] !== '`') {
      search += 1;
      continue;
    }
    let closeRun = 1;
    while (search + closeRun < text.length && text[search + closeRun] === '`') {
      closeRun += 1;
    }
    if (closeRun === runLength) return search + closeRun;
    search += closeRun;
  }
  return -1;
}

/**
 * Single-pass O(n) bracket-pairing index for link labels. Handles CommonMark
 * backslash escapes, nested brackets and backtick code spans (whose contents
 * are literal), and maps each opening `[` to its matching closing `]`.
 * Building the index once avoids rescanning the remaining string for every
 * unmatched `[` (which made long `'['.repeat(n)` input quadratic).
 */
function buildMarkdownLabelIndex(text) {
  const matches = new Map();
  const stack = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      index += 1;
      continue;
    }
    if (ch === '`') {
      const runLength = countMarkdownBacktickRun(text, index);
      const codeEnd = findMarkdownCodeSpanEnd(text, index, runLength);
      if (codeEnd !== -1) index = codeEnd - 1;
      else index += runLength - 1;
      continue;
    }
    if (ch === '[') {
      stack.push(index);
      continue;
    }
    if (ch === ']') {
      const open = stack.pop();
      if (open !== undefined) matches.set(open, index);
    }
  }
  return matches;
}

function skipMarkdownLinkWhitespace(text, index) {
  let cursor = index;
  while (
    cursor < text.length &&
    (text[cursor] === ' ' ||
      text[cursor] === '\t' ||
      text[cursor] === '\n' ||
      text[cursor] === '\r')
  ) {
    cursor += 1;
  }
  return cursor;
}

function parseMarkdownLinkTail(text, index) {
  let cursor = skipMarkdownLinkWhitespace(text, index);
  if (cursor >= text.length) return null;
  if (text[cursor] === ')') return cursor + 1;
  const opener = text[cursor];
  if (opener !== '"' && opener !== "'" && opener !== '(') return null;
  const closer = opener === '(' ? ')' : opener;
  let scan = cursor + 1;
  let closed = false;
  while (scan < text.length) {
    const ch = text[scan];
    if (
      ch === '\\' &&
      scan + 1 < text.length &&
      isAsciiMarkdownPunctuation(text[scan + 1])
    ) {
      scan += 2;
      continue;
    }
    if (ch === closer) {
      closed = true;
      scan += 1;
      break;
    }
    scan += 1;
  }
  if (!closed) return null;
  cursor = skipMarkdownLinkWhitespace(text, scan);
  return cursor < text.length && text[cursor] === ')' ? cursor + 1 : null;
}

function parseAngleMarkdownDestination(text, start) {
  let content = '';
  for (let index = start + 1; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      content += ch + text[index + 1];
      index += 1;
      continue;
    }
    if (ch === '>') {
      const tail = parseMarkdownLinkTail(text, index + 1);
      if (tail === null) return null;
      return {
        rawDestination: content,
        destination: unescapeMarkdownDestination(content),
        end: tail,
      };
    }
    if (ch === '<' || ch === '\n' || ch === '\r') return null;
    content += ch;
  }
  return null;
}

function parseBareMarkdownDestinationFallback(text, start) {
  let depth = 1;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      if (isAsciiMarkdownPunctuation(text[index + 1])) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const rawDestination = text.slice(start, index);
        return {
          rawDestination,
          destination: unescapeMarkdownDestination(rawDestination),
          end: index + 1,
        };
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  return null;
}

function parseMarkdownLinkDestination(text, start) {
  if (text[start] === '<') {
    const angle = parseAngleMarkdownDestination(text, start);
    if (angle !== null) return angle;
    // Fail closed: malformed angle destinations fall through to bare scan so
    // a closing `)` still lets the http(s) allowlist reject the raw URL.
  }
  let depth = 1;
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '\\' && index + 1 < text.length) {
      const next = text[index + 1];
      if (isAsciiMarkdownPunctuation(next)) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const rawDestination = text.slice(start, index);
        return {
          rawDestination,
          destination: unescapeMarkdownDestination(rawDestination),
          end: index + 1,
        };
      }
      index += 1;
      continue;
    }
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r'
    ) {
      if (depth === 1) {
        const rawDestination = text.slice(start, index);
        const tail = parseMarkdownLinkTail(text, index);
        if (tail !== null) {
          return {
            rawDestination,
            destination: unescapeMarkdownDestination(rawDestination),
            end: tail,
          };
        }
      }
      // Not a valid CommonMark title tail (or whitespace inside balanced
      // destination parens): fail closed by consuming through the matching
      // `)` so the strict URL allowlist rejects the raw body.
      return parseBareMarkdownDestinationFallback(text, start);
    }
    index += 1;
  }
  return null;
}

function parseMarkdownLinkAt(text, openIndex, labelIndex) {
  if (text[openIndex] !== '[') return null;
  const labelClose = labelIndex.get(openIndex);
  if (labelClose === undefined) return null;
  if (text[labelClose + 1] !== '(') return null;
  const destination = parseMarkdownLinkDestination(text, labelClose + 2);
  if (destination === null) return null;
  return {
    start: openIndex,
    labelEnd: labelClose,
    end: destination.end,
    label: text.slice(openIndex + 1, labelClose),
    rawDestination: destination.rawDestination,
    destination: destination.destination,
  };
}

const UNSAFE_URL_RE = /[\s()[\]<>`\\]/;

function isSafeHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (
    value.trim() === '' ||
    value.trim() !== value ||
    value.length > 2000 ||
    UNSAFE_URL_RE.test(value) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)
  ) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Recursively sanitize every `[label](destination)` link span in a string,
 * outer links first. CommonMark label escaping/nesting and destination
 * backslash escapes, `<...>` wrappers and balanced parentheses are parsed so
 * nested labels (`[foo [bar]]`), image-wrapped links and escaped brackets or
 * parentheses cannot hide a non-http(s) destination.
 */
/**
 * Escape a rejected/unsupported link label, then sanitize any link or image
 * syntax newly exposed by `escapeMarkdownText` stripping code-span backticks
 * (e.g. `` [see `[x](javascript:bad)` more](javascript:outer) ``). Iterates to
 * a fixed point so layered code spans cannot leave active unsafe markdown.
 */
function escapeRejectedLinkLabel(
  label,
  column,
  rowIndex,
  warnings,
  linksSupported,
) {
  let value = String(label ?? '');
  for (let pass = 0; pass < 8; pass += 1) {
    const escaped = escapeMarkdownText(value);
    const next = sanitizeMarkdownLinks(
      escaped,
      column,
      rowIndex,
      warnings,
      linksSupported,
    );
    if (next === value) return next;
    value = next;
  }
  return value;
}

function sanitizeMarkdownLinks(text, column, rowIndex, warnings, linksSupported) {
  if (!text.includes('[')) return text;
  const labelIndex = buildMarkdownLabelIndex(text);
  let result = '';
  let cursor = 0;
  let search = 0;
  while (search < text.length) {
    const ch = text[search];
    if (ch === '\\' && search + 1 < text.length) {
      search += 2;
      continue;
    }
    if (ch === '`') {
      const runLength = countMarkdownBacktickRun(text, search);
      const codeEnd = findMarkdownCodeSpanEnd(text, search, runLength);
      if (codeEnd !== -1) {
        search = codeEnd;
        continue;
      }
      search += runLength;
      continue;
    }
    if (ch !== '[') {
      search += 1;
      continue;
    }
    const match = parseMarkdownLinkAt(text, search, labelIndex);
    if (match === null) {
      search += 1;
      continue;
    }
    result += text.slice(cursor, match.start);
    const sanitizedLabel = sanitizeMarkdownLinks(
      match.label,
      column,
      rowIndex,
      warnings,
      linksSupported,
    );
    if (!linksSupported) {
      result += escapeRejectedLinkLabel(
        sanitizedLabel,
        column,
        rowIndex,
        warnings,
        linksSupported,
      );
    } else if (!isSafeHttpUrl(match.destination)) {
      if (Array.isArray(warnings)) {
        warnings.push({
          code: 'UNSAFE_CELL_LINK_REJECTED',
          message: `Rejected unsafe URL scheme in table cell "${match.rawDestination.slice(0, 64)}"`,
          suggestion: 'Use an http:// or https:// URL in table cell links.',
          cell_path: `$.rows[${rowIndex}].${column.name}`,
        });
      }
      // Escape the label so raw markdown/HTML never reaches the rendered cell.
      result += escapeRejectedLinkLabel(
        sanitizedLabel,
        column,
        rowIndex,
        warnings,
        linksSupported,
      );
    } else {
      const labelSegment =
        sanitizedLabel === match.label
          ? text.slice(match.start, match.labelEnd + 1)
          : `[${sanitizedLabel}]`;
      result += labelSegment + text.slice(match.labelEnd + 1, match.end);
    }
    cursor = match.end;
    search = match.end;
  }
  result += text.slice(cursor);
  return result;
}

/**
 * Resolve a markdown-typed cell value by scanning EVERY `[label](url)` span
 * in the cell (not only a full-cell match), then deciding the scheme via the
 * http(s) allowlist. Safe links stay byte-identical; unsafe/unsupported links
 * render label-only (escaped) and push a structured warning onto the caller's
 * sink. Text surrounding embedded links is preserved.
 */
export function resolveMarkdownCell(value, column, rowIndex, warnings, profile) {
  const text = String(value ?? '');
  const linksSupported = !(profile && profile.markdown_cell_links_supported === false);
  return sanitizeMarkdownLinks(text, column, rowIndex, warnings, linksSupported);
}

const PERCENT_WIDTH_RE = /^(\d{1,3})%$/;

/**
 * Maximum visual width for a column: max of the display name width and
 * every cell's plain text width, at least 1.
 */
function maxVisualWidthForColumn(column, rows) {
  let max = Math.max(1, measureVisualWidth(column.display_name));
  for (const row of rows) {
    const text = cellToPlainText(column, row[column.name]);
    const width = measureVisualWidth(text);
    if (width > max) max = width;
  }
  return Math.max(1, max);
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * UX-009 default `px_scroll` width strategy: map each auto column's visual
 * content width linearly into the profile's `column_px_bounds` (default
 * 100px..260px). Short columns get the minimum, long columns cap at the
 * maximum so 2-column short tables fit the viewport and 3+ column tables
 * scroll horizontally through the native table scroll container.
 *
 * @param {object} column
 * @param {object[]} rows
 * @param {{min: number, max: number}} bounds
 * @returns {string}
 */
function resolvePxWidth(column, rows, bounds) {
  const min = clampNumber(bounds.min, 80, 600);
  const max = Math.max(min, clampNumber(bounds.max, 80, 600));
  const visualWidth = maxVisualWidthForColumn(column, rows);
  const ratio = clampNumber(visualWidth / WIDTH_WEIGHT_VISUAL_CAP, 0, 1);
  const px = Math.round(min + ratio * (max - min));
  return `${px}px`;
}

/**
 * Resolve column width strings according to the active profile's
 * `table.width_strategy`:
 *   - `px_scroll` (default): auto columns map to `${px}px` within
 *     `column_px_bounds`; explicit `width` strings are preserved verbatim.
 *   - `percent_fit` (UX-008): damped percentage widths fitting one viewport.
 *   - `auto`: auto columns stay unspecified (undefined), explicit preserved.
 *
 * Explicit column `width` values are always returned byte-for-byte.
 *
 * @param {object} spec normalized TableSpec
 * @param {object} [profile] ImCapabilityProfile (defaults to feishu_card_v2)
 * @returns {(string|undefined)[]} width string per column index
 */
export function resolveColumnWidths(spec, profile = FEISHU_CARD_V2_PROFILE) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const columns = spec.columns;
  const rows = spec.rows;
  const strategy = tableProfile.width_strategy;
  if (strategy === 'auto') {
    return columns.map((column) => column.width);
  }
  if (strategy === 'px_scroll') {
    const bounds = tableProfile.column_px_bounds;
    return columns.map((column) =>
      column.width !== undefined
        ? column.width
        : resolvePxWidth(column, rows, bounds),
    );
  }
  return resolvePercentColumnWidths(columns, rows);
}

/**
 * UX-008 damped percentage column widths (`width_strategy: "percent_fit"`).
 * Explicit `width` strings are always returned verbatim (non-percentage
 * values such as `120px`, explicit percentages, and overflow are preserved
 * byte-for-byte). Valid explicit percentages (1..100) reserve budget capped
 * at 99%; auto columns receive the remaining budget
 * `B = max(A, 100 - min(99, E))` where `A` is the auto column count and `E`
 * the sum of valid explicit percentages.
 *
 * Auto columns are weighted non-linearly by
 * `min(max(1, maxVisualWidth), 48) ^ 0.65` (empty/zero/negative widths resolve
 * to weight 1) and nominally bounded by total table column count `N`
 * (`1:[100,100]`, `2:[20,80]`, `3:[16,58]`, `4:[14,55]`, `5:[12,52]`,
 * `N>5:[1,100]`). Mixed explicit/auto budgets close through effective bounds
 * `floorEff = min(F_N, B/A)` and `capEff = max(C_N, B/A)`, splitting `B/A`
 * equally when the nominal bounds are infeasible (tight budget or forced
 * over-cap). Nominal allocations use bounded proportional water-filling
 * `share_i = clamp(lambda * weight_i, floorEff, capEff)` with `sum(share_i) =
 * B`, followed by deterministic largest-remainder integer rounding
 * (remainder descending, column index ascending). Final auto percentages are
 * integers `1..100` summing strictly to `B`; output order matches columns.
 */
function resolvePercentColumnWidths(columns, rows) {
  const autoIndexes = [];
  let explicitPercentSum = 0;
  for (let index = 0; index < columns.length; index += 1) {
    const width = columns[index].width;
    if (width === undefined) {
      autoIndexes.push(index);
      continue;
    }
    const match = PERCENT_WIDTH_RE.exec(width);
    if (match) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isInteger(value) && value >= 1 && value <= 100) {
        explicitPercentSum += value;
      }
    }
  }
  if (autoIndexes.length === 0) {
    return columns.map((column) => column.width);
  }
  const totalColumns = columns.length;
  const autoCount = autoIndexes.length;
  const reservedPercent = Math.min(99, explicitPercentSum);
  const budget = Math.max(autoCount, 100 - reservedPercent);

  const nominalBounds = (() => {
    switch (totalColumns) {
      case 1:
        return [100, 100];
      case 2:
        return [20, 80];
      case 3:
        return [16, 58];
      case 4:
        return [14, 55];
      case 5:
        return [12, 52];
      default:
        return [1, 100];
    }
  })();
  const [nominalFloor, nominalCap] = nominalBounds;
  const floorEff = Math.min(nominalFloor, budget / autoCount);
  const capEff = Math.max(nominalCap, budget / autoCount);

  const weights = autoIndexes.map((index) => {
    const raw = maxVisualWidthForColumn(columns[index], rows);
    const effectiveWidth = Number.isFinite(raw) ? Math.max(1, raw) : 1;
    const clampedWidth = Math.min(effectiveWidth, 48);
    return Math.pow(clampedWidth, 0.65);
  });

  let shares;
  if (budget < nominalFloor * autoCount || budget > nominalCap * autoCount) {
    shares = weights.map(() => budget / autoCount);
  } else if (budget === floorEff * autoCount) {
    shares = weights.map(() => floorEff);
  } else if (budget === capEff * autoCount) {
    shares = weights.map(() => capEff);
  } else {
    const clampShare = (value) => Math.min(capEff, Math.max(floorEff, value));
    const totalAt = (lambda) =>
      weights.reduce((sum, weight) => sum + clampShare(lambda * weight), 0);
    let low = 0;
    let high = 100;
    for (let iteration = 0; iteration < 100; iteration += 1) {
      const mid = (low + high) / 2;
      if (totalAt(mid) < budget) low = mid;
      else high = mid;
    }
    const lambda = (low + high) / 2;
    shares = weights.map((weight) => clampShare(lambda * weight));
    const residual = budget - shares.reduce((sum, share) => sum + share, 0);
    if (residual !== 0) {
      const interiorIndex = shares.findIndex(
        (share) => share > floorEff && share < capEff,
      );
      if (interiorIndex !== -1) shares[interiorIndex] += residual;
    }
  }

  const base = shares.map((share) => Math.floor(share));
  const remainders = shares.map((share, index) => share - base[index]);
  let deficit = budget - base.reduce((sum, value) => sum + value, 0);
  if (deficit > 0) {
    const order = base
      .map((_, index) => ({ index, remainder: remainders[index] }))
      .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (let k = 0; k < deficit && k < order.length; k += 1) {
      base[order[k].index] += 1;
    }
  } else if (deficit < 0) {
    const order = base
      .map((_, index) => ({ index, remainder: remainders[index] }))
      .sort((a, b) => a.remainder - b.remainder || b.index - a.index);
    for (let k = 0; k < -deficit && k < order.length; k += 1) {
      if (base[order[k].index] > 1) base[order[k].index] -= 1;
    }
  }
  const pcts = base.map((value) => Math.min(100, Math.max(1, value)));
  return columns.map((column, index) => {
    const autoIndex = autoIndexes.indexOf(index);
    if (autoIndex === -1) return column.width;
    return `${pcts[autoIndex]}%`;
  });
}

function resolveTableIndex(options) {
  if (Number.isInteger(options?.table_index) && options.table_index >= 0) {
    return options.table_index;
  }
  if (Number.isInteger(options?.tableIndex) && options.tableIndex >= 0) {
    return options.tableIndex;
  }
  return 0;
}

function containsCodeFence(spec) {
  for (const row of spec.rows) {
    for (const column of spec.columns) {
      const text = cellToPlainText(column, row[column.name]);
      if (typeof text === 'string' && text.includes('```')) return true;
    }
  }
  return false;
}

function exceedsHardLimits(spec, tableProfile, options = {}) {
  const limits = tableProfile.hard_limits;
  if (spec.columns.length > limits.max_columns) return true;
  if (spec.rows.length > limits.max_rows) return true;
  const tableIndex = resolveTableIndex(options);
  if (tableIndex + 1 > limits.max_tables_per_card) return true;
  if (limits.disallow_code_fence && containsCodeFence(spec)) return true;
  return false;
}

function resolveNormalizedMode(spec, profile, options = {}) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const tableProfile = resolveTableProfile(activeProfile);

  if (spec.mode === 'kv_cards') return 'kv_cards';
  if (spec.mode === 'wide_fallback') return 'wide_fallback';
  if (!tableProfile.native_table_supported) return 'kv_cards';
  if (exceedsHardLimits(spec, tableProfile, options)) return 'kv_cards';
  return 'native_table';
}

/**
 * Resolve the adaptive layout mode for a TableSpec (UX-009).
 *
 * `auto` resolves to `native_table` by default. It degrades to `kv_cards`
 * only when the active profile sets `table.native_table_supported: false` or
 * a hard limit is exceeded (`max_columns`, `max_rows`, `max_tables_per_card`,
 * or a code fence when `disallow_code_fence`). Explicit `kv_cards` /
 * `wide_fallback` modes are honored; explicit `native_table` still respects
 * profile support and hard limits.
 *
 * @param {object} tableSpec TableSpec (raw or normalized)
 * @param {object} [profile] ImCapabilityProfile
 * @param {{table_index?: number, tableIndex?: number}} [options]
 * @returns {'native_table' | 'kv_cards' | 'wide_fallback'}
 */
export function resolveTableLayoutMode(tableSpec, profile, options = {}) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const spec = normalizeTableSpec(tableSpec, { profile: activeProfile });
  return resolveNormalizedMode(spec, activeProfile, options);
}

/**
 * Resolve whether the first column should be frozen for a table.
 * Profile-disabled freeze always resolves false; an explicit TableSpec
 * boolean overrides the auto heuristic; otherwise freeze when the column
 * count reaches `table.freeze_first_column.auto_min_columns` (default 3).
 *
 * @param {object} spec normalized TableSpec
 * @param {object} [profile] ImCapabilityProfile
 * @returns {boolean}
 */
export function resolveFreezeFirstColumn(spec, profile = FEISHU_CARD_V2_PROFILE) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const freeze = tableProfile.freeze_first_column;
  if (!freeze.supported) return false;
  if (typeof spec.freeze_first_column === 'boolean') {
    return spec.freeze_first_column;
  }
  return spec.columns.length >= freeze.auto_min_columns;
}

function stripBackticks(value) {
  return String(value ?? '').replace(/`/g, '');
}

function titleElement(spec) {
  return spec.title
    ? { tag: 'markdown', content: `**${spec.title}**` }
    : null;
}

function buildKvRowElement(spec, row, index) {
  const [first, ...rest] = spec.columns;
  // R2 P2-3 (AC-13 regression): ordinary text cells keep their raw bytes —
  // only rejected markdown links were already escaped by resolveMarkdownCell
  // before the resolved rows reached this builder.
  const lines = [`**${index + 1}. ${cellToPlainText(first, row[first.name])}**`];
  for (const column of rest) {
    lines.push(
      `- **${column.display_name}**：${cellToPlainText(column, row[column.name])}`,
    );
  }
  return { tag: 'markdown', content: lines.join('\n') };
}

/**
 * Escape markdown/HTML special chars in a rejected link label so Feishu
 * renders it as plain text, not raw markdown or HTML. R2 P2-4: also
 * neutralizes single `*`/`_` emphasis and `~~` so a rejected label can
 * never re-enter Feishu's emphasis parser.
 */
function escapeMarkdownText(text) {
  return String(text ?? '')
    .replace(/\*\*/g, '')
    .replace(/(?<!\*)\*(?!\*)/g, '')
    .replace(/(?<!_)_(?!_)/g, '')
    .replace(/~~/g, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '');
}

function buildKvRowElements(spec) {
  const elements = [];
  spec.rows.forEach((row, index) => {
    if (index > 0) elements.push({ tag: 'hr' });
    elements.push(buildKvRowElement(spec, row, index));
  });
  return elements;
}

function isRichTextColumn(column) {
  return column.data_type === 'markdown' || column.data_type === 'lark_md';
}

function resolveCellForOutput(column, cell, rowIndex, warnings, profile, tableProfile) {
  if (column.data_type === 'options') {
    return cell;
  }
  if (isRichTextColumn(column)) {
    if (tableProfile.cell_rich_text === 'plain_text') {
      return stripBackticks(cell);
    }
    return resolveMarkdownCell(cell, column, rowIndex, warnings, profile);
  }
  if (tableProfile.cell_rich_text === 'plain_text' && typeof cell === 'string') {
    return stripBackticks(cell);
  }
  return cell;
}

function emittedDataType(column, tableProfile) {
  if (tableProfile.cell_rich_text === 'plain_text' && isRichTextColumn(column)) {
    return 'text';
  }
  return column.data_type;
}

function buildNativeTableElement(
  spec,
  { profile, warnings, tableIndex = 0, headerLines } = {},
) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const resolvedWidths = resolveColumnWidths(spec, activeProfile);
  const columns = spec.columns.map((column, index) => {
    const entry = {
      name: column.name,
      display_name: column.display_name,
      data_type: emittedDataType(column, tableProfile),
    };
    const width = resolvedWidths[index];
    if (width !== undefined) entry.width = width;
    if (column.horizontal_align !== undefined) {
      entry.horizontal_align = column.horizontal_align;
    }
    return entry;
  });
  const rows = spec.rows.map((row, rowIndex) => {
    const output = {};
    for (const column of spec.columns) {
      const cell = row[column.name];
      const resolved = resolveCellForOutput(
        column,
        cell,
        rowIndex,
        warnings,
        activeProfile,
        tableProfile,
      );
      output[column.name] =
        column.data_type === 'options'
          ? resolved.map((pill) => ({ text: pill.text, color: pill.color }))
          : resolved;
    }
    return output;
  });

  const pagination = tableProfile.pagination;
  const maxPageSize = Math.max(
    MIN_PAGE_SIZE,
    Number.isInteger(pagination.max_page_size) ? pagination.max_page_size : MAX_PAGE_SIZE,
  );
  let pageSize = clampNumber(
    Number.isInteger(spec.page_size) ? spec.page_size : pagination.default_page_size,
    MIN_PAGE_SIZE,
    maxPageSize,
  );
  if (pagination.supported === false) {
    // Without IM pagination, show as many rows per page as the format allows.
    pageSize = maxPageSize;
  }

  const headerLineCount =
    Number.isInteger(headerLines) && headerLines >= 1
      ? headerLines
      : tableProfile.header_lines;

  const table = {
    tag: 'table',
    page_size: pageSize,
    row_height: normalizeFeishuRowHeight(spec.row_height),
    freeze_first_column: resolveFreezeFirstColumn(spec, activeProfile),
    header_style: {
      text_align: 'left',
      text_size: 'normal',
      background_style: 'grey',
      bold: true,
      lines: headerLineCount,
    },
    columns,
    rows,
  };
  const effectiveRowMaxHeight =
    spec.row_max_height !== undefined
      ? spec.row_max_height
      : tableProfile.row_max_height;
  if (spec.row_height === 'auto' && effectiveRowMaxHeight !== null && effectiveRowMaxHeight !== undefined) {
    table.row_max_height = effectiveRowMaxHeight;
  }
  return table;
}

/**
 * Render a TableSpec into Card 2.0 body elements using the resolved layout.
 *
 * @param {object} tableSpec TableSpec (raw or normalized)
 * @param {{profile?: object, warnings?: object[], table_index?: number, tableIndex?: number, header_lines?: number, force_kv_cards?: boolean}} [options]
 * @returns {object[]} Card 2.0 elements
 */
export function renderTableElements(
  tableSpec,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    warnings,
    table_index: tableIndexOption,
    tableIndex: tableIndexCamel,
    header_lines: headerLines,
    force_kv_cards: forceKvCards,
  } = {},
) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const spec = normalizeTableSpec(tableSpec, { profile: activeProfile });
  const tableIndex = resolveTableIndex({
    table_index: tableIndexOption,
    tableIndex: tableIndexCamel,
  });
  const mode =
    forceKvCards === true
      ? 'kv_cards'
      : resolveNormalizedMode(spec, activeProfile, {
          table_index: tableIndex,
        });
  const elements = [];
  const title = titleElement(spec);
  if (title) elements.push(title);

  if (mode === 'native_table') {
    elements.push(
      buildNativeTableElement(spec, {
        profile: activeProfile,
        warnings,
        tableIndex,
        headerLines,
      }),
    );
    return elements;
  }

  const resolveRows = () =>
    spec.rows.map((row, rowIndex) => {
      const output = {};
      for (const column of spec.columns) {
        const cell = row[column.name];
        output[column.name] = resolveCellForOutput(
          column,
          cell,
          rowIndex,
          warnings,
          activeProfile,
          tableProfile,
        );
      }
      return output;
    });
  const resolvedSpec = { ...spec, rows: resolveRows() };

  if (mode === 'kv_cards') {
    elements.push(...buildKvRowElements(resolvedSpec));
    return elements;
  }

  if (spec.wide_image?.img_key) {
    elements.push(
      buildImageElement({
        img_key: spec.wide_image.img_key,
        alt: spec.wide_image.alt,
      }),
    );
    elements.push({
      tag: 'markdown',
      content: `共 ${spec.columns.length} 列 × ${spec.rows.length} 行，点击图片可全屏缩放查看`,
    });
    return elements;
  }

  const maxColumns = tableProfile.hard_limits.max_columns;
  const explicitWide = spec.mode === 'wide_fallback';
  const notice = explicitWide
    ? `⚠️ 表格共 ${spec.columns.length} 列，已按显式 \`wide_fallback\` 模式转为摘要视图`
    : spec.columns.length > maxColumns
      ? `⚠️ 表格共 ${spec.columns.length} 列（超过当前 IM 能力上限 ${maxColumns} 列），已自动转为移动友好分条摘要`
      : `⚠️ 表格共 ${spec.columns.length} 列，已转为移动友好分条摘要`;
  elements.push({
    tag: 'markdown',
    content: notice,
  });
  elements.push(...buildKvRowElements(resolvedSpec));
  return elements;
}

/**
 * Render a complete standalone Card 2.0 for one TableSpec.
 *
 * @param {object} tableSpec TableSpec (raw or normalized)
 * @param {{title?: string, subtitle?: string, header_template?: string}} [options]
 * @returns {object} Card 2.0 JSON
 */
export function renderTableCard(
  tableSpec,
  { title, subtitle, header_template: headerTemplate, profile, header_lines: headerLines } = {},
) {
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const spec = normalizeTableSpec(tableSpec, { profile: activeProfile });

  let headerTitle = spec.title ?? '数据表格';
  if (title !== undefined) {
    if (typeof title !== 'string') {
      throw new RangeError('renderTableCard title must be a string.');
    }
    if (CONTROL_CHAR_RE.test(title)) {
      throw new RangeError(
        'renderTableCard title must not contain control characters.',
      );
    }
    const trimmed = title.trim();
    if (trimmed.length > MAX_TITLE_LENGTH) {
      throw new RangeError(
        `renderTableCard title must be at most ${MAX_TITLE_LENGTH} characters.`,
      );
    }
    if (trimmed !== '') headerTitle = trimmed;
  }

  let template = 'blue';
  if (headerTemplate !== undefined) {
    if (
      typeof headerTemplate !== 'string' ||
      !HEADER_TEMPLATES.includes(headerTemplate)
    ) {
      throw new RangeError(
        `renderTableCard header_template must be one of ${HEADER_TEMPLATES.join(', ')}.`,
      );
    }
    template = headerTemplate;
  }

  const elements = [];
  if (subtitle !== undefined) {
    if (typeof subtitle !== 'string') {
      throw new RangeError('renderTableCard subtitle must be a string.');
    }
    if (CONTROL_CHAR_RE.test(subtitle)) {
      throw new RangeError(
        'renderTableCard subtitle must not contain control characters.',
      );
    }
    const trimmed = subtitle.trim();
    if (trimmed !== '') elements.push({ tag: 'markdown', content: trimmed });
  }
  elements.push(
    ...renderTableElements(spec, {
      profile: activeProfile,
      header_lines: headerLines,
    }),
  );

  return {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      template,
    },
    body: { elements },
  };
}
