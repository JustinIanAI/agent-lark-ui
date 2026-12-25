/**
 * Pure `TableSpec` schema, validation, and normalization.
 *
 * Separated from `src/table-card.mjs` so protocol modules (`src/hitl-protocol.mjs`)
 * can validate and normalize embedded tables without depending on Card 2.0
 * rendering logic.
 *
 * Pure functions only: no I/O, no credentials, no Card 2.0 rendering.
 */

import { FEISHU_CARD_V2_PROFILE, resolveTableProfile } from './im-capability.mjs';
import { checkString, isPlainObject, issue } from './internal/utils.mjs';

export const TABLE_MODES = Object.freeze(['auto', 'native_table', 'kv_cards', 'wide_fallback']);
export const TABLE_DATA_TYPES = Object.freeze(['text', 'lark_md', 'number', 'markdown', 'options']);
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
export const DEFAULT_PAGE_SIZE = DEFAULT_TABLE_PROFILE_DEFAULTS.pagination.default_page_size;
export const MIN_PAGE_SIZE = 1;
export const MAX_PAGE_SIZE = DEFAULT_TABLE_PROFILE_DEFAULTS.pagination.max_page_size;
export const DEFAULT_ROW_HEIGHT = 'auto';
export const DEFAULT_ROW_MAX_HEIGHT = DEFAULT_TABLE_PROFILE_DEFAULTS.row_max_height;
export const ROW_MAX_HEIGHT_RE = /^(?:3[2-9]|[4-9]\d|[1-9]\d{2})px$/;
export const ROW_HEIGHT_PX_ERROR = 'must match ^(?:3[2-9]|[4-9]\\d|[1-9]\\d{2})px$ (32px..999px)';

export function isValidRowHeight(value) {
  return (
    typeof value === 'string' &&
    (TABLE_ROW_HEIGHTS.includes(value) || value === 'medium' || ROW_HEIGHT_PX_RE.test(value))
  );
}

export function normalizeFeishuRowHeight(value) {
  return TABLE_ROW_HEIGHT_ALIASES[value] ?? value;
}

const DEFAULT_MODE = 'auto';
const DEFAULT_DATA_TYPE = 'lark_md';
const DEFAULT_OPTION_COLOR = 'blue';
export const MAX_TITLE_LENGTH = 200;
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
const COLUMN_FIELDS = Object.freeze(['name', 'display_name', 'data_type', 'width', 'horizontal_align']);
const PILL_FIELDS = Object.freeze(['text', 'color']);
const WIDE_IMAGE_FIELDS = Object.freeze(['img_key', 'alt']);

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const IMAGE_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;

export class TableSpecError extends Error {
  /**
   * @param {{code: string, path: string, message: string}[]} errors
   */
  constructor(errors) {
    super(`TableSpec validation failed: ${errors.map((entry) => `${entry.code}@${entry.path}`).join(', ')}`);
    this.name = 'TableSpecError';
    this.errors = errors;
  }
}

function validateWideImage(errors, value) {
  if (!isPlainObject(value, { allowNullPrototype: false })) {
    errors.push(issue('INVALID_TYPE', '$.wide_image', 'must be an object'));
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!WIDE_IMAGE_FIELDS.includes(key)) {
      errors.push(issue('UNKNOWN_FIELD', `$.wide_image.${key}`, 'is not part of TableSpec.wide_image'));
    }
  }
  const entry = {};
  if (!('img_key' in value)) {
    errors.push(issue('MISSING_FIELD', '$.wide_image.img_key', 'is required'));
  } else {
    const valid = checkString(errors, value.img_key, '$.wide_image.img_key', {
      max: MAX_IMAGE_KEY_LENGTH,
    });
    if (valid && (!IMAGE_KEY_RE.test(value.img_key) || value.img_key.includes('..'))) {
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
  if (!isPlainObject(value, { allowNullPrototype: false })) {
    errors.push(issue('INVALID_TYPE', path, 'must be an option pill object'));
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!PILL_FIELDS.includes(key)) {
      errors.push(issue('UNKNOWN_FIELD', `${path}.${key}`, 'is not part of an option pill'));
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
      errors.push(issue('INVALID_LENGTH', `${path}.text`, `must be at most ${MAX_PILL_TEXT_LENGTH} characters`));
    } else if (CONTROL_CHAR_RE.test(trimmed)) {
      errors.push(issue('INVALID_CONTENT', `${path}.text`, 'must not contain control characters'));
    } else {
      text = trimmed;
    }
  }
  let color = DEFAULT_OPTION_COLOR;
  if (value.color !== undefined) {
    if (typeof value.color !== 'string' || !TABLE_OPTION_COLORS.includes(value.color)) {
      errors.push(issue('INVALID_OPTION_COLOR', `${path}.color`, `must be one of ${TABLE_OPTION_COLORS.join(', ')}`));
    } else {
      color = value.color;
    }
  }
  return text === undefined ? null : { text, color };
}

function validateOptionsCell(errors, value, path) {
  if (isPlainObject(value, { allowNullPrototype: false })) {
    const pill = normalizePill(errors, value, path);
    return pill ? [pill] : [];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      errors.push(issue('INVALID_LENGTH', path, 'must contain at least one option pill'));
      return [];
    }
    const pills = [];
    for (let index = 0; index < value.length; index += 1) {
      const pillPath = `${path}[${index}]`;
      if (!Object.hasOwn(value, index)) {
        errors.push(issue('SPARSE_ARRAY', pillPath, 'sparse array holes are not allowed'));
        continue;
      }
      const pill = normalizePill(errors, value[index], pillPath);
      if (pill) pills.push(pill);
    }
    return pills;
  }
  errors.push(issue('INVALID_TYPE', path, 'must be an option pill object or an array of pills'));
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
        errors.push(issue('INVALID_LENGTH', path, `must be at most ${MAX_CELL_TEXT_LENGTH} characters`));
        return null;
      }
      if (CONTROL_CHAR_RE.test(value)) {
        errors.push(issue('INVALID_CONTENT', path, 'must not contain control characters'));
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
      errors.push(issue('INVALID_LENGTH', path, `must be at most ${MAX_CELL_TEXT_LENGTH} characters`));
      return null;
    }
    if (CONTROL_CHAR_RE.test(value)) {
      errors.push(issue('INVALID_CONTENT', path, 'must not contain control characters'));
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
  if (!isPlainObject(input, { allowNullPrototype: false })) {
    return {
      ok: false,
      errors: [issue('INVALID_TYPE', '$', 'TableSpec must be a plain object')],
      table: null,
    };
  }
  const activeProfile =
    options?.profile === undefined || options?.profile === null ? FEISHU_CARD_V2_PROFILE : options.profile;
  const tableProfile = resolveTableProfile(activeProfile);
  const pagination = tableProfile.pagination;
  const maxPageSize = Math.max(
    MIN_PAGE_SIZE,
    Number.isInteger(pagination.max_page_size) ? pagination.max_page_size : MAX_PAGE_SIZE,
  );
  const defaultPageSize = Math.min(
    maxPageSize,
    Math.max(
      MIN_PAGE_SIZE,
      Number.isInteger(pagination.default_page_size) ? pagination.default_page_size : DEFAULT_PAGE_SIZE,
    ),
  );
  const defaultRowHeight = isValidRowHeight(tableProfile.row_height) ? tableProfile.row_height : DEFAULT_ROW_HEIGHT;

  for (const key of Object.keys(input)) {
    if (!TABLE_FIELDS.includes(key)) {
      errors.push(issue('UNKNOWN_FIELD', `$.${key}`, 'is not part of TableSpec'));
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
        errors.push(issue('INVALID_LENGTH', '$.title', `must be at most ${MAX_TITLE_LENGTH} characters`));
      } else if (CONTROL_CHAR_RE.test(trimmed)) {
        errors.push(issue('INVALID_CONTENT', '$.title', 'must not contain control characters'));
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
      errors.push(issue('INVALID_LENGTH', '$.page_size', `must be between ${MIN_PAGE_SIZE} and ${maxPageSize}`));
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
    const validFormat = typeof input.row_max_height === 'string' && ROW_MAX_HEIGHT_RE.test(input.row_max_height);
    if (!validFormat) {
      errors.push(issue('INVALID_ROW_MAX_HEIGHT', '$.row_max_height', ROW_HEIGHT_PX_ERROR));
    } else if (rowHeight !== 'auto') {
      errors.push(
        issue('INVALID_ROW_MAX_HEIGHT', '$.row_max_height', 'row_max_height is only valid with row_height auto'),
      );
    } else {
      rowMaxHeight = input.row_max_height;
    }
  }

  let freezeFirstColumn;
  if (input.freeze_first_column !== undefined) {
    if (typeof input.freeze_first_column !== 'boolean') {
      errors.push(issue('INVALID_TYPE', '$.freeze_first_column', 'must be a boolean'));
    } else {
      freezeFirstColumn = input.freeze_first_column;
    }
  }

  let mode = DEFAULT_MODE;
  if (input.mode !== undefined) {
    if (typeof input.mode !== 'string' || !TABLE_MODES.includes(input.mode)) {
      errors.push(issue('INVALID_MODE', '$.mode', `must be one of ${TABLE_MODES.join(', ')}`));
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
    errors.push(issue('INVALID_LENGTH', '$.columns', 'must contain at least one column'));
  } else {
    for (let index = 0; index < input.columns.length; index += 1) {
      const path = `$.columns[${index}]`;
      if (!Object.hasOwn(input.columns, index)) {
        errors.push(issue('SPARSE_ARRAY', path, 'sparse array holes are not allowed'));
        continue;
      }
      const column = input.columns[index];
      if (!isPlainObject(column, { allowNullPrototype: false })) {
        errors.push(issue('INVALID_TYPE', path, 'must be an object'));
        continue;
      }
      for (const key of Object.keys(column)) {
        if (!COLUMN_FIELDS.includes(key)) {
          errors.push(issue('UNKNOWN_FIELD', `${path}.${key}`, 'is not part of a table column'));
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
        errors.push(issue('INVALID_CONTENT', `${path}.name`, 'must not have surrounding spaces'));
      } else if (column.name.length > MAX_COLUMN_NAME_LENGTH) {
        errors.push(issue('INVALID_LENGTH', `${path}.name`, `must be at most ${MAX_COLUMN_NAME_LENGTH} characters`));
      } else if (CONTROL_CHAR_RE.test(column.name)) {
        errors.push(issue('INVALID_CONTENT', `${path}.name`, 'must not contain control characters'));
      } else if (seenNames.has(column.name)) {
        errors.push(issue('DUPLICATE_COLUMN_NAME', `${path}.name`, `duplicate column name "${column.name}"`));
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
          errors.push(issue('INVALID_CONTENT', `${path}.display_name`, 'must not be blank'));
        } else if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
          errors.push(
            issue('INVALID_LENGTH', `${path}.display_name`, `must be at most ${MAX_DISPLAY_NAME_LENGTH} characters`),
          );
        } else if (CONTROL_CHAR_RE.test(trimmed)) {
          errors.push(issue('INVALID_CONTENT', `${path}.display_name`, 'must not contain control characters'));
        } else {
          displayName = trimmed;
        }
      }

      let dataType = DEFAULT_DATA_TYPE;
      if (column.data_type !== undefined) {
        if (typeof column.data_type !== 'string' || !TABLE_DATA_TYPES.includes(column.data_type)) {
          errors.push(issue('INVALID_DATA_TYPE', `${path}.data_type`, `must be one of ${TABLE_DATA_TYPES.join(', ')}`));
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
              issue('INVALID_LENGTH', `${path}.width`, `must be at most ${MAX_COLUMN_WIDTH_LENGTH} characters`),
            );
          } else if (CONTROL_CHAR_RE.test(trimmed)) {
            errors.push(issue('INVALID_CONTENT', `${path}.width`, 'must not contain control characters'));
          } else {
            width = trimmed;
          }
        }
      }

      let horizontalAlign;
      if (column.horizontal_align !== undefined) {
        if (typeof column.horizontal_align !== 'string' || !TABLE_ALIGNMENTS.includes(column.horizontal_align)) {
          errors.push(
            issue('INVALID_ALIGNMENT', `${path}.horizontal_align`, `must be one of ${TABLE_ALIGNMENTS.join(', ')}`),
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
      if (!Object.hasOwn(input.rows, rowIndex)) {
        errors.push(issue('SPARSE_ARRAY', rowPath, 'sparse array holes are not allowed'));
        continue;
      }
      const row = input.rows[rowIndex];
      if (!isPlainObject(row, { allowNullPrototype: false })) {
        errors.push(issue('INVALID_TYPE', rowPath, 'must be an object'));
        continue;
      }
      for (const key of Object.keys(row)) {
        if (!knownNames.has(key)) {
          errors.push(issue('UNKNOWN_FIELD', `${rowPath}.${key}`, `is not a column name in TableSpec.columns`));
        }
      }
      const normalizedRow = {};
      for (const column of columnDefs) {
        const cellPath = `${rowPath}.${column.name}`;
        if (!(column.name in row)) {
          errors.push(issue('MISSING_FIELD', cellPath, 'is required'));
          continue;
        }
        const normalizedCell = validateCell(errors, row[column.name], column.data_type, cellPath);
        if (normalizedCell !== null) {
          normalizedRow[column.name] = normalizedCell;
        }
      }
      normalizedRows.push(normalizedRow);
    }
  }

  if (errors.length > 0) {
    errors.sort((left, right) => left.path.localeCompare(right.path) || left.code.localeCompare(right.code));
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
