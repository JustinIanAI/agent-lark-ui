/**
 * Safe semantic block IR for `agent-lark-ui`.
 *
 * A small, fail-closed set of UI blocks that templates (built-in or external)
 * compile into Card 2.0 elements. Only seven block types are accepted; every
 * other type, unknown field, invalid nested block, control character or
 * over-deep nesting is rejected. Rendering never emits raw HTML or scripts —
 * output consists solely of allowlisted Card 2.0 elements.
 */

import {
  buildImageElement,
  measureVisualWidth,
  renderDecisionControls,
} from './hitl-card.mjs';
import { validateDecisionRequest } from './hitl-protocol.mjs';
import { renderTableElements, validateTableSpec } from './table-card.mjs';
import { normalizeMarkdownForCard, foldedEntriesToPanelElements } from './markdown-normalize.mjs';
import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';
import { degradeCardBudget } from './card-budget.mjs';

export const BLOCK_TYPES = Object.freeze([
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
]);

export const METRIC_ROW_MAX_ITEMS = 4;
export const METRIC_ROW_LABEL_MAX = 200;
export const METRIC_ROW_VALUE_MAX = 200;
export const METRIC_ROW_DELTA_MAX = 64;
export const METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH = 32;
export const METRIC_ROW_TONES = Object.freeze(['info', 'warning', 'danger', 'success']);

export const CHECKLIST_MAX_ITEMS = 20;
export const CHECKLIST_ITEM_ID_MAX = 64;
export const CHECKLIST_ITEM_LABEL_MAX = 200;
export const CHECKLIST_STATES = Object.freeze(['pass', 'fail', 'warn', 'pending']);

export const DIFF_SUMMARY_MAX_KEY_FILES = 20;
export const DIFF_SUMMARY_KEY_FILE_MAX = 200;

export const REVIEW_BUG_MATRIX_MAX_CATEGORIES = 12;
export const MATRIX_CATEGORY_MAX = 200;
export const REVIEW_LINK_LABEL_MAX = 200;
export const REVIEW_LINK_URL_MAX = 2000;

export const CALLOUT_TONES = Object.freeze([
  'info',
  'warning',
  'danger',
  'success',
]);

export const MAX_BLOCK_DEPTH = 2;
export const MAX_BLOCKS = 64;
export const MAX_BLOCK_MARKDOWN = 20_000;
export const MAX_BLOCK_TITLE = 200;
export const MAX_BLOCK_ALT = 200;
export const MAX_BLOCK_IMAGE_KEY = 256;

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const UNSAFE_URL_RE = /[\s()[\]<>`\\]/;

function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed !== value ||
    trimmed.length > 2000 ||
    UNSAFE_URL_RE.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
const IMAGE_KEY_RE = /^img_[A-Za-z0-9._-]{1,252}$/;

const BLOCK_FIELDS = Object.freeze({
  summary: Object.freeze(['type', 'markdown']),
  table: Object.freeze(['type', 'table']),
  callout: Object.freeze(['type', 'tone', 'title', 'markdown']),
  collapsible: Object.freeze([
    'type',
    'title',
    'expanded',
    'blocks',
    'markdown',
  ]),
  image: Object.freeze(['type', 'img_key', 'alt']),
  divider: Object.freeze(['type']),
  actions: Object.freeze(['type', 'request']),
  metric_row: Object.freeze(['type', 'items']),
  checklist: Object.freeze(['type', 'items']),
  diff_summary: Object.freeze([
    'type',
    'files',
    'added',
    'deleted',
    'key_files',
    'details',
  ]),
  review_bug_matrix: Object.freeze(['type', 'categories', 'review_links']),
});

const CALLOUT_ICONS = Object.freeze({
  info: 'ℹ️',
  warning: '⚠️',
  danger: '🚨',
  success: '✅',
});

export class BlocksValidationError extends Error {
  /**
   * @param {{code: string, path: string, message: string}[]} errors
   */
  constructor(errors) {
    super(
      `blocks validation failed: ${errors
        .map((entry) => `${entry.code}@${entry.path}`)
        .join(', ')}`,
    );
    this.name = 'BlocksValidationError';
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

function validateUnknownFields(errors, object, allowed, path) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      errors.push(issue('UNKNOWN_FIELD', `${path}.${key}`, 'is not part of this block'));
    }
  }
}

function validateImageKey(errors, value, path) {
  const valid = checkString(errors, value, path, { max: MAX_BLOCK_IMAGE_KEY });
  if (
    valid &&
    (!IMAGE_KEY_RE.test(value) || value.includes('..'))
  ) {
    errors.push(
      issue(
        'INVALID_IMAGE_KEY',
        path,
        'must start with "img_" and contain only [A-Za-z0-9._-] (no "..")',
      ),
    );
  }
}

function validateBlock(errors, block, path, depth) {
  if (depth > MAX_BLOCK_DEPTH) {
    errors.push(
      issue(
        'MAX_DEPTH',
        path,
        `block nesting exceeds max depth ${MAX_BLOCK_DEPTH}`,
      ),
    );
    return;
  }
  if (!isPlainObject(block)) {
    errors.push(issue('INVALID_TYPE', path, 'must be a plain object'));
    return;
  }
  if (typeof block.type !== 'string') {
    errors.push(issue('INVALID_TYPE', `${path}.type`, 'must be a string'));
    return;
  }
  if (!BLOCK_TYPES.includes(block.type)) {
    errors.push(
      issue(
        'UNKNOWN_BLOCK_TYPE',
        `${path}.type`,
        `must be one of ${BLOCK_TYPES.join(', ')}`,
      ),
    );
    return;
  }

  validateUnknownFields(errors, block, BLOCK_FIELDS[block.type], path);

  switch (block.type) {
    case 'summary':
      if (!('markdown' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.markdown`, 'is required'));
      } else {
        checkString(errors, block.markdown, `${path}.markdown`, {
          max: MAX_BLOCK_MARKDOWN,
        });
      }
      break;

    case 'table': {
      if (!('table' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.table`, 'is required'));
      } else if (!isPlainObject(block.table)) {
        errors.push(issue('INVALID_TYPE', `${path}.table`, 'must be an object'));
      } else {
        const result = validateTableSpec(block.table);
        if (!result.ok) {
          for (const entry of result.errors) {
            const suffix =
              typeof entry.path === 'string' && entry.path.startsWith('$')
                ? entry.path.slice(1)
                : '';
            errors.push(issue(entry.code, `${path}.table${suffix}`, entry.message));
          }
        }
      }
      break;
    }

    case 'callout':
      if (block.tone !== undefined && !CALLOUT_TONES.includes(block.tone)) {
        errors.push(
          issue(
            'INVALID_TONE',
            `${path}.tone`,
            `must be one of ${CALLOUT_TONES.join(', ')}`,
          ),
        );
      }
      if (block.title !== undefined) {
        checkString(errors, block.title, `${path}.title`, {
          max: MAX_BLOCK_TITLE,
        });
      }
      if (!('markdown' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.markdown`, 'is required'));
      } else {
        checkString(errors, block.markdown, `${path}.markdown`, {
          max: MAX_BLOCK_MARKDOWN,
        });
      }
      break;

    case 'collapsible': {
      if (!('title' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.title`, 'is required'));
      } else {
        checkString(errors, block.title, `${path}.title`, {
          max: MAX_BLOCK_TITLE,
        });
      }
      if (block.expanded !== undefined && typeof block.expanded !== 'boolean') {
        errors.push(
          issue('INVALID_TYPE', `${path}.expanded`, 'must be a boolean'),
        );
      }
      if (block.markdown !== undefined) {
        checkString(errors, block.markdown, `${path}.markdown`, {
          max: MAX_BLOCK_MARKDOWN,
          allowEmpty: true,
        });
      }
      if (block.blocks !== undefined) {
        if (!Array.isArray(block.blocks)) {
          errors.push(issue('INVALID_TYPE', `${path}.blocks`, 'must be an array'));
        } else {
          if (block.blocks.length > MAX_BLOCKS) {
            errors.push(
              issue(
                'INVALID_LENGTH',
                `${path}.blocks`,
                `must contain at most ${MAX_BLOCKS} blocks`,
              ),
            );
          }
          for (let index = 0; index < block.blocks.length; index += 1) {
            if (!Object.prototype.hasOwnProperty.call(block.blocks, index)) {
              errors.push(
                issue(
                  'SPARSE_ARRAY',
                  `${path}.blocks[${index}]`,
                  'sparse array holes are not allowed',
                ),
              );
              continue;
            }
            validateBlock(
              errors,
              block.blocks[index],
              `${path}.blocks[${index}]`,
              depth + 1,
            );
          }
        }
      }
      const hasMarkdown =
        typeof block.markdown === 'string' && block.markdown.trim() !== '';
      const hasBlocks =
        Array.isArray(block.blocks) && block.blocks.length > 0;
      if (!hasMarkdown && !hasBlocks) {
        errors.push(
          issue(
            'MISSING_FIELD',
            `${path}.blocks`,
            'collapsible requires non-empty blocks or markdown',
          ),
        );
      }
      break;
    }

    case 'image':
      if (!('img_key' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.img_key`, 'is required'));
      } else {
        validateImageKey(errors, block.img_key, `${path}.img_key`);
      }
      if (block.alt !== undefined) {
        const altValue =
          typeof block.alt === 'string' ? block.alt.trim() : block.alt;
        checkString(errors, altValue, `${path}.alt`, { max: MAX_BLOCK_ALT });
      }
      break;

    case 'divider':
      break;

    case 'actions': {
      if (!('request' in block)) {
        errors.push(issue('MISSING_FIELD', `${path}.request`, 'is required'));
      } else if (!isPlainObject(block.request)) {
        errors.push(
          issue('INVALID_TYPE', `${path}.request`, 'must be a plain object'),
        );
      } else {
        const result = validateDecisionRequest(block.request);
        if (!result.ok) {
          for (const entry of result.errors) {
            const suffix =
              typeof entry.path === 'string' && entry.path.startsWith('$')
                ? entry.path.slice(1)
                : '';
            errors.push(
              issue(entry.code, `${path}.request${suffix}`, entry.message),
            );
          }
        }
      }
      break;
    }

    case 'metric_row': {
      if (!Array.isArray(block.items)) {
        errors.push(issue('INVALID_TYPE', `${path}.items`, 'must be an array'));
        break;
      }
      if (block.items.length < 2 || block.items.length > METRIC_ROW_MAX_ITEMS) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            `${path}.items`,
            `must contain between 2 and ${METRIC_ROW_MAX_ITEMS} items`,
          ),
        );
      }
      block.items.forEach((item, index) => {
        const itemPath = `${path}.items[${index}]`;
        if (!isPlainObject(item)) {
          errors.push(issue('INVALID_TYPE', itemPath, 'must be a plain object'));
          return;
        }
        for (const key of Object.keys(item)) {
          if (!['label', 'value', 'delta', 'tone'].includes(key)) {
            errors.push(issue('UNKNOWN_FIELD', `${itemPath}.${key}`, 'is not part of a metric item'));
          }
        }
        checkString(errors, item.label, `${itemPath}.label`, { max: METRIC_ROW_LABEL_MAX });
        checkString(errors, item.value, `${itemPath}.value`, { max: METRIC_ROW_VALUE_MAX });
        if (item.delta !== undefined) {
          checkString(errors, item.delta, `${itemPath}.delta`, { max: METRIC_ROW_DELTA_MAX });
        }
        if (item.tone !== undefined && !METRIC_ROW_TONES.includes(item.tone)) {
          errors.push(
            issue(
              'INVALID_CONTENT',
              `${itemPath}.tone`,
              `must be one of ${METRIC_ROW_TONES.join(', ')}`,
            ),
          );
        }
      });
      break;
    }

    case 'checklist': {
      if (!Array.isArray(block.items)) {
        errors.push(issue('INVALID_TYPE', `${path}.items`, 'must be an array'));
        break;
      }
      if (block.items.length > CHECKLIST_MAX_ITEMS) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            `${path}.items`,
            `must contain at most ${CHECKLIST_MAX_ITEMS} items`,
          ),
        );
      }
      block.items.forEach((item, index) => {
        const itemPath = `${path}.items[${index}]`;
        if (!isPlainObject(item)) {
          errors.push(issue('INVALID_TYPE', itemPath, 'must be a plain object'));
          return;
        }
        for (const key of Object.keys(item)) {
          if (!['id', 'label', 'state'].includes(key)) {
            errors.push(issue('UNKNOWN_FIELD', `${itemPath}.${key}`, 'is not part of a checklist item'));
          }
        }
        checkString(errors, item.id, `${itemPath}.id`, { max: CHECKLIST_ITEM_ID_MAX });
        checkString(errors, item.label, `${itemPath}.label`, { max: CHECKLIST_ITEM_LABEL_MAX });
        if (item.state === undefined) {
          errors.push(issue('MISSING_FIELD', `${itemPath}.state`, 'is required'));
        } else if (!CHECKLIST_STATES.includes(item.state)) {
          errors.push(
            issue(
              'INVALID_CONTENT',
              `${itemPath}.state`,
              `must be one of ${CHECKLIST_STATES.join(', ')}`,
            ),
          );
        }
      });
      break;
    }

    case 'diff_summary': {
      for (const key of ['files', 'added', 'deleted']) {
        const value = block[key];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          errors.push(
            issue(
              'INVALID_CONTENT',
              `${path}.${key}`,
              'must be a non-negative integer',
            ),
          );
        }
      }
      if (block.key_files !== undefined) {
        if (!Array.isArray(block.key_files)) {
          errors.push(issue('INVALID_TYPE', `${path}.key_files`, 'must be an array'));
        } else if (block.key_files.length > DIFF_SUMMARY_MAX_KEY_FILES) {
          errors.push(
            issue(
              'INVALID_LENGTH',
              `${path}.key_files`,
              `must contain at most ${DIFF_SUMMARY_MAX_KEY_FILES} files`,
            ),
          );
        } else {
          block.key_files.forEach((file, index) => {
            checkString(errors, file, `${path}.key_files[${index}]`, {
              max: DIFF_SUMMARY_KEY_FILE_MAX,
            });
          });
        }
      }
      if (block.details !== undefined) {
        checkString(errors, block.details, `${path}.details`, {
          max: MAX_BLOCK_MARKDOWN,
        });
      }
      break;
    }

    case 'review_bug_matrix': {
      if (!Array.isArray(block.categories)) {
        errors.push(issue('INVALID_TYPE', `${path}.categories`, 'must be an array'));
        break;
      }
      if (block.categories.length > REVIEW_BUG_MATRIX_MAX_CATEGORIES) {
        errors.push(
          issue(
            'INVALID_LENGTH',
            `${path}.categories`,
            `must contain at most ${REVIEW_BUG_MATRIX_MAX_CATEGORIES} categories`,
          ),
        );
      }
      block.categories.forEach((category, index) => {
        const categoryPath = `${path}.categories[${index}]`;
        if (!isPlainObject(category)) {
          errors.push(issue('INVALID_TYPE', categoryPath, 'must be a plain object'));
          return;
        }
        for (const key of Object.keys(category)) {
          if (!['category', 'p0', 'p1', 'p2'].includes(key)) {
            errors.push(issue('UNKNOWN_FIELD', `${categoryPath}.${key}`, 'is not part of a matrix category'));
          }
        }
        checkString(errors, category.category, `${categoryPath}.category`, {
          max: MATRIX_CATEGORY_MAX,
        });
        for (const key of ['p0', 'p1', 'p2']) {
          const value = category[key];
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
            errors.push(
              issue(
                'INVALID_CONTENT',
                `${categoryPath}.${key}`,
                'must be a non-negative integer',
              ),
            );
          }
        }
      });
      if (block.review_links !== undefined) {
        if (!Array.isArray(block.review_links)) {
          errors.push(issue('INVALID_TYPE', `${path}.review_links`, 'must be an array'));
        } else {
          block.review_links.forEach((link, index) => {
            const linkPath = `${path}.review_links[${index}]`;
            if (!isPlainObject(link)) {
              errors.push(issue('INVALID_TYPE', linkPath, 'must be a plain object'));
              return;
            }
            for (const key of Object.keys(link)) {
              if (!['label', 'url'].includes(key)) {
                errors.push(issue('UNKNOWN_FIELD', `${linkPath}.${key}`, 'is not part of a review link'));
              }
            }
            checkString(errors, link.label, `${linkPath}.label`, {
              max: REVIEW_LINK_LABEL_MAX,
            });
            checkString(errors, link.url, `${linkPath}.url`, {
              max: REVIEW_LINK_URL_MAX,
            });
          });
        }
      }
      break;
    }

    default:
      break;
  }
}

/**
 * Validate a blocks array fail-closed.
 *
 * @param {unknown} blocks
 * @returns {{ok: boolean, errors: {code: string, path: string, message: string}[]}}
 */
export function validateBlocks(blocks) {
  if (!Array.isArray(blocks)) {
    return {
      ok: false,
      errors: [issue('INVALID_TYPE', '$', 'blocks must be an array')],
    };
  }
  const errors = [];
  if (blocks.length > MAX_BLOCKS) {
    errors.push(
      issue('INVALID_LENGTH', '$', `must contain at most ${MAX_BLOCKS} blocks`),
    );
  }
  for (let index = 0; index < blocks.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(blocks, index)) {
      errors.push(
        issue('SPARSE_ARRAY', `$[${index}]`, 'sparse array holes are not allowed'),
      );
      continue;
    }
    validateBlock(errors, blocks[index], `$[${index}]`, 0);
  }
  if (errors.length > 0) {
    errors.sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.code.localeCompare(right.code),
    );
    return { ok: false, errors };
  }
  return { ok: true, errors: [] };
}

function renderBlock(block, depth, options = {}) {
  const { profile = FEISHU_CARD_V2_PROFILE, warnings = null } = options;
  switch (block.type) {
    case 'summary':
      return [{ tag: 'markdown', content: block.markdown }];

    case 'table':
      return renderTableElements(block.table, { profile, warnings: warnings ?? undefined });

    case 'callout': {
      const tone = block.tone ?? 'info';
      const icon = CALLOUT_ICONS[tone];
      const lines = [];
      if (block.title !== undefined) {
        lines.push(`**${icon} ${block.title}**`);
      } else {
        lines.push(icon);
      }
      lines.push('');
      lines.push(block.markdown);
      return [{ tag: 'markdown', content: lines.join('\n') }];
    }

    case 'collapsible': {
      const elements = [];
      if (typeof block.markdown === 'string' && block.markdown.trim() !== '') {
        elements.push({ tag: 'markdown', content: block.markdown });
      }
      if (Array.isArray(block.blocks)) {
        elements.push(...renderBlocks(block.blocks, depth + 1, options));
      }
      return [
        {
          tag: 'collapsible_panel',
          expanded: block.expanded === true,
          header: {
            title: { tag: 'markdown', content: `**${block.title}**` },
            vertical_align: 'center',
            icon: {
              tag: 'standard_icon',
              token: 'down-small-ccm_outlined',
              size: '16px 16px',
            },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          border: { color: 'grey', corner_radius: '5px' },
          elements,
        },
      ];
    }

    case 'image':
      return [
        buildImageElement({ img_key: block.img_key, alt: block.alt }),
      ];

    case 'divider':
      return [{ tag: 'hr' }];

    case 'actions':
      return renderDecisionControls(block.request);

    case 'metric_row': {
      const tooLong = block.items.some(
        (item) => measureVisualWidth(item.value) > METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH,
      );
      if (tooLong) {
        const lines = block.items.map(
          (item) =>
            `**${item.label}**: ${item.value}${item.delta ? ` (${item.delta})` : ''}`,
        );
        return [{ tag: 'markdown', content: lines.join('\n') }];
      }
      const columns = block.items.map((item) => {
        // P2-3: delta and tone travel with the value so a metric_row never
        // silently drops the change indicator in column_set layout.
        const delta = item.delta ? ` (${item.delta})` : '';
        const text = { tag: 'markdown', content: `**${item.value}**${delta}` };
        return {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [
            {
              tag: 'markdown',
              content: `**${item.label}**`,
            },
            text,
          ],
        };
      });
      return [
        {
          tag: 'column_set',
          flex_mode: 'flow',
          horizontal_align: 'left',
          horizontal_spacing: '8px',
          columns,
        },
      ];
    }

    case 'checklist': {
      const marks = {
        pass: '✅',
        fail: '❌',
        warn: '⚠️',
        pending: '⬜',
      };
      const elements = [];
      block.items.forEach((item, index) => {
        if (index > 0 && index % 4 === 0) {
          elements.push({ tag: 'hr' });
        }
        elements.push({
          tag: 'markdown',
          content: `${marks[item.state]} ${item.label}`,
        });
      });
      return elements;
    }

    case 'diff_summary': {
      const lines = [
        `**变更摘要**: ${block.files} 个文件，+${block.added} / -${block.deleted}`,
      ];
      if (Array.isArray(block.key_files) && block.key_files.length > 0) {
        lines.push('');
        lines.push('**关键文件**:');
        for (const file of block.key_files) lines.push(`- ${file}`);
      }
      // P2-3: short details always render inline; only a near-maximal
      // detail block collapses so the card stays readable.
      const elements = [{ tag: 'markdown', content: lines.join('\n') }];
      if (typeof block.details === 'string' && block.details.length > 0) {
        if (block.details.length >= MAX_BLOCK_MARKDOWN - 256) {
          elements.push({
            tag: 'collapsible_panel',
            expanded: false,
            header: {
              title: { tag: 'markdown', content: `**展开 ${block.details.length} 字符**` },
              vertical_align: 'center',
              icon: {
                tag: 'standard_icon',
                token: 'down-small-ccm_outlined',
                size: '16px 16px',
              },
              icon_position: 'right',
              icon_expanded_angle: -180,
            },
            border: { color: 'grey', corner_radius: '5px' },
            elements: [{ tag: 'markdown', content: block.details }],
          });
        } else {
          elements.push({ tag: 'markdown', content: block.details });
        }
      }
      return elements;
    }

    case 'review_bug_matrix': {
      return renderReviewBugMatrix(block, profile, warnings);
    }

    default:
      // Unreachable after validation; fail closed anyway.
      throw new BlocksValidationError([
        issue('UNKNOWN_BLOCK_TYPE', '$', `unsupported block type "${block.type}"`),
      ]);
  }
}

function renderReviewBugMatrix(block, profile = FEISHU_CARD_V2_PROFILE, warnings = null) {
  const categories = block.categories ?? [];
  const totalColumn = {
    name: 'total',
    display_name: '合计',
    data_type: 'number',
  };
  const columns = [
    { name: 'category', display_name: '类别', data_type: 'text' },
    { name: 'p0', display_name: 'P0', data_type: 'number' },
    { name: 'p1', display_name: 'P1', data_type: 'number' },
    { name: 'p2', display_name: 'P2', data_type: 'number' },
    totalColumn,
  ];
  const rows = categories.map((category) => ({
    category: category.category,
    p0: category.p0,
    p1: category.p1,
    p2: category.p2,
    total: category.p0 + category.p1 + category.p2,
  }));
  const totalRow = {
    category: '合计',
    p0: rows.reduce((sum, row) => sum + row.p0, 0),
    p1: rows.reduce((sum, row) => sum + row.p1, 0),
    p2: rows.reduce((sum, row) => sum + row.p2, 0),
    total: rows.reduce((sum, row) => sum + row.total, 0),
  };
  rows.push(totalRow);

  const tableSpec = {
    columns,
    rows,
    page_size: 5,
    row_height: 'low',
  };
  const elements = renderTableElements(tableSpec, { profile, warnings: warnings ?? undefined });
  if (block.review_links !== undefined && Array.isArray(block.review_links)) {
    // P2-5: never silently drop a link label — unsafe URLs render label-only
    // and push a structured warning instead of vanishing.
    const links = block.review_links
      .map((link) => {
        if (isHttpUrl(link.url)) return `- [${link.label}](${link.url})`;
        if (Array.isArray(warnings)) {
          warnings.push({
            code: 'UNSAFE_REVIEW_LINK_REJECTED',
            message: `Rejected unsafe review link URL "${String(link.url).slice(0, 64)}"`,
            suggestion: 'Use an http:// or https:// URL in review_links.',
          });
        }
        return `- ${link.label}`;
      })
      .join('\n');
    if (links !== '') {
      elements.push({
        tag: 'markdown',
        content: `**评审链接**\n${links}`,
      });
    }
  }
  return elements;
}

function renderBlocks(blocks, depth, options = {}) {
  if (depth > MAX_BLOCK_DEPTH) {
    throw new BlocksValidationError([
      issue(
        'MAX_DEPTH',
        '$',
        `block nesting exceeds max depth ${MAX_BLOCK_DEPTH}`,
      ),
    ]);
  }
  const elements = [];
  for (const block of blocks) {
    elements.push(...renderBlock(block, depth, options));
  }
  return elements;
}

/**
 * Validate and render a blocks array into Card 2.0 elements.
 *
 * @param {unknown} blocks
 * @returns {object[]} Card 2.0 elements
 * @throws {BlocksValidationError}
 */
export function renderBlocksToElements(blocks) {
  const result = validateBlocks(blocks);
  if (!result.ok) throw new BlocksValidationError(result.errors);
  return renderBlocks(blocks, 0);
}

/**
 * Interpolate declared {{field}} placeholders inside a structured external
 * block's string leaves (P2-7). Unknown placeholder names are left literal so
 * pre-existing templates keep compiling; declared names resolve to the
 * compiled input value (string_list values join with ", ").
 *
 * @param {object} raw raw structured block declaration
 * @param {Record<string, string|string[]>} values compiled field values
 * @param {Set<string>} fieldNames declared field names
 * @returns {object} deep-cloned block with placeholders interpolated
 */
export function interpolateRawBlock(raw, values, fieldNames) {
  const interpolateString = (text) =>
    text.replace(/\{\{([a-z][a-z0-9_]{0,39})\}\}/g, (match, name) => {
      if (!fieldNames.has(name)) return match;
      const value = values[name];
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.join(', ');
      return match;
    });
  const visit = (value) => {
    if (typeof value === 'string') return interpolateString(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value !== null && typeof value === 'object') {
      const clone = {};
      for (const key of Object.keys(value)) clone[key] = visit(value[key]);
      return clone;
    }
    return value;
  };
  return visit(raw);
}

/**
 * Guarded compile path (02 ﾧ3.2): render blocks, optionally normalize
 * markdown first, then run the budget guard. Returns { card, warnings }.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, applyBudgetGuard?: boolean, warnings?: object[], folded?: object[]}} [options]
 * @returns {{card: object, warnings: object[]}}
 */
export function renderBlocksToElementsGuarded(blocks, options = {}) {
  const {
    profile = FEISHU_CARD_V2_PROFILE,
    applyBudgetGuard = true,
    warnings = [],
    folded = [],
  } = options;

  // When the caller pre-normalized block markdown and collected folded[]
  // (e.g. external-template.mjs), use those entries directly — do NOT
  // re-normalize (which would create duplicate folds).
  const preFolded = Array.isArray(folded) && folded.length > 0 ? folded : null;

  // Render blocks into elements
  const elements = renderBlocks(blocks, 0, { profile, warnings });

  // Build card wrapper
  const card = { schema: '2.0', config: {}, header: {}, body: { elements } };

  // Normalize + fold oversized markdown blocks (only when not pre-folded)
  let normalizedFolded = [];
  let newElements = elements;
  if (!preFolded) {
    normalizedFolded = [];
    newElements = [];
    for (const element of elements) {
      if (element.tag === 'markdown') {
        const normalized = normalizeMarkdownForCard(element.content, {
          profile,
          warnings,
          folded: normalizedFolded,
        });
        newElements.push({ tag: 'markdown', content: normalized.text });
      } else {
        newElements.push(element);
      }
    }
  } else {
    normalizedFolded = preFolded;
  }

  // Substitute folded placeholders with collapsible_panel elements
  const panels = foldedEntriesToPanelElements(normalizedFolded);
  let panelIndex = 0;
  const finalElements = [];
  for (const element of newElements) {
    if (element.tag === 'markdown' && panelIndex < panels.length) {
      const lines = element.content.split('\n');
      const output = [];
      for (const line of lines) {
        if (panelIndex < panels.length && line === normalizedFolded[panelIndex].placeholder) {
          output.push(panels[panelIndex]);
          panelIndex += 1;
        } else {
          output.push(line);
        }
      }
      // Rejoin mixed strings and panel elements
      const content = [];
      let currentLines = [];
      for (const item of output) {
        if (item && typeof item === 'object' && item.tag === 'collapsible_panel') {
          if (currentLines.length > 0) {
            content.push({ tag: 'markdown', content: currentLines.join('\n') });
            currentLines = [];
          }
          content.push(item);
        } else {
          currentLines.push(item);
        }
      }
      if (currentLines.length > 0) {
        content.push({ tag: 'markdown', content: currentLines.join('\n') });
      }
      finalElements.push(...content);
    } else {
      finalElements.push(element);
    }
  }

  card.body.elements = finalElements;

  // Run budget guard
  if (applyBudgetGuard) {
    const degraded = degradeCardBudget(card, profile);
    card.body.elements = degraded.card.body.elements;
    for (const w of degraded.warnings) warnings.push(w);
  }

  return { card, warnings };
}

/**
 * Convert card body elements back to blocks for re-validation.
 * Only handles the simple case: markdown → summary, table → table, etc.
 */
function finalElementsToBlocks(card) {
  const blocks = [];
  for (const el of card.body.elements) {
    if (el.tag === 'markdown') {
      blocks.push({ type: 'summary', markdown: el.content });
    } else if (el.tag === 'hr') {
      blocks.push({ type: 'divider' });
    } else if (el.tag === 'collapsible_panel') {
      blocks.push({ type: 'collapsible', title: '展开', blocks: [{ type: 'summary', markdown: el.elements?.[0]?.content ?? '' }] });
    }
    // table, column_set, image, etc. are skipped for re-validation
    // (they are valid Card 2.0 elements that don't need block-level re-check)
  }
  return blocks;
}

const stringSchema = (maxLength) => ({
  type: 'string',
  minLength: 1,
  maxLength,
});

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

export const BLOCKS_SCHEMA = deepFreeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agent-lark-ui.dev/schemas/blocks-v1.json',
  title: 'agent-lark-ui Safe Semantic Blocks',
  description:
    'Fail-closed UI block IR for agent-lark-ui Card 2.0 templates. Unknown types/fields, control characters and nesting deeper than 2 are rejected. Never emits raw HTML or script elements.',
  type: 'array',
  maxItems: MAX_BLOCKS,
  items: { $ref: '#/$defs/block' },
  $defs: {
    block: {
      oneOf: [
        { $ref: '#/$defs/summary' },
        { $ref: '#/$defs/table' },
        { $ref: '#/$defs/callout' },
        { $ref: '#/$defs/collapsible' },
        { $ref: '#/$defs/image' },
        { $ref: '#/$defs/divider' },
        { $ref: '#/$defs/actions' },
        { $ref: '#/$defs/metric_row' },
        { $ref: '#/$defs/checklist' },
        { $ref: '#/$defs/diff_summary' },
        { $ref: '#/$defs/review_bug_matrix' },
      ],
    },
    summary: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'markdown'],
      properties: {
        type: { const: 'summary' },
        markdown: stringSchema(MAX_BLOCK_MARKDOWN),
      },
    },
    table: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'table'],
      properties: {
        type: { const: 'table' },
        table: { $ref: '#/$defs/tableSpec' },
      },
    },
    callout: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'markdown'],
      properties: {
        type: { const: 'callout' },
        tone: { enum: [...CALLOUT_TONES], default: 'info' },
        title: stringSchema(MAX_BLOCK_TITLE),
        markdown: stringSchema(MAX_BLOCK_MARKDOWN),
      },
    },
    collapsible: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'title'],
      properties: {
        type: { const: 'collapsible' },
        title: stringSchema(MAX_BLOCK_TITLE),
        expanded: { type: 'boolean', default: false },
        blocks: {
          type: 'array',
          maxItems: MAX_BLOCKS,
          items: { $ref: '#/$defs/block' },
          description: `Nested blocks; maximum nesting depth is ${MAX_BLOCK_DEPTH}.`,
        },
        markdown: stringSchema(MAX_BLOCK_MARKDOWN),
      },
      anyOf: [{ required: ['blocks'] }, { required: ['markdown'] }],
    },
    image: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'img_key'],
      properties: {
        type: { const: 'image' },
        img_key: {
          type: 'string',
          pattern: '^img_[A-Za-z0-9._-]{1,252}$',
          maxLength: MAX_BLOCK_IMAGE_KEY,
        },
        alt: { type: 'string', maxLength: MAX_BLOCK_ALT },
      },
    },
    divider: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: { const: 'divider' },
      },
    },
    actions: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'request'],
      properties: {
        type: { const: 'actions' },
        request: {
          type: 'object',
          description:
            'Normalized agent_hitl_v1 DecisionRequest rendered with the shared adaptive button renderer.',
        },
      },
    },
    metric_row: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'items'],
      properties: {
        type: { const: 'metric_row' },
        items: {
          type: 'array',
          minItems: 2,
          maxItems: METRIC_ROW_MAX_ITEMS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'value'],
            properties: {
              label: stringSchema(METRIC_ROW_LABEL_MAX),
              value: stringSchema(METRIC_ROW_VALUE_MAX),
              delta: stringSchema(METRIC_ROW_DELTA_MAX),
              tone: { enum: [...METRIC_ROW_TONES], default: 'info' },
            },
          },
        },
      },
    },
    checklist: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'items'],
      properties: {
        type: { const: 'checklist' },
        items: {
          type: 'array',
          maxItems: CHECKLIST_MAX_ITEMS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'label', 'state'],
            properties: {
              id: stringSchema(CHECKLIST_ITEM_ID_MAX),
              label: stringSchema(CHECKLIST_ITEM_LABEL_MAX),
              state: { enum: [...CHECKLIST_STATES] },
            },
          },
        },
      },
    },
    diff_summary: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'files', 'added', 'deleted'],
      properties: {
        type: { const: 'diff_summary' },
        files: { type: 'integer', minimum: 0 },
        added: { type: 'integer', minimum: 0 },
        deleted: { type: 'integer', minimum: 0 },
        key_files: {
          type: 'array',
          maxItems: DIFF_SUMMARY_MAX_KEY_FILES,
          items: stringSchema(DIFF_SUMMARY_KEY_FILE_MAX),
        },
        details: stringSchema(MAX_BLOCK_MARKDOWN),
      },
    },
    review_bug_matrix: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'categories'],
      properties: {
        type: { const: 'review_bug_matrix' },
        categories: {
          type: 'array',
          maxItems: REVIEW_BUG_MATRIX_MAX_CATEGORIES,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['category', 'p0', 'p1', 'p2'],
            properties: {
              category: stringSchema(MATRIX_CATEGORY_MAX),
              p0: { type: 'integer', minimum: 0 },
              p1: { type: 'integer', minimum: 0 },
              p2: { type: 'integer', minimum: 0 },
            },
          },
        },
        review_links: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'url'],
            properties: {
              label: stringSchema(REVIEW_LINK_LABEL_MAX),
              url: stringSchema(REVIEW_LINK_URL_MAX),
            },
          },
        },
      },
    },
    tableSpec: {
      type: 'object',
      additionalProperties: false,
      required: ['columns', 'rows'],
      properties: {
        title: stringSchema(200),
        columns: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'display_name'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 64 },
              display_name: { type: 'string', minLength: 1, maxLength: 200 },
              data_type: {
                enum: ['text', 'number', 'markdown', 'options'],
              },
              width: { type: 'string', minLength: 1, maxLength: 32 },
              horizontal_align: { enum: ['left', 'center', 'right'] },
            },
          },
        },
        rows: {
          type: 'array',
          items: {
            type: 'object',
            description:
              'Row keys must match columns[].name; cell values follow the column data_type.',
          },
        },
        page_size: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        row_height: {
          enum: ['low', 'medium', 'high'],
          default: 'low',
        },
        mode: {
          enum: ['auto', 'native_table', 'kv_cards', 'wide_fallback'],
          default: 'auto',
        },
        wide_image: {
          type: 'object',
          additionalProperties: false,
          required: ['img_key'],
          properties: {
            img_key: {
              type: 'string',
              pattern: '^img_[A-Za-z0-9._-]{1,252}$',
              maxLength: MAX_BLOCK_IMAGE_KEY,
            },
            alt: { type: 'string', maxLength: MAX_BLOCK_ALT },
          },
        },
      },
    },
  },
});
