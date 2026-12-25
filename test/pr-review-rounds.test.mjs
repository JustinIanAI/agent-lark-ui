import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateReviewRounds,
  renderReviewRoundMatrix,
  renderBlocksToElements,
  validateBlocks,
  compilePrReviewInput,
  getPrReviewSchema,
  createImCapabilityProfile,
} from '../src/index.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';

function baseInput(overrides = {}) {
  return {
    request_id: 'req_rounds_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 9,
      title: 'Fix cache race',
      url: 'https://github.com/acme/service/pull/9',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：缓存竞态已修复并通过全部测试。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

function round(overrides = {}) {
  return {
    round: 1,
    verdict: 'changes_requested',
    p0: 1,
    p1: 2,
    p2: 3,
    resolved: { p0: 1, p1: 2, p2: 2 },
    url: 'https://github.com/acme/service/pull/9#discussion_r1',
    ...overrides,
  };
}

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) collectByTag(entry, tag, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

test('REQ-W35-001: review_rounds validates strictly and reports structured fields', () => {
  const bad = compilePrReviewInput(
    baseInput({
      review_rounds: [
        {
          round: 1,
          verdict: 'changes_requested',
          p0: 1,
          p1: 0,
          p2: 0,
          resolved: { p0: 1, p1: 0, p2: 0 },
          url: 'https://example.com/r1',
          extra: true,
        },
      ],
    }),
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'UNKNOWN_FIELD' && e.field.includes('review_rounds[0].extra')));

  const sparse = new Array(2);
  sparse[1] = round();
  const sparseResult = compilePrReviewInput(baseInput({ review_rounds: sparse }));
  assert.equal(sparseResult.ok, false);
  assert.ok(sparseResult.errors.some((e) => e.code === 'INVALID_TYPE'));

  const scalarResolved = compilePrReviewInput(
    baseInput({
      review_rounds: [round({ resolved: 3 })],
    }),
  );
  assert.equal(scalarResolved.ok, false);
  assert.ok(scalarResolved.errors.some((e) => e.code === 'INVALID_TYPE' && e.field === 'review_rounds[0].resolved'));

  const duplicate = compilePrReviewInput(
    baseInput({
      review_rounds: [round(), round()],
    }),
  );
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((e) => e.code === 'DUPLICATE_ROUND'));

  const badVerdict = compilePrReviewInput(
    baseInput({
      review_rounds: [round({ verdict: 'maybe' })],
    }),
  );
  assert.equal(badVerdict.ok, false);
  assert.ok(badVerdict.errors.some((e) => e.code === 'INVALID_VERDICT'));

  const badCount = compilePrReviewInput(
    baseInput({
      review_rounds: [round({ p0: -1 })],
    }),
  );
  assert.equal(badCount.ok, false);
  assert.ok(badCount.errors.some((e) => e.code === 'INVALID_COUNT'));

  const badUrl = compilePrReviewInput(
    baseInput({
      review_rounds: [round({ url: 'javascript:alert(1)' })],
    }),
  );
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.some((e) => e.code === 'INVALID_URL'));

  const exceeds = compilePrReviewInput(
    baseInput({
      review_rounds: [round({ resolved: { p0: 2, p1: 0, p2: 0 } })],
    }),
  );
  assert.equal(exceeds.ok, false);
  assert.ok(exceeds.errors.some((e) => e.code === 'RESOLVED_EXCEEDS_DISCOVERED'));

  const conflict = compilePrReviewInput(
    baseInput({
      review_rounds: [round()],
      review_bug_matrix: { categories: [{ category: 'auth', p0: 1, p1: 0, p2: 0 }] },
    }),
  );
  assert.equal(conflict.ok, false);
  assert.ok(conflict.errors.some((e) => e.code === 'CONFLICTING_REVIEW_EVIDENCE' && e.field === 'review_rounds'));

  assert.equal(getPrReviewSchema().json_schema.properties.review_rounds.type, 'array');
});

test('REQ-W35-002: aggregation sorts ascending and is deterministic and sum-consistent', () => {
  const input = [
    round({
      round: 2,
      verdict: 'approved',
      p0: 0,
      p1: 1,
      p2: 2,
      resolved: { p0: 0, p1: 1, p2: 2 },
      url: 'https://example.com/r2',
    }),
    round(),
  ];
  const agg = aggregateReviewRounds(input);
  assert.equal(agg.roundCount, 2);
  assert.deepEqual(
    agg.rounds.map((r) => r.round),
    [1, 2],
  );
  assert.deepEqual(agg.cumulativeDiscovered, { p0: 1, p1: 3, p2: 5, total: 9 });
  assert.deepEqual(agg.cumulativeResolved, { p0: 1, p1: 3, p2: 4, total: 8 });
  assert.deepEqual(agg.remaining, { p0: 0, p1: 0, p2: 1, total: 1 });
  assert.equal(agg.rows.length, 5);
  for (const row of agg.rows) assert.equal(row.total, row.p0 + row.p1 + row.p2);
  assert.deepEqual(aggregateReviewRounds(input), agg);
  // Input not mutated or reordered.
  assert.equal(input[0].round, 2);
  assert.throws(
    () => aggregateReviewRounds([round({ resolved: { p0: 2, p1: 0, p2: 0 } })]),
    /** @type {(error: any) => any} */ ((error) => error.code === 'RESOLVED_EXCEEDS_DISCOVERED'),
  );
});

test('REQ-W35-003: native five-column matrix, prose sums, safe links, fallback warning', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      review_rounds: [
        round(),
        round({
          round: 2,
          verdict: 'approved',
          p0: 0,
          p1: 0,
          p2: 1,
          resolved: { p0: 0, p1: 0, p2: 1 },
          url: 'https://example.com/r2',
        }),
      ],
      review_links: [
        { label: 'Discussion', url: 'https://example.com/discussion' },
        { label: 'Unsafe', url: 'javascript:alert(1)' },
      ],
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors ?? compiled));
  const block = compiled.blocks.find((b) => b.type === 'review_round_matrix');
  assert.ok(block);
  assert.equal(
    compiled.blocks.some((b) => b.type === 'review_bug_matrix'),
    false,
  );
  const warnings = [];
  const elements = renderReviewRoundMatrix(block, FEISHU_CARD_V2_PROFILE, warnings);
  const summaryMd = elements[0];
  assert.equal(summaryMd.tag, 'markdown');
  assert.match(summaryMd.content, /^\*\*评审轮次汇总\*\*/);
  assert.match(summaryMd.content, /共 2 轮/);
  assert.match(summaryMd.content, /累计发现 P0 1 \/ P1 2 \/ P2 4（合计 7）/);
  assert.match(summaryMd.content, /累计已解决 P0 1 \/ P1 2 \/ P2 3（合计 6）/);
  assert.match(summaryMd.content, /最终剩余 P0 0 \/ P1 0 \/ P2 1（合计 1）/);

  const tables = collectByTag(elements, 'table');
  assert.equal(tables.length, 1);
  const table = tables[0];
  assert.deepEqual(
    table.columns.map((c) => c.display_name),
    ['缺陷类别', 'P0', 'P1', 'P2', '合计'],
  );
  assert.equal(table.page_size, 5);
  assert.equal(table.row_height, 'low');
  assert.equal('mode' in table, false);
  assert.deepEqual(
    table.rows.map((r) => r.category),
    ['第 1 轮发现', '第 1 轮已解决', '第 2 轮发现', '第 2 轮已解决', '最终剩余'],
  );
  for (const row of table.rows) assert.equal(row.total, row.p0 + row.p1 + row.p2);

  const linksMd = elements.filter((e) => e.tag === 'markdown').at(-1);
  assert.match(linksMd.content, /^\*\*评审链接\*\*/);
  assert.match(
    linksMd.content,
    /- \[R1 · changes_requested\]\(https:\/\/github\.com\/acme\/service\/pull\/9#discussion_r1\)/,
  );
  assert.match(linksMd.content, /- \[R2 · approved\]\(https:\/\/example\.com\/r2\)/);
  assert.match(linksMd.content, /- \[Discussion\]\(https:\/\/example\.com\/discussion\)/);
  assert.doesNotMatch(linksMd.content, /`/);
  assert.ok(warnings.some((w) => w.code === 'UNSAFE_REVIEW_LINK_REJECTED'));
  assert.equal(
    warnings.some((w) => w.code === 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED'),
    false,
  );

  // Custom profile rejecting a cell -> kv_cards + warning, never table.
  const narrow = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      native_table_supported: false,
    },
  });
  const fallbackWarnings = [];
  const fallback = renderReviewRoundMatrix(block, narrow, fallbackWarnings);
  assert.equal(collectByTag(fallback, 'table').length, 0);
  assert.ok(fallbackWarnings.some((w) => w.code === 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED'));

  // Custom profile still admitting every cell yields native_table and no warning.
  const wide = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      column_px_bounds: { min: 100, max: 300 },
    },
  });
  const wideWarnings = [];
  const wideElements = renderReviewRoundMatrix(block, wide, wideWarnings);
  assert.equal(collectByTag(wideElements, 'table').length, 1);
  assert.equal(
    wideWarnings.some((w) => w.code === 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED'),
    false,
  );

  // Block validation and schema allowlist.
  const validation = validateBlocks([{ type: 'review_round_matrix', rounds: [round()] }]);
  assert.equal(validation.ok, true);
  assert.ok(FEISHU_CARD_V2_PROFILE.allowed_block_types.includes('review_round_matrix'));
  assert.equal(validateBlocks([{ type: 'review_round_matrix', rounds: [] }]).ok, false);
  const rendered = renderBlocksToElements([{ type: 'review_round_matrix', rounds: [round()] }]);
  assert.equal(collectByTag(rendered, 'table').length, 1);
});

test('REQ-W35-004: legacy review_bug_matrix remains unchanged when review_rounds is absent', () => {
  const compiled = compilePrReviewInput(
    baseInput({
      review_bug_matrix: {
        categories: [{ category: 'auth', p0: 1, p1: 2, p2: 0 }],
      },
      review_links: [{ label: 'Discussion', url: 'https://example.com/discussion' }],
    }),
  );
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors ?? compiled));
  const matrix = compiled.blocks.find((b) => b.type === 'review_bug_matrix');
  assert.ok(matrix);
  assert.equal(
    compiled.blocks.some((b) => b.type === 'review_round_matrix'),
    false,
  );
  const tables = collectByTag(compiled.elements, 'table');
  assert.equal(tables[0].page_size, 5);
  assert.equal(tables[0].row_height, 'low');

  const withoutMatrix = compilePrReviewInput(
    baseInput({
      review_links: [{ label: 'Only link', url: 'https://example.com/only' }],
    }),
  );
  assert.equal(withoutMatrix.ok, true);
  assert.ok((withoutMatrix.warnings ?? []).some((w) => w.code === 'REVIEW_LINKS_WITHOUT_MATRIX'));
});
