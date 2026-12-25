/**
 * Review-domain block validation, cross-round aggregation, and Card 2.0
 * matrix rendering (`review_bug_matrix` and `review_round_matrix`).
 *
 * Extracted from `src/blocks.mjs` so the generic block IR stays decoupled from
 * PR-review defect-tracking and round-aggregation domain rules.
 */

import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';
import { BlocksValidationError } from './internal/blocks-error.mjs';
import { checkString, isHttpUrl, isPlainObject, issue } from './internal/utils.mjs';
import { renderTableElements, resolveTableLayoutMode } from './table-card.mjs';

export const REVIEW_BUG_MATRIX_MAX_CATEGORIES = 12;
export const MATRIX_CATEGORY_MAX = 200;
export const REVIEW_LINK_LABEL_MAX = 200;
export const REVIEW_LINK_URL_MAX = 2000;
export const REVIEW_ROUNDS_MAX = 4;
export const REVIEW_ROUND_MAX = 999;
export const REVIEW_ROUND_COUNT_MAX = 1_000_000;
export const REVIEW_ROUND_VERDICTS = Object.freeze(['approved', 'changes_requested', 'commented', 'pending']);

/**
 * Validate `review_links[]` entries into `errors`.
 *
 * @param {object[]} errors
 * @param {unknown} links
 * @param {string} path
 */
export function validateReviewLinksInto(errors, links, path) {
  if (links === undefined) return;
  if (!Array.isArray(links)) {
    errors.push(issue('INVALID_TYPE', path, 'must be an array'));
    return;
  }
  links.forEach((link, index) => {
    const linkPath = `${path}[${index}]`;
    if (!Object.hasOwn(links, index)) {
      errors.push(issue('INVALID_TYPE', linkPath, 'sparse array holes are not allowed'));
      return;
    }
    if (!isPlainObject(link, { allowNullPrototype: false })) {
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
 * Validate a `review_bug_matrix` block's domain fields into `errors`.
 *
 * @param {object} block
 * @param {string} path
 * @param {object[]} errors
 */
export function validateReviewBugMatrixBlock(block, path, errors) {
  if (!Array.isArray(block.categories)) {
    errors.push(issue('INVALID_TYPE', `${path}.categories`, 'must be an array'));
    return;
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
    if (!isPlainObject(category, { allowNullPrototype: false })) {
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
        errors.push(issue('INVALID_CONTENT', `${categoryPath}.${key}`, 'must be a non-negative integer'));
      }
    }
  });
  validateReviewLinksInto(errors, block.review_links, `${path}.review_links`);
}

/**
 * Strict shared validation for `review_rounds[]` records (REQ-W35-001).
 * Returns true when the array is structurally valid and satisfies the
 * cumulative resolved <= cumulative discovered prefix invariant.
 *
 * @param {unknown} value
 * @param {string} path
 * @param {object[]} errors
 * @returns {boolean}
 */
export function validateReviewRoundRecords(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push(issue('INVALID_TYPE', path, 'must be an array of review round records'));
    return false;
  }
  if (value.length < 1 || value.length > REVIEW_ROUNDS_MAX) {
    errors.push(issue('INVALID_LENGTH', path, `must contain between 1 and ${REVIEW_ROUNDS_MAX} review round records`));
    return false;
  }
  const before = errors.length;
  const requiredKeys = ['round', 'verdict', 'p0', 'p1', 'p2', 'resolved', 'url'];
  const seenRounds = new Set();
  const structurallyValid = [];
  for (let index = 0; index < value.length; index += 1) {
    const recordPath = `${path}[${index}]`;
    if (!Object.hasOwn(value, index)) {
      errors.push(issue('INVALID_TYPE', recordPath, 'sparse array holes are not allowed'));
      continue;
    }
    const record = value[index];
    if (!isPlainObject(record, { allowNullPrototype: false })) {
      errors.push(issue('INVALID_TYPE', recordPath, 'must be a plain object'));
      continue;
    }
    for (const key of Object.keys(record)) {
      if (!requiredKeys.includes(key)) {
        errors.push(issue('UNKNOWN_FIELD', `${recordPath}.${key}`, 'is not part of a review round record'));
      }
    }
    let recordOk = true;
    for (const key of requiredKeys) {
      if (!Object.hasOwn(record, key)) {
        errors.push(issue('INVALID_LENGTH', `${recordPath}.${key}`, 'is required'));
        recordOk = false;
      }
    }
    let roundValue = null;
    if (Object.hasOwn(record, 'round')) {
      if (typeof record.round !== 'number' || !Number.isInteger(record.round)) {
        errors.push(issue('INVALID_TYPE', `${recordPath}.round`, 'must be an integer'));
        recordOk = false;
      } else if (record.round < 1 || record.round > REVIEW_ROUND_MAX) {
        errors.push(issue('INVALID_COUNT', `${recordPath}.round`, `must be between 1 and ${REVIEW_ROUND_MAX}`));
        recordOk = false;
      } else if (seenRounds.has(record.round)) {
        errors.push(issue('DUPLICATE_ROUND', `${recordPath}.round`, `duplicate round ${record.round}`));
        recordOk = false;
      } else {
        seenRounds.add(record.round);
        roundValue = record.round;
      }
    }
    if (Object.hasOwn(record, 'verdict')) {
      if (typeof record.verdict !== 'string') {
        errors.push(issue('INVALID_TYPE', `${recordPath}.verdict`, 'must be a string'));
        recordOk = false;
      } else if (!REVIEW_ROUND_VERDICTS.includes(record.verdict)) {
        errors.push(
          issue('INVALID_VERDICT', `${recordPath}.verdict`, `must be one of ${REVIEW_ROUND_VERDICTS.join(', ')}`),
        );
        recordOk = false;
      }
    }
    for (const key of ['p0', 'p1', 'p2']) {
      if (!Object.hasOwn(record, key)) continue;
      const count = record[key];
      if (typeof count !== 'number' || !Number.isInteger(count)) {
        errors.push(issue('INVALID_TYPE', `${recordPath}.${key}`, 'must be an integer'));
        recordOk = false;
      } else if (count < 0 || count > REVIEW_ROUND_COUNT_MAX) {
        errors.push(issue('INVALID_COUNT', `${recordPath}.${key}`, `must be between 0 and ${REVIEW_ROUND_COUNT_MAX}`));
        recordOk = false;
      }
    }
    if (Object.hasOwn(record, 'resolved')) {
      const resolved = record.resolved;
      if (!isPlainObject(resolved, { allowNullPrototype: false })) {
        errors.push(issue('INVALID_TYPE', `${recordPath}.resolved`, 'must be an object { p0, p1, p2 }'));
        recordOk = false;
      } else {
        for (const key of Object.keys(resolved)) {
          if (!['p0', 'p1', 'p2'].includes(key)) {
            errors.push(issue('UNKNOWN_FIELD', `${recordPath}.resolved.${key}`, 'is not part of resolved counts'));
          }
        }
        for (const key of ['p0', 'p1', 'p2']) {
          if (!Object.hasOwn(resolved, key)) {
            errors.push(issue('INVALID_LENGTH', `${recordPath}.resolved.${key}`, 'is required'));
            recordOk = false;
            continue;
          }
          const count = resolved[key];
          if (typeof count !== 'number' || !Number.isInteger(count)) {
            errors.push(issue('INVALID_TYPE', `${recordPath}.resolved.${key}`, 'must be an integer'));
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
    if (Object.hasOwn(record, 'url')) {
      if (typeof record.url !== 'string') {
        errors.push(issue('INVALID_TYPE', `${recordPath}.url`, 'must be a string'));
        recordOk = false;
      } else if (!isHttpUrl(record.url)) {
        errors.push(issue('INVALID_URL', `${recordPath}.url`, 'must be an http(s) URL <= 2000 chars'));
        recordOk = false;
      }
    }
    if (recordOk && roundValue !== null) {
      structurallyValid.push({ ...record, __path: recordPath });
    }
  }
  if (errors.length !== before || structurallyValid.length !== value.length) return false;
  /** @type {any[]} */
  const sorted = [...structurallyValid].sort((a, b) => /** @type {any} */ (a).round - /** @type {any} */ (b).round);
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
        /** @type {any} */ (error).code = 'RESOLVED_EXCEEDS_DISCOVERED';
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

/**
 * Render the `review_bug_matrix` safe semantic block into Card 2.0 elements.
 *
 * @param {object} block
 * @param {object} [profile]
 * @param {object[]|null} [warnings]
 * @param {{ count: number }|null} [tableCounter]
 * @param {boolean} [forceKvCards]
 * @returns {object[]} Card 2.0 elements
 */
export function renderReviewBugMatrix(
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
 * @param {{ count: number }|null} [tableCounter]
 * @param {boolean} [forceKvCards]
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
  const activeProfile = profile === undefined || profile === null ? FEISHU_CARD_V2_PROFILE : profile;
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
      suggestion: 'Enable native tables or raise table.hard_limits in the capability profile to keep the native table.',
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
