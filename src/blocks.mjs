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
import { measureCardBudget } from './card-budget.mjs';
import { validateDecisionRequest } from './hitl-protocol.mjs';
import { renderTableElements, resolveTableLayoutMode, validateTableSpec } from './table-card.mjs';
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
  'review_round_matrix',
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
export const REVIEW_ROUNDS_MAX = 4;
export const REVIEW_ROUND_MAX = 999;
export const REVIEW_ROUND_COUNT_MAX = 1_000_000;
export const REVIEW_ROUND_VERDICTS = Object.freeze([
  'approved',
  'changes_requested',
  'commented',
  'pending',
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
  review_round_matrix: Object.freeze(['type', 'rounds', 'review_links']),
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

/**
 * R3 P1-3: a safe default header/config envelope reserved for callers that
 * add a real header AFTER the guarded render (external-template.mjs). It is
 * deliberately non-trivial (~150–250 bytes) so the degrade ladder reserves
 * the same envelope bytes a real header would cost.
 */
function defaultHeaderEnvelope() {
  return {
    title: {
      tag: 'plain_text',
      content: 'Template card',
    },
    template: 'blue',
  };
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

/**
 * Strict shared validation for `review_rounds[]` records (REQ-W35-001).
 * Returns true when the array is structurally valid and satisfies the
 * cumulative resolved <= cumulative discovered prefix invariant.
 */
function validateReviewRoundRecords(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(issue('INVALID_TYPE', path, 'must be an array of review round records'));
    return false;
  }
  if (value.length < 1 || value.length > REVIEW_ROUNDS_MAX) {
    errors.push(
      issue(
        'INVALID_LENGTH',
        path,
        `must contain between 1 and ${REVIEW_ROUNDS_MAX} review round records`,
      ),
    );
    return false;
  }
  const before = errors.length;
  const requiredKeys = ['round', 'verdict', 'p0', 'p1', 'p2', 'resolved', 'url'];
  const seenRounds = new Set();
  const structurallyValid = [];
  for (let index = 0; index < value.length; index += 1) {
    const recordPath = `${path}[${index}]`;
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      errors.push(issue('INVALID_TYPE', recordPath, 'sparse array holes are not allowed'));
      continue;
    }
    const record = value[index];
    if (!isPlainObject(record)) {
      errors.push(issue('INVALID_TYPE', recordPath, 'must be a plain object'));
      continue;
    }
    for (const key of Object.keys(record)) {
      if (!requiredKeys.includes(key)) {
        errors.push(
          issue('UNKNOWN_FIELD', `${recordPath}.${key}`, 'is not part of a review round record'),
        );
      }
    }
    let recordOk = true;
    for (const key of requiredKeys) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        errors.push(issue('INVALID_LENGTH', `${recordPath}.${key}`, 'is required'));
        recordOk = false;
      }
    }
    let roundValue = null;
    if (Object.prototype.hasOwnProperty.call(record, 'round')) {
      if (typeof record.round !== 'number' || !Number.isInteger(record.round)) {
        errors.push(issue('INVALID_TYPE', `${recordPath}.round`, 'must be an integer'));
        recordOk = false;
      } else if (record.round < 1 || record.round > REVIEW_ROUND_MAX) {
        errors.push(
          issue(
            'INVALID_COUNT',
            `${recordPath}.round`,
            `must be between 1 and ${REVIEW_ROUND_MAX}`,
          ),
        );
        recordOk = false;
      } else if (seenRounds.has(record.round)) {
        errors.push(
          issue('DUPLICATE_ROUND', `${recordPath}.round`, `duplicate round ${record.round}`),
        );
        recordOk = false;
      } else {
        seenRounds.add(record.round);
        roundValue = record.round;
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'verdict')) {
      if (typeof record.verdict !== 'string') {
        errors.push(issue('INVALID_TYPE', `${recordPath}.verdict`, 'must be a string'));
        recordOk = false;
      } else if (!REVIEW_ROUND_VERDICTS.includes(record.verdict)) {
        errors.push(
          issue(
            'INVALID_VERDICT',
            `${recordPath}.verdict`,
            `must be one of ${REVIEW_ROUND_VERDICTS.join(', ')}`,
          ),
        );
        recordOk = false;
      }
    }
    for (const key of ['p0', 'p1', 'p2']) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
      const count = record[key];
      if (typeof count !== 'number' || !Number.isInteger(count)) {
        errors.push(issue('INVALID_TYPE', `${recordPath}.${key}`, 'must be an integer'));
        recordOk = false;
      } else if (count < 0 || count > REVIEW_ROUND_COUNT_MAX) {
        errors.push(
          issue(
            'INVALID_COUNT',
            `${recordPath}.${key}`,
            `must be between 0 and ${REVIEW_ROUND_COUNT_MAX}`,
          ),
        );
        recordOk = false;
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'resolved')) {
      const resolved = record.resolved;
      if (!isPlainObject(resolved)) {
        errors.push(
          issue('INVALID_TYPE', `${recordPath}.resolved`, 'must be an object { p0, p1, p2 }'),
        );
        recordOk = false;
      } else {
        for (const key of Object.keys(resolved)) {
          if (!['p0', 'p1', 'p2'].includes(key)) {
            errors.push(
              issue('UNKNOWN_FIELD', `${recordPath}.resolved.${key}`, 'is not part of resolved counts'),
            );
          }
        }
        for (const key of ['p0', 'p1', 'p2']) {
          if (!Object.prototype.hasOwnProperty.call(resolved, key)) {
            errors.push(issue('INVALID_LENGTH', `${recordPath}.resolved.${key}`, 'is required'));
            recordOk = false;
            continue;
          }
          const count = resolved[key];
          if (typeof count !== 'number' || !Number.isInteger(count)) {
            errors.push(
              issue('INVALID_TYPE', `${recordPath}.resolved.${key}`, 'must be an integer'),
            );
            recordOk = false;
          } else if (count < 0 || count > REVIEW_ROUND_COUNT_MAX) {
            errors.push(
              issue(
                'INVALID_COUNT',
                `${recordPath}.resolved.${key}`,
                `must be between 0 and ${REVIEW_ROUND_COUNT_MAX}`,
              ),
            );
            recordOk = false;
          }
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'url')) {
      if (typeof record.url !== 'string') {
        errors.push(issue('INVALID_TYPE', `${recordPath}.url`, 'must be a string'));
        recordOk = false;
      } else if (!isHttpUrl(record.url)) {
        errors.push(
          issue('INVALID_URL', `${recordPath}.url`, 'must be an http(s) URL <= 2000 chars'),
        );
        recordOk = false;
      }
    }
    if (recordOk && roundValue !== null) {
      structurallyValid.push({ ...record, __path: recordPath });
    }
  }
  if (errors.length !== before || structurallyValid.length !== value.length) return false;
  const sorted = [...structurallyValid].sort((a, b) => a.round - b.round);
  const discovered = { p0: 0, p1: 0, p2: 0 };
  const resolved = { p0: 0, p1: 0, p2: 0 };
  for (const record of sorted) {
    for (const severity of ['p0', 'p1', 'p2']) {
      discovered[severity] += record[severity];
      resolved[severity] += record.resolved[severity];
      if (resolved[severity] > discovered[severity]) {
        errors.push(
          issue(
            'RESOLVED_EXCEEDS_DISCOVERED',
            record.__path,
            `cumulative resolved ${severity} exceeds cumulative discovered at round ${record.round}`,
          ),
        );
        return false;
      }
    }
  }
  return true;
}

function validateReviewLinksInto(errors, links, path) {
  if (links === undefined) return;
  if (!Array.isArray(links)) {
    errors.push(issue('INVALID_TYPE', path, 'must be an array'));
    return;
  }
  links.forEach((link, index) => {
    const linkPath = `${path}[${index}]`;
    if (!Object.prototype.hasOwnProperty.call(links, index)) {
      errors.push(issue('INVALID_TYPE', linkPath, 'sparse array holes are not allowed'));
      return;
    }
    if (!isPlainObject(link)) {
      errors.push(issue('INVALID_TYPE', linkPath, 'must be a plain object'));
      return;
    }
    for (const key of Object.keys(link)) {
      if (!['label', 'url'].includes(key)) {
        errors.push(issue('UNKNOWN_FIELD', `${linkPath}.${key}`, 'is not part of a review link'));
      }
    }
    checkString(errors, link.label, `${linkPath}.label`, { max: REVIEW_LINK_LABEL_MAX });
    checkString(errors, link.url, `${linkPath}.url`, { max: REVIEW_LINK_URL_MAX });
  });
}

/**
 * Deterministic `review_rounds[]` aggregator (REQ-W35-002). Sorts rounds
 * ascending by `round`, computes per-round discovered/resolved rows, cumulative
 * totals, and the terminal remaining row. Throws BlocksValidationError with
 * code RESOLVED_EXCEEDS_DISCOVERED when any ascending prefix resolves more
 * defects than cumulative discovered for a severity.
 *
 * @param {object[]} rounds validated review round records
 * @returns {object} aggregation result with summaryText
 */
export function aggregateReviewRounds(rounds) {
  const sorted = [...rounds].sort((a, b) => a.round - b.round);
  const cumulativeD = { p0: 0, p1: 0, p2: 0 };
  const cumulativeR = { p0: 0, p1: 0, p2: 0 };
  const rows = [];
  const normalizedRounds = [];
  for (const record of sorted) {
    const nextD = {
      p0: cumulativeD.p0 + record.p0,
      p1: cumulativeD.p1 + record.p1,
      p2: cumulativeD.p2 + record.p2,
    };
    const nextR = {
      p0: cumulativeR.p0 + record.resolved.p0,
      p1: cumulativeR.p1 + record.resolved.p1,
      p2: cumulativeR.p2 + record.resolved.p2,
    };
    for (const severity of ['p0', 'p1', 'p2']) {
      if (nextR[severity] > nextD[severity]) {
        const error = new BlocksValidationError([
          issue(
            'RESOLVED_EXCEEDS_DISCOVERED',
            `$.rounds[round=${record.round}]`,
            `cumulative resolved ${severity} exceeds cumulative discovered at round ${record.round}`,
          ),
        ]);
        error.code = 'RESOLVED_EXCEEDS_DISCOVERED';
        throw error;
      }
    }
    const discoveredRow = {
      category: `第 ${record.round} 轮发现`,
      p0: record.p0,
      p1: record.p1,
      p2: record.p2,
      total: record.p0 + record.p1 + record.p2,
    };
    const resolvedRow = {
      category: `第 ${record.round} 轮已解决`,
      p0: record.resolved.p0,
      p1: record.resolved.p1,
      p2: record.resolved.p2,
      total: record.resolved.p0 + record.resolved.p1 + record.resolved.p2,
    };
    rows.push(discoveredRow, resolvedRow);
    normalizedRounds.push({
      round: record.round,
      verdict: record.verdict,
      url: record.url,
      discovered: {
        p0: record.p0,
        p1: record.p1,
        p2: record.p2,
        total: discoveredRow.total,
      },
      resolved: {
        p0: record.resolved.p0,
        p1: record.resolved.p1,
        p2: record.resolved.p2,
        total: resolvedRow.total,
      },
    });
    Object.assign(cumulativeD, nextD);
    Object.assign(cumulativeR, nextR);
  }
  const remaining = {
    p0: cumulativeD.p0 - cumulativeR.p0,
    p1: cumulativeD.p1 - cumulativeR.p1,
    p2: cumulativeD.p2 - cumulativeR.p2,
  };
  remaining.total = remaining.p0 + remaining.p1 + remaining.p2;
  rows.push({
    category: '最终剩余',
    p0: remaining.p0,
    p1: remaining.p1,
    p2: remaining.p2,
    total: remaining.total,
  });
  const cumulativeDiscovered = {
    ...cumulativeD,
    total: cumulativeD.p0 + cumulativeD.p1 + cumulativeD.p2,
  };
  const cumulativeResolved = {
    ...cumulativeR,
    total: cumulativeR.p0 + cumulativeR.p1 + cumulativeR.p2,
  };
  const roundCount = normalizedRounds.length;
  const summaryText =
    `**评审轮次汇总**：共 ${roundCount} 轮；` +
    `累计发现 P0 ${cumulativeDiscovered.p0} / P1 ${cumulativeDiscovered.p1} / P2 ${cumulativeDiscovered.p2}（合计 ${cumulativeDiscovered.total}）；` +
    `累计已解决 P0 ${cumulativeResolved.p0} / P1 ${cumulativeResolved.p1} / P2 ${cumulativeResolved.p2}（合计 ${cumulativeResolved.total}）；` +
    `最终剩余 P0 ${remaining.p0} / P1 ${remaining.p1} / P2 ${remaining.p2}（合计 ${remaining.total}）。`;
  return {
    roundCount,
    rounds: normalizedRounds,
    cumulativeDiscovered,
    cumulativeResolved,
    remaining,
    rows,
    summaryText,
  };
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

    case 'review_round_matrix': {
      if (!Object.prototype.hasOwnProperty.call(block, 'rounds') || block.rounds === undefined) {
        errors.push(issue('INVALID_LENGTH', `${path}.rounds`, 'is required'));
        break;
      }
      validateReviewRoundRecords(block.rounds, `${path}.rounds`, errors);
      validateReviewLinksInto(errors, block.review_links, `${path}.review_links`);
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

    case 'table': {
      const tableIndex = options.tableCounter ? options.tableCounter.count++ : 0;
      return renderTableElements(block.table, {
        profile,
        warnings: warnings ?? undefined,
        table_index: tableIndex,
        // Native Card 2.0 tables are only valid in root body.elements; any
        // table nested inside collapsible_panel/column_set must fall back to
        // kv_cards so Feishu never receives a nested `table` tag.
        force_kv_cards: depth > 0,
      });
    }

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
        // R2 P2-2: tone is rendered visibly (icon + word) instead of being
        // validated-only.
        const delta = item.delta ? ` (${item.delta})` : '';
        const toneEmoji = {
          warning: '⚠️',
          success: '✅',
          danger: '🚨',
          info: 'ℹ️',
        }[item.tone] ?? '';
        const text = { tag: 'markdown', content: `**${item.value}**${delta}` };
        return {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          elements: [
            {
              tag: 'markdown',
              content: item.tone
                ? `**${item.label}** ${toneEmoji} ${item.tone}`
                : `**${item.label}**`,
            },
            text,
          ],
        };
      });
      return [
        {
          tag: 'column_set',
          flex_mode: block.items.length === 2 ? 'bisect' : 'trisect',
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
      // detail block collapses so the card stays readable. R2 P2-1: the
      // collapse threshold reads the profile limit, not a literal constant.
      const detailCollapseThreshold = profile.max_block_markdown - 256;
      const elements = [{ tag: 'markdown', content: lines.join('\n') }];
      if (typeof block.details === 'string' && block.details.length > 0) {
        if (block.details.length >= detailCollapseThreshold) {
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
      return renderReviewBugMatrix(
        block,
        profile,
        warnings,
        options.tableCounter ?? null,
        depth > 0,
      );
    }

    case 'review_round_matrix': {
      return renderReviewRoundMatrix(
        block,
        profile,
        warnings,
        options.tableCounter ?? null,
        depth > 0,
      );
    }

    default:
      // Unreachable after validation; fail closed anyway.
      throw new BlocksValidationError([
        issue('UNKNOWN_BLOCK_TYPE', '$', `unsupported block type "${block.type}"`),
      ]);
  }
}

/**
 * R2 P2-4: fully escape a rejected link label so Feishu renders it as plain
 * text — bold/italic/underline markers and HTML angle brackets are neutralized.
 */
function escapeRejectedLabel(text) {
  return String(text ?? '')
    .replace(/\*\*/g, '')
    .replace(/(?<!\*)\*(?!\*)/g, '')
    .replace(/(?<!_)_(?!_)/g, '')
    .replace(/~~/g, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderReviewBugMatrix(
  block,
  profile = FEISHU_CARD_V2_PROFILE,
  warnings = null,
  tableCounter = null,
  forceKvCards = false,
) {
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
  const tableIndex = tableCounter ? tableCounter.count++ : 0;
  const elements = renderTableElements(tableSpec, {
    profile,
    warnings: warnings ?? undefined,
    table_index: tableIndex,
    force_kv_cards: forceKvCards,
  });
  if (block.review_links !== undefined && Array.isArray(block.review_links)) {
    // P2-5: never silently drop a link label — unsafe URLs render label-only
    // and push a structured warning instead of vanishing. R2 P2-4: rejected
    // labels are fully escaped (bold/italic/underline markers + HTML).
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
        return `- ${escapeRejectedLabel(link.label)}`;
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

/**
 * Render the `review_round_matrix` safe semantic block (REQ-W35-003):
 * summary markdown + a five-column Card 2.0 table delegated to the existing
 * table renderer/layout resolver (never forcing `mode`) + review links.
 *
 * @param {object} block
 * @param {object} [profile]
 * @param {object[]|null} [warnings]
 * @returns {object[]} Card 2.0 elements
 */
export function renderReviewRoundMatrix(
  block,
  profile = FEISHU_CARD_V2_PROFILE,
  warnings = null,
  tableCounter = null,
  forceKvCards = false,
) {
  const aggregation = aggregateReviewRounds(block.rounds ?? []);
  const activeProfile =
    profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
  const elements = [{ tag: 'markdown', content: aggregation.summaryText }];
  const tableSpec = {
    columns: [
      { name: 'category', display_name: '缺陷类别', data_type: 'text' },
      { name: 'p0', display_name: 'P0', data_type: 'number' },
      { name: 'p1', display_name: 'P1', data_type: 'number' },
      { name: 'p2', display_name: 'P2', data_type: 'number' },
      { name: 'total', display_name: '合计', data_type: 'number' },
    ],
    rows: aggregation.rows,
    page_size: aggregation.rows.length,
    row_height: 'low',
  };
  const tableIndex = tableCounter ? tableCounter.count++ : 0;
  const resolvedMode = resolveTableLayoutMode(tableSpec, activeProfile, {
    table_index: tableIndex,
  });
  if (resolvedMode !== 'native_table' && Array.isArray(warnings)) {
    warnings.push({
      code: 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED',
      message:
        'Review round matrix cells exceed the active capability profile limits; rendered with the resolved fallback layout.',
      suggestion:
        'Enable native tables or raise table.hard_limits in the capability profile to keep the native table.',
    });
  }
  elements.push(
    ...renderTableElements(tableSpec, {
      profile: activeProfile,
      warnings: warnings ?? undefined,
      table_index: tableIndex,
      force_kv_cards: forceKvCards,
    }),
  );
  const lines = [];
  for (const round of aggregation.rounds) {
    if (isHttpUrl(round.url)) {
      lines.push(`- [R${round.round} · ${round.verdict}](${round.url})`);
    } else {
      if (Array.isArray(warnings)) {
        warnings.push({
          code: 'UNSAFE_REVIEW_LINK_REJECTED',
          message: `Rejected unsafe review link URL "${String(round.url).slice(0, 64)}"`,
          suggestion: 'Use an http:// or https:// URL in review_rounds[].url.',
        });
      }
      lines.push(`- ${escapeRejectedLabel(`R${round.round} · ${round.verdict}`)}`);
    }
  }
  if (Array.isArray(block.review_links)) {
    for (const link of block.review_links) {
      if (isHttpUrl(link.url)) {
        lines.push(`- [${link.label}](${link.url})`);
      } else {
        if (Array.isArray(warnings)) {
          warnings.push({
            code: 'UNSAFE_REVIEW_LINK_REJECTED',
            message: `Rejected unsafe review link URL "${String(link.url).slice(0, 64)}"`,
            suggestion: 'Use an http:// or https:// URL in review_links.',
          });
        }
        lines.push(`- ${escapeRejectedLabel(link.label)}`);
      }
    }
  }
  if (lines.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**评审链接**\n${lines.join('\n')}`,
    });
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
export function renderBlocksToElements(blocks, options = {}) {
  const result = validateBlocks(blocks);
  if (!result.ok) throw new BlocksValidationError(result.errors);
  const warnings = Array.isArray(options?.warnings) ? options.warnings : [];
  return renderBlocks(blocks, 0, {
    profile: options?.profile,
    warnings,
    tableCounter: { count: 0 },
  });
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
 * Normalize one markdown content leaf, collecting fold entries into
 * `foldedSink`. R2 P2-5: descends into nested passive markdown inside
 * collapsible_panel.elements and column_set columns.
 *
 * @param {object} element a card element (markdown or container)
 * @param {object} profile
 * @param {object[]} warnings
 * @param {object[]} foldedSink
 * @returns {object} element with normalized markdown
 */
function normalizeMarkdownElement(element, profile, warnings, foldedSink) {
  if (element === null || typeof element !== 'object') return element;
  if (element.tag === 'markdown') {
    const normalized = normalizeMarkdownForCard(element.content, {
      profile,
      warnings,
      folded: foldedSink,
    });
    return { tag: 'markdown', content: normalized.text };
  }
  if (Array.isArray(element.elements) && element.tag === 'collapsible_panel') {
    return {
      ...element,
      elements: element.elements.map((child) =>
        normalizeMarkdownElement(child, profile, warnings, foldedSink),
      ),
    };
  }
  if (Array.isArray(element.columns)) {
    return {
      ...element,
      columns: element.columns.map((column) =>
        Array.isArray(column?.elements)
          ? {
              ...column,
              elements: column.elements.map((child) =>
                normalizeMarkdownElement(child, profile, warnings, foldedSink),
              ),
            }
          : column,
      ),
    };
  }
  return element;
}

/**
 * Substitute folded placeholders inside one markdown element's lines
 * (R2 P1-1: exact placeholder match, not a cursor).
 *
 * @param {object} element markdown element
 * @param {Array<{placeholder: string, content: string, chars: number}>} folded
 * @returns {object[]} card elements (markdown + panels)
 */
function substituteFoldedInMarkdown(element, folded) {
  const panels = foldedEntriesToPanelElements(folded);
  const panelByPlaceholder = new Map(folded.map((entry, index) => [entry.placeholder, panels[index]]));
  const lines = element.content.split('\n');
  const output = [];
  for (const line of lines) {
    if (panelByPlaceholder.has(line)) {
      output.push(panelByPlaceholder.get(line));
    } else {
      output.push(line);
    }
  }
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
  return content;
}

/**
 * Substitute folded placeholders inside a container element's nested
 * markdown children (collapsible_panel.elements, column_set columns).
 * Returns the element unchanged when nothing matches.
 *
 * @param {object} element a card element (container or leaf)
 * @param {Array<{placeholder: string, content: string, chars: number}>} folded
 * @returns {object} element with nested placeholders substituted
 */
function substituteFoldedNested(element, folded) {
  if (element === null || typeof element !== 'object' || folded.length === 0) {
    return element;
  }
  const substituteInArray = (items) =>
    items.flatMap((item) => {
      if (item === null || typeof item !== 'object') return [item];
      if (item.tag === 'markdown') return substituteFoldedInMarkdown(item, folded);
      return [substituteFoldedNested(item, folded)];
    });
  if (Array.isArray(element.elements)) {
    return { ...element, elements: substituteInArray(element.elements) };
  }
  if (Array.isArray(element.columns)) {
    return {
      ...element,
      columns: element.columns.map((column) =>
        Array.isArray(column?.elements)
          ? { ...column, elements: substituteInArray(column.elements) }
          : column,
      ),
    };
  }
  return element;
}

/**
 * Guarded compile path (02 3.2, frozen return shape): render blocks,
 * optionally normalize markdown first, then run the budget guard.
 * Returns { elements: object[], warnings: object[] } — the frozen
 * contract, self-validating input blocks fail-closed.
 *
 * @param {unknown} blocks
 * @param {{profile?: object, applyBudgetGuard?: boolean, warnings?: object[], folded?: object[], header?: object|null, config?: object|null}} [options]
 * @returns {{elements: object[], warnings: object[]}}
 */
export function renderBlocksToElementsGuarded(blocks, options = {}) {
  const {
    profile = FEISHU_CARD_V2_PROFILE,
    applyBudgetGuard = true,
    warnings = [],
    folded = [],
    header = null,
    config = null,
  } = options;

  // R2 P2-7: self-validate input blocks fail-closed before rendering.
  const validation = validateBlocks(blocks);
  if (!validation.ok) throw new BlocksValidationError(validation.errors);

  // When the caller pre-normalized block markdown and collected folded[]
  // (e.g. external-template.mjs), use those entries directly — do NOT
  // re-normalize (which would create duplicate folds).
  const preFolded = Array.isArray(folded) && folded.length > 0 ? folded : null;

  // Render blocks into elements
  const elements = renderBlocks(blocks, 0, {
    profile,
    warnings,
    tableCounter: { count: 0 },
  });

  // Build card wrapper (budget guard measures the real card shape). R3 P1-3:
  // when the caller supplies the real header/config (external-template does),
  // guard against that envelope; otherwise reserve a safe default header/config
  // envelope so a caller-added header never silently overflows the budget.
  const card = {
    schema: '2.0',
    config: isPlainObject(config) ? structuredClone(config) : { width_mode: 'fill', update_multi: true },
    header: isPlainObject(header) ? structuredClone(header) : defaultHeaderEnvelope(),
    body: { elements },
  };

  // Normalize + fold oversized markdown blocks (only when not pre-folded).
  // R2 P2-5: descends into nested passive markdown inside collapsible_panel
  // and column_set columns.
  let normalizedFolded = [];
  let newElements = elements;
  if (!preFolded) {
    normalizedFolded = [];
    newElements = elements.map((element) =>
      normalizeMarkdownElement(element, profile, warnings, normalizedFolded),
    );
  } else {
    normalizedFolded = preFolded;
  }

  // Substitute folded placeholders with collapsible_panel elements
  // (exact placeholder match — never a sequential cursor). R2 P2-5: the
  // substitution descends into nested containers (collapsible_panel.elements,
  // column_set columns) so pre-folded content nested inside a block is also
  // substituted, not left as a literal placeholder.
  const finalElements = [];
  for (const element of newElements) {
    if (element.tag === 'markdown' && normalizedFolded.length > 0) {
      finalElements.push(...substituteFoldedInMarkdown(element, normalizedFolded));
    } else {
      finalElements.push(substituteFoldedNested(element, normalizedFolded));
    }
  }

  card.body.elements = finalElements;

  // Run budget guard. R2 P2-6: panels produced by the normalizer are the
  // primary content, not an appendix — never fold them into "附录已折叠".
  // Rung 4 shrinks their inner markdown instead (they stay in place).
  const primaryPanels = finalElements.filter((el) => el.tag === 'collapsible_panel');
  if (applyBudgetGuard) {
    if (primaryPanels.length > 0) {
      // Lift normalizer panels out of rung 1's fold candidates only; rung 4
      // still measures and shrinks the full card including them.
      const candidate = {
        ...card,
        body: {
          elements: finalElements.map((el) =>
            el.tag === 'collapsible_panel' ? { ...el, __primaryPanel: true } : el,
          ),
        },
      };
      const degraded = degradeCardBudget(candidate, profile);
      card.body.elements = degraded.card.body.elements.map((el) => {
        if (el && typeof el === 'object' && el.__primaryPanel) {
          const { __primaryPanel, ...panel } = el;
          return panel;
        }
        return el;
      });
      for (const w of degraded.warnings) warnings.push(w);
    } else {
      const degraded = degradeCardBudget(card, profile);
      card.body.elements = degraded.card.body.elements;
      for (const w of degraded.warnings) warnings.push(w);
    }
    // R3 P2-1: exactly ONE CARD_BUDGET_UNFIT — degradeCardBudget already
    // emits it when its own re-measure says unfittable; only backfill when
    // the degrade ladder stayed silent (e.g. interactive-only overflow).
    const measure = measureCardBudget(card, profile);
    const alreadyUnfit = warnings.some(
      (w) => w.code === 'CARD_BUDGET_UNFIT',
    );
    if (measure.over_budget && !alreadyUnfit) {
      warnings.push({
        code: 'CARD_BUDGET_UNFIT',
        message: `card still exceeds the profile budget after degradation (${measure.byte_length} bytes / ${measure.element_count} elements)`,
        suggestion: 'Reduce passive card content (appendices, tables, code blocks) — interactive decision controls cannot be folded.',
        bytes_over: measure.bytes_over,
        elements_over: measure.elements_over,
      });
    }
  }

  // Frozen 02 3.2 return shape: { elements, warnings } — no invented keys.
  return { elements: card.body.elements, warnings };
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
        { $ref: '#/$defs/review_round_matrix' },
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
    review_round_matrix: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'rounds'],
      properties: {
        type: { const: 'review_round_matrix' },
        rounds: {
          type: 'array',
          minItems: 1,
          maxItems: REVIEW_ROUNDS_MAX,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['round', 'verdict', 'p0', 'p1', 'p2', 'resolved', 'url'],
            properties: {
              round: { type: 'integer', minimum: 1, maximum: REVIEW_ROUND_MAX },
              verdict: { enum: [...REVIEW_ROUND_VERDICTS] },
              p0: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
              p1: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
              p2: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
              resolved: {
                type: 'object',
                additionalProperties: false,
                required: ['p0', 'p1', 'p2'],
                properties: {
                  p0: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
                  p1: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
                  p2: { type: 'integer', minimum: 0, maximum: REVIEW_ROUND_COUNT_MAX },
                },
              },
              url: { type: 'string', format: 'uri', minLength: 1, maxLength: REVIEW_LINK_URL_MAX },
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
                enum: ['text', 'lark_md', 'number', 'markdown', 'options'],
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
        page_size: { type: 'integer', minimum: 1, maximum: 10, default: 10 },
        row_height: {
          description:
            'Row height preset (low/middle/high/auto), legacy alias medium (rendered as middle), or an explicit 32px..124px height.',
          anyOf: [
            { enum: ['low', 'middle', 'high', 'auto', 'medium'] },
            { type: 'string', pattern: '^(?:3[2-9]|[4-9]\\d|1[01]\\d|12[0-4])px$' },
          ],
          default: 'auto',
        },
        row_max_height: {
          type: 'string',
          pattern: '^(?:3[2-9]|[4-9]\\d|[1-9]\\d{2})px$',
        },
        freeze_first_column: { type: 'boolean' },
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
