/**
 * Deterministic UI Composer + ComposerAdapter extension seam for
 * `agent-lark-ui` (v0.9.0 Slice 2, ADR-CU-007 / ADR-CU-008).
 *
 * The core is a pure rule-based function of `(input, profile, layoutHint)`:
 * zero LLM calls, zero network, zero Math.random, zero wall-clock reads —
 * output is reproducible and composes in well under 5 ms. A pluggable
 * ComposerAdapter may override block composition per IM/tenant; it is
 * validated against the safe-blocks IR and the profile allowlist, raced
 * against a hard-capped timeout guard, and replaced losslessly by the
 * deterministic core output on ANY explicit-adapter failure. An absent
 * adapter is the normal path and emits ZERO warnings.
 */

import { MAX_BLOCKS, validateBlocks } from './blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from './im-capability.mjs';

export const LAYOUT_HINTS = Object.freeze(['compact', 'executive', 'detailed']);
export const COMPOSER_ADAPTER_MAX_NAME_LENGTH = 64;
export const COMPOSER_DEFAULT_TIMEOUT_MS = 250;
export const COMPOSER_MAX_TIMEOUT_MS = 10_000;
// P1-4: chunking below this limit cannot produce valid non-blank blocks for
// any realistic text (CJK headers, newlines, surrogate pairs) — merge instead.
export const MIN_CHUNK_LIMIT = 16;

/**
 * Fail-closed error for an invalid layoutHint (closed enum).
 */
export class ComposerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ComposerError';
    this.code = code;
  }
}

/**
 * Programmatic adapter registry: hosts registerComposerAdapter once at
 * startup and pass adapters by reference (or by registered name) into
 * composeDecisionSurface. MCP carries only the NAME; the function never
 * crosses a process boundary.
 */
const adapterRegistry = new Map();

/**
 * Register a ComposerAdapter programmatically. Duplicate names fail closed.
 *
 * @param {{name: string, compose: Function}} adapter
 * @returns {{name: string}} the registered descriptor
 * @throws {ComposerError} DUPLICATE_COMPOSER_ADAPTER / INVALID_COMPOSER_ADAPTER
 */
export function registerComposerAdapter(adapter) {
  if (
    !adapter ||
    typeof adapter !== 'object' ||
    typeof adapter.name !== 'string' ||
    adapter.name.trim() === '' ||
    adapter.name.length > COMPOSER_ADAPTER_MAX_NAME_LENGTH ||
    typeof adapter.compose !== 'function'
  ) {
    throw new ComposerError(
      'INVALID_COMPOSER_ADAPTER',
      'adapter must be { name: string (<= 64 chars), compose(input, profile) }',
    );
  }
  if (adapterRegistry.has(adapter.name)) {
    throw new ComposerError(
      'DUPLICATE_COMPOSER_ADAPTER',
      `composer adapter "${adapter.name}" is already registered`,
    );
  }
  adapterRegistry.set(adapter.name, adapter);
  return { name: adapter.name };
}

/**
 * Look up a programmatically registered adapter by name (MCP wire carries
 * the NAME only — JSON-RPC cannot carry JS functions). Returns null when the
 * name is not registered.
 *
 * @param {unknown} name
 * @returns {object|null}
 */
export function getRegisteredComposerAdapter(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  return adapterRegistry.get(name) ?? null;
}

/**
 * Resolve an adapter supplied by reference or by registered name.
 *
 * @param {unknown} adapter
 * @returns {object|null} the adapter object or null when absent
 */
function resolveAdapter(adapter) {
  if (adapter === null || adapter === undefined) return null;
  if (typeof adapter === 'string') {
    return adapterRegistry.get(adapter) ?? null;
  }
  return adapter;
}

/**
 * Normalize the timeout budget (REQ-CU-009 Round 2 P2-7 lock):
 *   - `null` DISABLES the guard for this invocation (returns null — the
 *     adapter is awaited unbounded).
 *   - `undefined` (absent) is treated as the default 250 ms.
 *   - any other non-positive or non-finite value (0, negative, NaN) falls
 *     back to the default 250 ms — a wedged adapter can never race a
 *     zero/negative budget.
 *   - any value above the 10 000 ms hard cap clamps down to the cap.
 *
 * @param {unknown} timeoutMs
 * @returns {number|null} null = guard disabled
 */
function normalizeTimeoutMs(timeoutMs) {
  if (timeoutMs === null) return null;
  if (timeoutMs === undefined) return COMPOSER_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return COMPOSER_DEFAULT_TIMEOUT_MS;
  }
  if (timeoutMs <= 0) return COMPOSER_DEFAULT_TIMEOUT_MS;
  return Math.min(timeoutMs, COMPOSER_MAX_TIMEOUT_MS);
}

/**
 * Validate layoutHint against the closed enum.
 *
 * @param {unknown} layoutHint
 * @returns {string} the validated hint
 */
function validateLayoutHint(layoutHint) {
  if (typeof layoutHint !== 'string' || !LAYOUT_HINTS.includes(layoutHint)) {
    throw new ComposerError(
      'INVALID_LAYOUT_HINT',
      `layout_hint must be one of ${LAYOUT_HINTS.join(' | ')}`,
    );
  }
  return layoutHint;
}

function isPlainObject(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Build the summary block (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object}
 */
function summaryBlock(input) {
  const { pr, verdictSummary } = input;
  return {
    type: 'summary',
    markdown: [
      `**PR · ${pr.repo}#${pr.number}** — ${pr.title}`,
      `[查看 PR](${pr.url}) · \`${pr.headSha.slice(0, 12)}\``,
      '',
      verdictSummary,
    ].join('\n'),
  };
}

/**
 * CI callout (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object}
 */
function ciCalloutBlock(input) {
  const tones = { passed: 'success', failed: 'danger', pending: 'warning', unknown: 'info' };
  return {
    type: 'callout',
    tone: tones[input.ciStatus.state] ?? 'info',
    title: `CI 状态 · ${input.ciStatus.state}`,
    markdown: input.ciStatus.summary,
  };
}

/**
 * Review callout (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object}
 */
function reviewCalloutBlock(input) {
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
    markdown: lines.join('\n\n'),
  };
}

/**
 * Checks table (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
function checksTableBlock(input) {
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
 * @returns {object[]}
 */
function riskCalloutBlocks(input, chunkLimit) {
  if (!Array.isArray(input.risks) || input.risks.length === 0) return [];
  // P1-4: keep whole risk ITEMS together — a tiny chunk limit must never slice
  // a single "- risk" line into separate callouts (a slice boundary landing
  // mid-line yields a blank or content-less markdown block that fails
  // validateBlocks). When the profile limit is smaller than one risk line,
  // merge ALL risks into ONE callout so the output stays valid (the renderer
  // truncates over-long markdown); callouts never multiply past the schema.
  const lines = input.risks.map((risk) => `- ${risk}`);
  const minLine = lines.reduce((min, line) => Math.min(min, line.length), Infinity);
  if (chunkLimit < minLine) {
    const markdown = lines.join('\n');
    return [{
      type: 'callout',
      tone: 'warning',
      title: '风险提示',
      markdown,
    }];
  }
  const chunks = chunkMarkdown(lines.join('\n'), chunkLimit);
  return chunks.map((markdown, index) => ({
    type: 'callout',
    tone: 'warning',
    title:
      chunks.length === 1
        ? '风险提示'
        : `风险提示 (${index + 1}/${chunks.length})`,
    markdown,
  }));
}

/**
 * Evidence collapsible(s) (identical shape to the pr-review template).
 *
 * @param {object} input prepared template evidence
 * @param {number} chunkLimit markdown chunk limit
 * @returns {object[]}
 */
function evidenceCollapsibleBlocks(input, chunkLimit) {
  const evidenceParts = [];
  if (input.diffSummary !== null && input.diffSummary !== undefined) {
    evidenceParts.push(`### Diff 摘要\n\n${input.diffSummary}`);
  }
  if (input.evidenceMarkdown !== null && input.evidenceMarkdown !== undefined) {
    evidenceParts.push(`### 完整证据\n\n${input.evidenceMarkdown}`);
  }
  if (evidenceParts.length === 0) return [];
  const chunks = chunkMarkdown(evidenceParts.join('\n\n'), chunkLimit);
  return chunks.map((markdown, index) => ({
    type: 'collapsible',
    title:
      chunks.length === 1
        ? '查看 Diff 摘要 / 完整证据'
        : `查看 Diff 摘要 / 完整证据 (${index + 1}/${chunks.length})`,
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
function reviewBugMatrixBlock(input) {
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
 * KPI metric_row block from prepared evidence (absent → no block).
 *
 * @param {object} input prepared template evidence
 * @returns {object|null}
 */
function metricRowBlock(input) {
  if (
    !Array.isArray(input.metrics) ||
    input.metrics.length < 2 ||
    input.metrics.length > 4
  ) {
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
 * Pair-aware markdown chunking (mirrors the pr-review template helper so the
 * composer's chunked evidence matches the template's chunk boundaries).
 *
 * @param {string} text
 * @param {number} limit
 * @returns {string[]}
 */
function chunkMarkdown(text, limit) {
  if (text.length <= limit) return [text];
  // P1-4: a profile limit below ~16 cannot slice ANY multi-byte/CJK text or
  // even plain ASCII structure without producing blank or content-less chunks
  // (validateBlocks rejects blank markdown). For such tiny limits, merge the
  // whole text into ONE block — the renderer truncates over-long markdown,
  // so content stays visible and the output stays valid.
  if (limit < MIN_CHUNK_LIMIT) return [text];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length) {
      const previous = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (
        previous >= 0xd800 &&
        previous <= 0xdbff &&
        next >= 0xdc00 &&
        next <= 0xdfff
      ) {
        end -= 1;
      }
      if (end <= start) end = start + 1;
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start + Math.floor(limit / 2)) {
        end = newline + 1;
      }
      // P1-4: never emit an empty chunk — if the newline snap-back collapses
      // the slice to nothing, fall back to the hard limit so the loop always
      // makes forward progress with non-empty content.
      if (end <= start) end = start + 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Merge review/risks/evidence into ONE collapsed collapsible (executive
 * density). The title names every folded slot so nothing disappears silently.
 *
 * @param {object} input prepared template evidence
 * @param {number} chunkLimit markdown chunk limit
 * @returns {object|null}
 */
function executiveFoldBlock(input, chunkLimit) {
  const parts = [];
  if (input.review !== null && input.review !== undefined) {
    const review = input.review;
    const lines = [];
    if (review.summary !== undefined) lines.push(review.summary);
    if (review.url !== undefined) lines.push(`[查看 Review](${review.url})`);
    if (lines.length === 0) lines.push(`Review 状态：${review.status}`);
    parts.push(`### Review\n\n${lines.join('\n\n')}`);
  }
  const risks = riskCalloutBlocks(input, chunkLimit);
  if (risks.length > 0) {
    parts.push(`### 风险提示\n\n${risks.map((risk) => risk.markdown).join('\n\n')}`);
  }
  const evidence = evidenceCollapsibleBlocks(input, chunkLimit);
  if (evidence.length > 0) {
    const texts = evidence.map((block) => block.markdown);
    parts.push(`### 证据\n\n${texts.join('\n\n')}`);
  }
  if (parts.length === 0) return null;
  // P1-4: emit ONE collapsible per chunk — keeping only markdown[0] silently
  // drops every later chunk (20k diff + 20k evidence lost all evidence).
  // Every chunk keeps the ordinal title so nothing disappears silently.
  const markdown = chunkMarkdown(parts.join('\n\n'), chunkLimit);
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
function composeCoreBlocks(input, layoutHint, profile) {
  // P1-7: chunkLimit must stay a positive forward-progress bound for ANY
  // legal profile (max_block_markdown 1..100_000). A raw subtraction goes
  // negative below 256 and deadlocks chunkMarkdown's loop.
  const chunkLimit = Math.max(1, profile.max_block_markdown - 256);
  const blocks = [];

  blocks.push(summaryBlock(input));

  // compact folds ALL callouts/tables/collapsibles away (ADR-CU-007 rule
  // table): summary → metric_row (if KPI evidence) → actions — no CI callout.
  if (layoutHint === 'compact') {
    const metricRow = metricRowBlock(input);
    if (metricRow) blocks.push(metricRow);
    blocks.push({ type: 'actions', request: input.request });
    return blocks;
  }

  blocks.push(ciCalloutBlock(input));

  if (input.review !== null && input.review !== undefined) {
    if (layoutHint === 'executive') {
      // executive keeps the CI callout but folds review into the single
      // collapsible below (ADR-CU-007 rule table).
    } else {
      blocks.push(reviewCalloutBlock(input));
    }
  }

  const checksTable = checksTableBlock(input);
  if (checksTable && layoutHint === 'detailed') blocks.push(checksTable);

  // executive folds risks into the single collapsible below (ADR-CU-007);
  // detailed keeps the standalone risk callout(s).
  if (layoutHint === 'detailed') {
    blocks.push(...riskCalloutBlocks(input, chunkLimit));
  }

  const metricRow = metricRowBlock(input);
  if (metricRow && layoutHint !== 'compact') blocks.push(metricRow);

  if (layoutHint === 'detailed') {
    const matrix = reviewBugMatrixBlock(input);
    if (matrix) blocks.push(matrix);
  }

  if (layoutHint === 'executive') {
    const fold = executiveFoldBlock(input, chunkLimit);
    if (fold) blocks.push(...fold);
    blocks.push({ type: 'actions', request: input.request });
    return blocks;
  }

  blocks.push(...evidenceCollapsibleBlocks(input, chunkLimit));
  blocks.push(...imageBlocks(input));
  blocks.push(...tableBlocks(input));
  blocks.push({ type: 'actions', request: input.request });
  return blocks;
}

/**
 * Drop blocks outside the profile's `allowed_block_types` allowlist (P1-5).
 * The core rule tables emit a fixed sequence; when a host injects a
 * restricted profile, every emitted block must still be allowlisted
 * (REQ-CU-008 / AC-16). Dropping is the only lossless option — the actions
 * block carries the decision controls and is always preserved.
 *
 * @param {object[]} blocks
 * @param {object} profile
 * @returns {object[]}
 */
function filterBlocksByAllowlist(blocks, profile) {
  const allowed = Array.isArray(profile?.allowed_block_types)
    ? profile.allowed_block_types
    : null;
  if (allowed === null) return blocks;
  return blocks.filter((block) => allowed.includes(block.type));
}

/**
 * P1-4: cap the emitted block count at the schema limit (MAX_BLOCKS 64).
 * A tiny profile limit (max_block_markdown 100) can slice evidence into far
 * more chunks than BLOCKS_SCHEMA allows; merging the overflow chunk content
 * keeps every block non-empty and the whole sequence valid. Applied AFTER
 * the rule tables build the sequence and BEFORE allowlist filtering so both
 * the fallback core and the sync core stay identical.
 *
 * @param {object[]} blocks
 * @returns {object[]}
 */
function capBlocksAtSchemaLimit(blocks) {
  if (blocks.length <= MAX_BLOCKS) return blocks;
  const merged = blocks.slice(0, MAX_BLOCKS - 1);
  merged.push({
    type: 'collapsible',
    title: '查看更多证据',
    expanded: false,
    markdown: blocks
      .slice(MAX_BLOCKS - 1)
      .map((block) => (typeof block.markdown === 'string' ? block.markdown : ''))
      .filter((markdown) => markdown.length > 0)
      .join('\n\n'),
  });
  return merged;
}

/**
 * Validate adapter output against the safe-blocks IR AND the profile
 * allowlist. Never merged, never partially applied: any failure rejects the
 * whole output.
 *
 * @param {unknown} blocks
 * @param {object} profile
 * @returns {boolean}
 */
function adapterOutputIsValid(blocks, profile) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  const validation = validateBlocks(blocks);
  if (!validation.ok) return false;
  const allowed = Array.isArray(profile?.allowed_block_types)
    ? profile.allowed_block_types
    : [];
  return blocks.every((block) => allowed.includes(block.type));
}

/**
 * Synchronous core-only entry: deterministic rule-table composition with ZERO
 * warnings. Used by the synchronous template registry (pr-review compile).
 *
 * @param {object} input template-prepared evidence (the `prepared` shape)
 * @param {{profile?: object, layoutHint?: string}} [options]
 * @returns {{blocks: object[], warnings: object[], source: 'core'}}
 * @throws {ComposerError} INVALID_LAYOUT_HINT
 */
export function composeDecisionSurfaceSync(input, { profile, layoutHint = 'detailed' } = {}) {
  const hint = validateLayoutHint(layoutHint);
  const resolvedProfile = profile === undefined ? FEISHU_CARD_V2_PROFILE : profile;
  return {
    blocks: filterBlocksByAllowlist(
      capBlocksAtSchemaLimit(composeCoreBlocks(input, hint, resolvedProfile)),
      resolvedProfile,
    ),
    warnings: [],
    source: 'core',
  };
}

/**
 * Compose a decision surface. With an adapter absent this resolves
 * synchronously (via composeDecisionSurfaceSync); with an adapter it races
 * the adapter call against the clamped timeout budget.
 *
 * @param {object} input template-prepared evidence (the `prepared` shape)
 * @param {{profile?: object, layoutHint?: string, adapter?: object|string|null, timeoutMs?: number|null}} [options]
 * @returns {{blocks: object[], warnings: object[], source: 'core'|'adapter', adapter_name?: string}}
 * @throws {ComposerError} INVALID_LAYOUT_HINT / INVALID_COMPOSER_ADAPTER
 */
export async function composeDecisionSurface(
  input,
  {
    profile = FEISHU_CARD_V2_PROFILE,
    layoutHint = 'detailed',
    adapter = null,
    timeoutMs = COMPOSER_DEFAULT_TIMEOUT_MS,
  } = {},
) {
  const hint = validateLayoutHint(layoutHint);
  const resolvedAdapter = resolveAdapter(adapter);

  if (resolvedAdapter === null) {
    // Absent adapter is the NORMAL path: deterministic core, ZERO warnings.
    return composeDecisionSurfaceSync(input, { profile, layoutHint: hint });
  }

  const adapterName =
    typeof resolvedAdapter === 'string'
      ? resolvedAdapter
      : typeof resolvedAdapter.name === 'string'
        ? resolvedAdapter.name
        : 'adapter';

  // P1-3: the fallback core must pass through the SAME profile
  // allowed_block_types filter as composeDecisionSurfaceSync, so a restricted
  // profile keeps its allowlist and the fallback stays byte-identical to the
  // no-adapter core (REQ-CU-008 / AC-16 / AC-19).
  const core = filterBlocksByAllowlist(
    capBlocksAtSchemaLimit(composeCoreBlocks(input, hint, profile)),
    profile,
  );
  let outcome;
  try {
    const result = resolvedAdapter.compose(input, profile);
    if (result && typeof result.then === 'function') {
      const budget = normalizeTimeoutMs(timeoutMs);
      // timeoutMs === null disables the guard for this invocation: await the
      // adapter unbounded rather than racing it against a budget.
      outcome = budget === null
        ? await result.then(
            (value) => ({ status: 'fulfilled', value }),
            (error) => ({ status: 'rejected', error }),
          )
        : await awaitRace(result, budget);
    } else {
      outcome = { status: 'fulfilled', value: result };
    }
  } catch (error) {
    outcome = { status: 'rejected', error };
  }

  if (
    outcome.status === 'fulfilled' &&
    adapterOutputIsValid(outcome.value, profile)
  ) {
    return {
      blocks: outcome.value,
      warnings: [],
      source: 'adapter',
      adapter_name: adapterName,
    };
  }

  const reason =
    outcome.status === 'rejected'
      ? 'error'
      : outcome.status === 'timeout'
        ? 'timeout'
        : 'invalid_output';
  return {
    blocks: core,
    warnings: [
      {
        code: 'COMPOSER_ADAPTER_FALLBACK',
        reason,
        adapter: adapterName,
      },
    ],
    source: 'core',
  };
}

/**
 * Race an async adapter result against the (clamped) budget. Resolves to
 * { status: 'fulfilled', value } or { status: 'timeout' }. The adapter's
 * promise is never cancelled (JS cannot) but its result is discarded.
 *
 * @param {Promise<unknown>} promise
 * @param {number} budgetMs
 * @returns {Promise<{status: string, value?: unknown}>}
 */
function awaitRace(promise, budgetMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ status: 'timeout' });
    }, budgetMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'fulfilled', value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'rejected', error });
      },
    );
  });
}
