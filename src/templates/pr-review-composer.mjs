/**
 * Deterministic `pr-review` template block builders and layout rule tables
 * (ADR-CU-007).
 *
 * Extracted from `src/ui-composer.mjs` so the L4 UI composer stays
 * template-agnostic while `composeDecisionSurface` / `composeDecisionSurfaceSync`
 * remain backward-compatible facades for `pr-review` prepared evidence.
 */

import { MAX_BLOCK_MARKDOWN } from '../blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../im-capability.mjs';
import { capBlocksAtSchemaLimit, composeSurface, composeSurfaceSync } from '../ui-composer.mjs';
import { MIN_CHUNK_LIMIT, chunkMarkdown } from './markdown-chunk.mjs';

const CHUNK_OPTIONS = Object.freeze({ minLimit: MIN_CHUNK_LIMIT });

/**
 * Build the summary block (identical shape to the pr-review template).
 *
 * P1-1 (R3): the summary is caller-authored evidence — a tiny
 * max_block_markdown profile cannot hold it. The composer hard-caps the
 * markdown at the profile ∩ schema bound so validateBlocks ALWAYS returns
 * true; the renderer keeps the first lines visible.
 *
 * @param {object} input prepared template evidence
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object}
 */
export function summaryBlock(input, maxMarkdown) {
  const { pr, verdictSummary } = input;
  return {
    type: 'summary',
    markdown: [
      `**PR · ${pr.repo}#${pr.number}** — ${pr.title}`,
      `[查看 PR](${pr.url}) · \`${pr.headSha.slice(0, 12)}\``,
      '',
      verdictSummary,
    ]
      .join('\n')
      .slice(0, maxMarkdown),
  };
}

/**
 * CI callout (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object}
 */
export function ciCalloutBlock(input, maxMarkdown) {
  const tones = { passed: 'success', failed: 'danger', pending: 'warning', unknown: 'info' };
  return {
    type: 'callout',
    tone: tones[input.ciStatus.state] ?? 'info',
    title: `CI 状态 · ${input.ciStatus.state}`,
    markdown: String(input.ciStatus.summary ?? '').slice(0, maxMarkdown),
  };
}

/**
 * Review callout (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object}
 */
export function reviewCalloutBlock(input, maxMarkdown) {
  const tones = {
    approved: 'success',
    changes_requested: 'danger',
    commented: 'info',
    pending: 'warning',
  };
  const review = input.review;
  const lines = [];
  if (review.summary !== undefined) lines.push(review.summary);
  if (review.url !== undefined) lines.push(`[查看 Review](${review.url})`);
  if (lines.length === 0) lines.push(`Review 状态：${review.status}`);
  const titleParts = ['Review', review.status];
  if (review.reviewer !== undefined) titleParts.push(review.reviewer);
  return {
    type: 'callout',
    tone: tones[review.status] ?? 'info',
    title: titleParts.join(' · '),
    markdown: lines.join('\n\n').slice(0, maxMarkdown),
  };
}

/**
 * Checks table (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
export function checksTableBlock(input) {
  if (!Array.isArray(input.checks) || input.checks.length === 0) return null;
  const hasDetail = input.checks.some((check) => check.detail !== undefined);
  const columns = [
    { name: 'name', display_name: '检查项' },
    { name: 'status', display_name: '状态' },
  ];
  if (hasDetail) columns.push({ name: 'detail', display_name: '详情' });
  const rows = input.checks.map((check) => {
    const row = { name: check.name, status: check.status };
    if (hasDetail) row.detail = check.detail ?? '';
    return row;
  });
  return { type: 'table', table: { title: 'Checks', columns, rows } };
}

/**
 * Risk callout(s) (identical shape to the pr-review template, chunked).
 *
 * @param {object} input prepared template evidence
 * @param {number} chunkLimit markdown chunk limit
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object[]}
 */
export function riskCalloutBlocks(input, chunkLimit, maxMarkdown) {
  if (!Array.isArray(input.risks) || input.risks.length === 0) return [];
  // P1-4: keep whole risk ITEMS together — a tiny chunk limit must never slice
  // a single "- risk" line into separate callouts (a slice boundary landing
  // mid-line yields a blank or content-less markdown block that fails
  // validateBlocks). When the profile limit is smaller than one risk line,
  // merge ALL risks into ONE callout so the output stays valid (the renderer
  // truncates over-long markdown); callouts never multiply past the schema.
  // P1-1 (R3): the merged callout is hard-capped at maxMarkdown so a tiny
  // profile never emits an over-limit block.
  const lines = input.risks.map((risk) => `- ${risk}`);
  const minLine = lines.reduce((min, line) => Math.min(min, line.length), Infinity);
  if (chunkLimit < minLine) {
    const markdown = lines.join('\n').slice(0, maxMarkdown);
    return [
      {
        type: 'callout',
        tone: 'warning',
        title: '风险提示',
        markdown,
      },
    ];
  }
  const chunks = chunkMarkdown(lines.join('\n'), chunkLimit, CHUNK_OPTIONS);
  return chunks.map((markdown, index) => ({
    type: 'callout',
    tone: 'warning',
    title: chunks.length === 1 ? '风险提示' : `风险提示 (${index + 1}/${chunks.length})`,
    markdown: markdown.slice(0, maxMarkdown),
  }));
}

function collapseWhitespace(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Evidence collapsible(s) (identical shape to the pr-review template).
 *
 * P1-1 (R3): every emitted collapsible's markdown is hard-capped at
 * `Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN)` — a tiny profile
 * limit must never produce a block over the schema/profile bound, no matter
 * how long the evidence is.
 *
 * @param {object} input prepared template evidence
 * @param {number} chunkLimit markdown chunk limit
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object[]}
 */
export function evidenceCollapsibleBlocks(input, chunkLimit, maxMarkdown) {
  const evidenceParts = [];
  if (typeof input.planSummary === 'string') {
    const normalizedPlan = input.planSummary.replace(/\r\n?/g, '\n');
    if (normalizedPlan.trim() !== '') {
      evidenceParts.push(`### 实施计划\n\n${normalizedPlan.trim()}`);
    }
  }
  if (Array.isArray(input.changeHighlights) && input.changeHighlights.length > 0) {
    const bullets = input.changeHighlights.map((entry) => {
      const moduleText = collapseWhitespace(entry.module);
      const summaryText = collapseWhitespace(entry.summary);
      const filesSuffix =
        Array.isArray(entry.files) && entry.files.length > 0 ? `（文件：${entry.files.join(', ')}）` : '';
      return `- **${moduleText}**：${summaryText}${filesSuffix}`;
    });
    evidenceParts.push(`### 模块变更亮点\n\n${bullets.join('\n')}`);
  }
  if (input.diffSummary !== null && input.diffSummary !== undefined) {
    evidenceParts.push(`### Diff 摘要\n\n${input.diffSummary}`);
  }
  if (input.evidenceMarkdown !== null && input.evidenceMarkdown !== undefined) {
    evidenceParts.push(`### 完整证据\n\n${input.evidenceMarkdown}`);
  }
  if (evidenceParts.length === 0) return [];
  // P1-1: the chunk limit alone cannot guarantee per-block bounds when the
  // profile limit is below MIN_CHUNK_LIMIT (chunkMarkdown merges the whole
  // text into one block); derive a hard slice bound from the cap instead.
  const hardLimit = Math.max(1, Math.min(chunkLimit, maxMarkdown));
  const joined = evidenceParts.join('\n\n');
  const chunks =
    joined.length <= hardLimit
      ? [joined]
      : chunkMarkdown(joined, hardLimit, CHUNK_OPTIONS).map((chunk) => chunk.slice(0, maxMarkdown));
  return chunks.map((markdown, index) => ({
    type: 'collapsible',
    title:
      chunks.length === 1 ? '查看 Diff 摘要 / 完整证据' : `查看 Diff 摘要 / 完整证据 (${index + 1}/${chunks.length})`,
    expanded: false,
    markdown,
  }));
}

/**
 * review_bug_matrix block from prepared evidence (absent → no block). The
 * renderer derives the auto-summed total column and total row from the
 * validated cells — the composer never supplies sums.
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
export function reviewBugMatrixBlock(input) {
  const matrix = input.reviewBugMatrix;
  // P2-3b: review_links render under the bug matrix — without a matrix the
  // links would be silently dropped, so require the matrix to be present.
  if (!Array.isArray(matrix) || matrix.length === 0) return null;
  const block = { type: 'review_bug_matrix', categories: matrix };
  if (Array.isArray(input.reviewLinks) && input.reviewLinks.length > 0) {
    block.review_links = input.reviewLinks;
  }
  return block;
}

/**
 * review_round_matrix block from prepared evidence (absent → no block). The
 * renderer aggregates the validated round records deterministically.
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
export function reviewRoundMatrixBlock(input) {
  const rounds = input.reviewRounds;
  if (!Array.isArray(rounds) || rounds.length === 0) return null;
  const block = { type: 'review_round_matrix', rounds };
  if (Array.isArray(input.reviewLinks) && input.reviewLinks.length > 0) {
    block.review_links = input.reviewLinks;
  }
  return block;
}

/**
 * KPI metric_row block from prepared evidence (absent → no block).
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
function metricRowBlock(input) {
  if (!Array.isArray(input.metrics) || input.metrics.length < 2 || input.metrics.length > 4) {
    return null;
  }
  return {
    type: 'metric_row',
    items: input.metrics.map((item) => ({
      label: item.label,
      value: item.value,
      ...(item.delta !== undefined ? { delta: item.delta } : {}),
      ...(item.tone !== undefined ? { tone: item.tone } : {}),
    })),
  };
}

/**
 * Image blocks (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object[]}
 */
function imageBlocks(input) {
  if (!Array.isArray(input.request?.images)) return [];
  return input.request.images.map((image) => {
    const block = { type: 'image', img_key: image.img_key };
    if (image.alt !== undefined) block.alt = image.alt;
    return block;
  });
}

/**
 * Extra table blocks (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object[]}
 */
function tableBlocks(input) {
  if (!Array.isArray(input.request?.tables)) return [];
  return input.request.tables.map((table) => ({ type: 'table', table }));
}

/**
 * Merge review/risks/evidence into ONE collapsed collapsible (executive
 * density). The title names every folded slot so nothing disappears silently.
 *
 * @param {object} input prepared template evidence
 * @param {number} chunkLimit markdown chunk limit
 * @param {number} maxMarkdown per-block markdown cap (profile ∩ schema)
 * @returns {object[]|null}
 */
export function executiveFoldBlock(input, chunkLimit, maxMarkdown) {
  const parts = [];
  if (input.review !== null && input.review !== undefined) {
    const review = input.review;
    const lines = [];
    if (review.summary !== undefined) lines.push(review.summary);
    if (review.url !== undefined) lines.push(`[查看 Review](${review.url})`);
    if (lines.length === 0) lines.push(`Review 状态：${review.status}`);
    parts.push(`### Review\n\n${lines.join('\n\n')}`);
  }
  const risks = riskCalloutBlocks(input, chunkLimit, maxMarkdown);
  if (risks.length > 0) {
    parts.push(`### 风险提示\n\n${risks.map((risk) => risk.markdown).join('\n\n')}`);
  }
  const evidence = evidenceCollapsibleBlocks(input, chunkLimit, maxMarkdown);
  if (evidence.length > 0) {
    const texts = evidence.map((block) => block.markdown);
    parts.push(`### 证据\n\n${texts.join('\n\n')}`);
  }
  if (parts.length === 0) return null;
  // P1-4: emit ONE collapsible per chunk — keeping only markdown[0] silently
  // drops every later chunk (20k diff + 20k evidence lost all evidence).
  // Every chunk keeps the ordinal title so nothing disappears silently.
  // P1-1: the hard slice bound guarantees EVERY chunk fits the cap even when
  // the profile limit is below MIN_CHUNK_LIMIT (chunkMarkdown merges).
  const hardLimit = Math.max(1, Math.min(chunkLimit, maxMarkdown));
  const joined = parts.join('\n\n');
  const markdown =
    joined.length <= hardLimit
      ? [joined]
      : chunkMarkdown(joined, hardLimit, CHUNK_OPTIONS).map((chunk) => chunk.slice(0, maxMarkdown));
  return markdown.map((content, index) => ({
    type: 'collapsible',
    title:
      markdown.length === 1
        ? '查看 Review / 风险 / 证据'
        : `查看 Review / 风险 / 证据 (${index + 1}/${markdown.length})`,
    expanded: false,
    markdown: content,
  }));
}

/**
 * Deterministic core rule tables per layoutHint (ADR-CU-007).
 *
 * `detailed` reproduces the pr-review block sequence exactly:
 * summary → CI callout → review callout → checks table → risks callout(s) →
 * metric_row → review_bug_matrix → evidence collapsible(s) → images →
 * tables → actions.
 *
 * @param {object} input prepared template evidence
 * @param {string} layoutHint
 * @param {object} profile
 * @returns {object[]}
 */
export function composeCoreBlocks(input, layoutHint, profile) {
  // P1-7: chunkLimit must stay a positive forward-progress bound for ANY
  // legal profile (max_block_markdown 1..100_000). A raw subtraction goes
  // negative below 256 and deadlocks chunkMarkdown's loop.
  // P1-1 (R3): the effective per-block markdown cap is the profile limit
  // intersected with the schema constant — every emitted block must fit
  // Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN).
  const maxMarkdown = Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN);
  const chunkLimit = Math.max(1, profile.max_block_markdown - 256);
  const blocks = [];

  blocks.push(summaryBlock(input, maxMarkdown));

  // compact folds ALL callouts/tables/collapsibles away (ADR-CU-007 rule
  // table): summary → metric_row (if KPI evidence) → actions — no CI callout.
  if (layoutHint === 'compact') {
    const metricRow = metricRowBlock(input);
    if (metricRow) blocks.push(metricRow);
    blocks.push({ type: 'actions', request: input.request });
    return blocks;
  }

  blocks.push(ciCalloutBlock(input, maxMarkdown));

  if (input.review !== null && input.review !== undefined) {
    if (layoutHint === 'executive') {
      // executive keeps the CI callout but folds review into the single
      // collapsible below (ADR-CU-007 rule table).
    } else {
      blocks.push(reviewCalloutBlock(input, maxMarkdown));
    }
  }

  const checksTable = checksTableBlock(input);
  if (checksTable && layoutHint === 'detailed') blocks.push(checksTable);

  // executive folds risks into the single collapsible below (ADR-CU-007);
  // detailed keeps the standalone risk callout(s).
  if (layoutHint === 'detailed') {
    blocks.push(...riskCalloutBlocks(input, chunkLimit, maxMarkdown));
  }

  const metricRow = metricRowBlock(input);
  if (metricRow && layoutHint !== 'compact') blocks.push(metricRow);

  if (layoutHint === 'detailed') {
    const matrix = reviewBugMatrixBlock(input) ?? reviewRoundMatrixBlock(input);
    if (matrix) blocks.push(matrix);
  }

  if (layoutHint === 'executive') {
    const fold = executiveFoldBlock(input, chunkLimit, maxMarkdown);
    if (fold) blocks.push(...fold);
    blocks.push({ type: 'actions', request: input.request });
    return blocks;
  }

  blocks.push(...evidenceCollapsibleBlocks(input, chunkLimit, maxMarkdown));
  blocks.push(...imageBlocks(input));
  blocks.push(...tableBlocks(input));
  blocks.push({ type: 'actions', request: input.request });
  return blocks;
}

/**
 * Build schema-capped `pr-review` semantic blocks for `PrReviewTemplate.buildContentBlocks`.
 *
 * @param {object} input prepared template evidence
 * @param {{profile?: object, layoutHint?: string}} [options]
 * @returns {object[]}
 */
export function buildPrReviewBlocks(input, { profile = FEISHU_CARD_V2_PROFILE, layoutHint = 'detailed' } = {}) {
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  return capBlocksAtSchemaLimit(
    composeCoreBlocks(input, layoutHint, resolvedProfile),
    Math.min(resolvedProfile.max_block_markdown, MAX_BLOCK_MARKDOWN),
  );
}

/**
 * Synchronous PR-review decision surface facade (backward-compatible public API).
 *
 * @param {object} input template-prepared evidence (the `prepared` shape)
 * @param {{profile?: object, layoutHint?: string}} [options]
 * @returns {{blocks: object[], warnings: object[], source: 'core'}}
 */
export function composeDecisionSurfaceSync(input, options = {}) {
  return composeSurfaceSync(input, {
    ...options,
    buildCoreBlocks: composeCoreBlocks,
  });
}

/**
 * Asynchronous PR-review decision surface facade (backward-compatible public API).
 *
 * @param {object} input template-prepared evidence (the `prepared` shape)
 * @param {{profile?: object, layoutHint?: string, adapter?: object|string|null, timeoutMs?: number|null}} [options]
 * @returns {Promise<{blocks: object[], warnings: object[], source: 'core'|'adapter', adapter_name?: string}>}
 */
export function composeDecisionSurface(input, options = {}) {
  return composeSurface(input, {
    ...options,
    buildCoreBlocks: composeCoreBlocks,
  });
}
