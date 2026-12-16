/**
 * Safe semantic block IR for `agent-lark-ui`.
 *
 * A small, fail-closed set of UI blocks that templates (built-in or external)
 * compile into Card 2.0 elements. Only seven block types are accepted; every
 * other type, unknown field, invalid nested block, control character or
 * over-deep nesting is rejected. Rendering never emits raw HTML or scripts —
 * output consists solely of allowlisted Card 2.0 elements.
 */

import { buildImageElement, renderDecisionControls } from './hitl-card.mjs';
import { validateDecisionRequest } from './hitl-protocol.mjs';
import { renderTableElements, validateTableSpec } from './table-card.mjs';

export const BLOCK_TYPES = Object.freeze([
  'summary',
  'table',
  'callout',
  'collapsible',
  'image',
  'divider',
  'actions',
]);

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

function renderBlock(block, depth) {
  switch (block.type) {
    case 'summary':
      return [{ tag: 'markdown', content: block.markdown }];

    case 'table':
      return renderTableElements(block.table);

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
        elements.push(...renderBlocks(block.blocks, depth + 1));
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

    default:
      // Unreachable after validation; fail closed anyway.
      throw new BlocksValidationError([
        issue('UNKNOWN_BLOCK_TYPE', '$', `unsupported block type "${block.type}"`),
      ]);
  }
}

function renderBlocks(blocks, depth) {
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
    elements.push(...renderBlock(block, depth));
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
