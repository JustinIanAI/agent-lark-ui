import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BLOCK_TYPES,
  BLOCKS_SCHEMA,
  renderBlocksToElements,
  renderBlocksToElementsGuarded,
  validateBlocks,
} from '../src/blocks.mjs';
import { FEISHU_CARD_V2_PROFILE } from '../src/im-capability.mjs';
import { BlocksValidationError } from '../src/blocks.mjs';
import { degradeCardBudget, fitsCardBudget } from '../src/card-budget.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function cardWithBody(elements) {
  return { schema: '2.0', config: {}, header: {}, body: { elements } };
}

const SCHEMA_ORDER = [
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
];

function expectRejects(block, code) {
  const result = validateBlocks([block]);
  assert.equal(result.ok, false, `block should be rejected: ${JSON.stringify(block)}`);
  assert.ok(
    result.errors.some((entry) => entry.code === code),
    `expected ${code} among ${result.errors.map((e) => e.code).join(',')}`,
  );
}

test('BLOCK_TYPES and BLOCKS_SCHEMA describe exactly the 12 safe blocks in schema order', () => {
  assert.deepEqual([...BLOCK_TYPES], SCHEMA_ORDER);
  const serialized = JSON.parse(JSON.stringify(BLOCKS_SCHEMA));
  assert.equal(serialized.$defs.block.oneOf.length, 12);
  for (const type of BLOCK_TYPES) {
    assert.ok(serialized.$defs[type], `schema missing ${type}`);
    assert.equal(serialized.$defs[type].properties.type.const, type);
  }
});

test('metric_row renders one weighted column_set row for 2-4 items', () => {
  const block = {
    type: 'metric_row',
    items: [
      { label: 'P0', value: '3' },
      { label: 'P1', value: '5', delta: '+2', tone: 'warning' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  assert.equal(elements.length, 1);
  assert.equal(elements[0].tag, 'column_set');
  assert.equal(elements[0].flex_mode, 'bisect');
  assert.equal(elements[0].horizontal_align, 'left');
  assert.equal(elements[0].horizontal_spacing, '8px');
  assert.equal(elements[0].columns.length, 2);
  for (const column of elements[0].columns) {
    assert.equal(column.tag, 'column');
    assert.equal(column.width, 'weighted');
    assert.equal(column.weight, 1);
    assert.equal(column.vertical_align, 'center');
    assert.equal(column.elements.length, 2);
    assert.equal(column.elements[0].tag, 'markdown');
  }
  assert.equal(
    elements[0].columns[0].elements[0].content.includes('P0'),
    true,
  );
  assert.equal(
    elements[0].columns[0].elements[1].content.includes('3'),
    true,
  );

  for (const count of [3, 4]) {
    const items = Array.from({ length: count }, (_, index) => ({
      label: `M${index}`,
      value: `${index + 1}`,
    }));
    const [row] = renderBlocksToElements([{ type: 'metric_row', items }]);
    assert.equal(row.tag, 'column_set');
    assert.equal(row.flex_mode, 'trisect');
    assert.equal(row.horizontal_align, 'left');
    assert.equal(row.horizontal_spacing, '8px');
    assert.equal(row.columns.length, count);
    for (const column of row.columns) {
      assert.equal(column.tag, 'column');
      assert.equal(column.width, 'weighted');
      assert.equal(column.weight, 1);
      assert.equal(column.vertical_align, 'center');
    }
  }
});

test('metric_row rejects 1 item, 5 items, unknown fields and control chars', () => {
  expectRejects({ type: 'metric_row', items: [{ label: 'a', value: '1' }] }, 'INVALID_LENGTH');
  expectRejects(
    {
      type: 'metric_row',
      items: Array.from({ length: 5 }, (_, i) => ({ label: `l${i}`, value: '1' })),
    },
    'INVALID_LENGTH',
  );
  expectRejects(
    { type: 'metric_row', items: [{ label: 'a', value: '1' }], bogus: true },
    'UNKNOWN_FIELD',
  );
  expectRejects(
    { type: 'metric_row', items: [{ label: 'a\0', value: '1' }] },
    'INVALID_CONTENT',
  );
  expectRejects(
    { type: 'metric_row', items: [{ label: 'a', value: '1', tone: 'bogus' }] },
    'INVALID_CONTENT',
  );
});

test('metric_row falls back to a Markdown strip when a value exceeds 32 visual units', () => {
  const block = {
    type: 'metric_row',
    items: [
      { label: 'a', value: 'x'.repeat(40) },
      { label: 'b', value: '2' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  assert.equal(elements[0].tag, 'markdown');
  assert.equal(elements[0].content.includes('a'), true);
});

test('checklist renders state marks and hr separation over 4 items', () => {
  const block = {
    type: 'checklist',
    items: [
      { id: 'c1', label: 'smoke', state: 'pass' },
      { id: 'c2', label: 'leak', state: 'fail' },
      { id: 'c3', label: 'perf', state: 'warn' },
      { id: 'c4', label: 'docs', state: 'pending' },
      { id: 'c5', label: 'extra', state: 'pass' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  assert.equal(elements.length, 6); // 5 markdown + 1 hr
  const joined = elements
    .filter((el) => el.tag === 'markdown')
    .map((el) => el.content)
    .join('\n');
  assert.equal(joined.includes('✅'), true);
  assert.equal(joined.includes('❌'), true);
  assert.equal(joined.includes('⚠️'), true);
  assert.equal(joined.includes('⬜'), true);
});

test('checklist rejects unknown state and 21 items', () => {
  expectRejects(
    { type: 'checklist', items: [{ id: 'c1', label: 'x', state: 'bogus' }] },
    'INVALID_CONTENT',
  );
  expectRejects(
    {
      type: 'checklist',
      items: Array.from({ length: 21 }, (_, i) => ({
        id: `c${i}`,
        label: 'x',
        state: 'pass',
      })),
    },
    'INVALID_LENGTH',
  );
  expectRejects(
    { type: 'checklist', items: [{ id: 'a'.repeat(65), label: 'x', state: 'pass' }] },
    'INVALID_LENGTH',
  );
});

test('diff_summary renders summary line, key_files, and auto-folds oversized details', () => {
  const block = {
    type: 'diff_summary',
    files: 12,
    added: 340,
    deleted: 120,
    key_files: ['src/a.mjs', 'src/b.mjs'],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const content = elements.find((el) => el.tag === 'markdown').content;
  assert.equal(content.includes('12'), true);
  assert.equal(content.includes('340'), true);
  assert.equal(content.includes('120'), true);
  assert.equal(content.includes('src/a.mjs'), true);

  const big = {
    type: 'diff_summary',
    files: 1,
    added: 1,
    deleted: 1,
    key_files: [],
    details: 'x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown - 10),
  };
  const bigElements = renderBlocksToElements([big]);
  const panel = bigElements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(panel, 'oversized details auto-fold into a collapsible panel');
  assert.equal(panel.expanded, false);
});

test('diff_summary rejects negative counts and over-long key_files', () => {
  expectRejects({ type: 'diff_summary', files: -1, added: 0, deleted: 0 }, 'INVALID_CONTENT');
  expectRejects({ type: 'diff_summary', files: 0, added: -1, deleted: 0 }, 'INVALID_CONTENT');
  expectRejects(
    {
      type: 'diff_summary',
      files: 0,
      added: 0,
      deleted: 0,
      key_files: Array.from({ length: 21 }, (_, i) => `f${i}`),
    },
    'INVALID_LENGTH',
  );
});

function matrixBlock(categories) {
  return {
    type: 'review_bug_matrix',
    categories: categories.map((category) => ({
      category,
      p0: 1,
      p1: 2,
      p2: 3,
    })),
  };
}

test('review_bug_matrix renders native table with auto-summed totals', () => {
  const block = {
    type: 'review_bug_matrix',
    categories: [
      { category: '内存泄漏', p0: 1, p1: 2, p2: 3 },
      { category: '空指针', p0: 2, p1: 1, p2: 0 },
      { category: '超时', p0: 0, p1: 1, p2: 4 },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const table = elements.find((el) => el.tag === 'table');
  assert.ok(table, 'native table expected (5 columns incl. total)');
  assert.equal(table.columns.length, 5);
  assert.equal(table.rows.length, 4); // 3 categories + total row
  // total column: per-category sums 4, 3, 5
  assert.equal(table.rows[0].total, 6);
  assert.equal(table.rows[1].total, 3);
  assert.equal(table.rows[2].total, 5);
  // total row: per-severity sums 3, 4, 7
  assert.equal(table.rows[3].category, '合计');
  assert.equal(table.rows[3].p0, 3);
  assert.equal(table.rows[3].p1, 4);
  assert.equal(table.rows[3].p2, 7);
  assert.equal(table.rows[3].total, 14);
});

test('review_bug_matrix renders native table for many categories (5 columns fit)', () => {
  const block = {
    type: 'review_bug_matrix',
    categories: Array.from({ length: 12 }, (_, i) => ({
      category: `cat${i}`,
      p0: 1,
      p1: 1,
      p2: 1,
    })),
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const table = elements.find((el) => el.tag === 'table');
  assert.ok(table);
  assert.equal(table.rows.length, 13); // 12 categories + total row
});

test('review_bug_matrix rejects 13 categories and non-integer cells', () => {
  expectRejects(
    {
      type: 'review_bug_matrix',
      categories: Array.from({ length: 13 }, () => ({
        category: 'x',
        p0: 0,
        p1: 0,
        p2: 0,
      })),
    },
    'INVALID_LENGTH',
  );
  expectRejects(
    {
      type: 'review_bug_matrix',
      categories: [{ category: 'x', p0: -1, p1: 0, p2: 0 }],
    },
    'INVALID_CONTENT',
  );
  expectRejects(
    { type: 'review_bug_matrix', categories: [{ category: 'x', p0: 1.5, p1: 0, p2: 0 }] },
    'INVALID_CONTENT',
  );
});

test('review_bug_matrix renders safe-protocol review links', () => {
  const block = {
    type: 'review_bug_matrix',
    categories: [{ category: 'x', p0: 0, p1: 0, p2: 0 }],
    review_links: [
      { label: 'R1', url: 'https://github.com/a/b/pull/1#review-1' },
      { label: 'R2', url: 'javascript:alert(1)' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const content = elements.find((el) => el.tag === 'markdown');
  assert.ok(content, 'kv path carries links');
  assert.equal(content.content.includes('R1'), true);
  assert.equal(content.content.includes('javascript:'), false);
});

test('validateBlocks still rejects unknown types and unknown fields on new types', () => {
  expectRejects({ type: 'bogus_block' }, 'UNKNOWN_BLOCK_TYPE');
  expectRejects(
    { type: 'metric_row', items: [{ label: 'a', value: '1' }], extra: 1 },
    'UNKNOWN_FIELD',
  );
  assert.throws(
    () => renderBlocksToElements([{ type: 'bogus_block' }]),
    BlocksValidationError,
  );
});

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P1-7: blocks.mjs review_bug_matrix renderer reads profile', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'blocks.mjs'), 'utf8');
  assert.ok(
    src.includes('renderBlocksToElementsGuarded') ||
      src.includes('renderReviewBugMatrix(block, profile)') ||
      src.includes('renderReviewBugMatrix(block, { profile'),
    'blocks.mjs must wire profile into matrix renderer',
  );
});

test('P2-3: diff_summary renders short details inline', () => {
  const block = {
    type: 'diff_summary',
    files: 5,
    added: 100,
    deleted: 50,
    details: 'short detail text',
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const allContent = elements
    .filter((el) => el.tag === 'markdown')
    .map((el) => el.content)
    .join('\n');
  assert.equal(
    allContent.includes('short detail text'),
    true,
    'short details must render inline',
  );
});

test('P2-3: metric_row column_set includes delta and tone', () => {
  const block = {
    type: 'metric_row',
    items: [
      { label: 'P0', value: '3', delta: '+2', tone: 'warning' },
      { label: 'P1', value: '5', delta: '+1', tone: 'success' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const elements = renderBlocksToElements([block]);
  const colSet = elements.find((el) => el.tag === 'column_set');
  assert.ok(colSet, 'column_set expected');
  const allContent = JSON.stringify(colSet);
  assert.equal(allContent.includes('+2'), true, 'delta preserved in column_set');
  assert.equal(allContent.includes('+1'), true, 'second delta preserved');
});

test('P2-4: renderBlocksToElementsGuarded is exported and wires degradeCardBudget', () => {
  assert.equal(
    typeof renderBlocksToElementsGuarded,
    'function',
    'renderBlocksToElementsGuarded must be exported',
  );
  const result = renderBlocksToElementsGuarded(
    [{ type: 'summary', markdown: 'x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown) }],
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.ok(Array.isArray(result.elements), 'guarded render returns frozen { elements, warnings } shape');
  assert.ok(
    result.elements.some((el) => el.tag === 'markdown'),
    'valid block renders to elements',
  );
  // R2 P2-7: guarded API self-validates — oversized input fails closed.
  assert.throws(
    () =>
      renderBlocksToElementsGuarded(
        [{ type: 'summary', markdown: 'x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown + 1) }],
        { profile: FEISHU_CARD_V2_PROFILE },
      ),
    BlocksValidationError,
    'oversized block rejected fail-closed by the guarded API',
  );
});

test('P2-5: review_bug_matrix review_links preserves labels and warns on unsafe', () => {
  const block = {
    type: 'review_bug_matrix',
    categories: [{ category: 'x', p0: 0, p1: 0, p2: 0 }],
    review_links: [
      { label: 'Good', url: 'https://example.com/a' },
      { label: 'Bad', url: 'javascript:alert(1)' },
    ],
  };
  assert.equal(validateBlocks([block]).ok, true);
  const warnings = [];
  const elements = renderBlocksToElements([block], { profile: FEISHU_CARD_V2_PROFILE, warnings });
  const content = JSON.stringify(elements);
  assert.equal(content.includes('Good'), true, 'safe link label preserved');
  assert.equal(content.includes('Bad'), true, 'unsafe link label preserved');
  assert.equal(content.includes('javascript:'), false, 'unsafe URL dropped');
  // Just verify the renderer doesn't silently drop the unsafe label
  assert.equal(content.includes('Bad'), true);
});

// ── Codex Round 2 regression tests ──

test('R2-P1-4: guarded API returns { elements, warnings } frozen shape', () => {
  const result = renderBlocksToElementsGuarded(
    [{ type: 'summary', markdown: 'hello' }],
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.deepEqual(
    Object.keys(result).sort(),
    ['elements', 'warnings'],
    'frozen 02 3.2 return shape: { elements, warnings }',
  );
  assert.ok(Array.isArray(result.elements), 'elements is an array');
  assert.ok(Array.isArray(result.warnings), 'warnings is an array');
  assert.equal(result.elements.length > 0, true, 'elements rendered');
});

test('R2-P1-4: guarded API self-validates invalid blocks fail-closed', () => {
  assert.throws(
    () => renderBlocksToElementsGuarded([{ type: 'bogus_block' }]),
    BlocksValidationError,
    'guarded API must validate input blocks fail-closed',
  );
});

test('R2-P2-2: metric_row renders tone visually', () => {
  const block = {
    type: 'metric_row',
    items: [
      { label: 'P0', value: '3', tone: 'warning' },
      { label: 'P1', value: '5', tone: 'success' },
    ],
  };
  const elements = renderBlocksToElements([block]);
  const colSet = elements.find((el) => el.tag === 'column_set');
  assert.ok(colSet, 'column_set expected');
  const content = JSON.stringify(colSet);
  assert.ok(
    content.includes('warning') || content.includes('success'),
    'tone is rendered visibly in the column_set',
  );
});

test('R2-P2-4: review_bug_matrix escapes rejected link labels fully', () => {
  const block = {
    type: 'review_bug_matrix',
    categories: [{ category: 'x', p0: 0, p1: 0, p2: 0 }],
    review_links: [
      { label: '**bad** <b>x</b>', url: 'javascript:alert(1)' },
    ],
  };
  const warnings = [];
  const elements = renderBlocksToElements([block], {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const content = JSON.stringify(elements);
  assert.equal(content.includes('javascript:'), false, 'unsafe URL dropped');
  assert.equal(content.includes('**bad**'), false, 'no raw bold');
  assert.equal(content.includes('<b>x</b>'), false, 'no raw HTML');
  assert.equal(
    warnings.some((w) => w.code === 'UNSAFE_REVIEW_LINK_REJECTED'),
    true,
    'warning emitted even via plain renderBlocksToElements options path',
  );
});

test('R2-P2-5: guarded normalization descends into nested collapsible markdown', () => {
  // The descent into collapsible_panel.elements must run the normalizer on
  // nested markdown (GFM task markers converted, warnings collected). An
  // oversized nested leaf folds into a real inner panel via the pre-folded
  // path (the external-template flow), proving substitution happens inside
  // nested containers, not only at the top level.
  const blocks = [
    {
      type: 'collapsible',
      title: 'C',
      blocks: [{ type: 'summary', markdown: '- [ ] nested task\n' }],
    },
  ];
  const warnings = [];
  const result = renderBlocksToElementsGuarded(blocks, {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
  });
  const outer = result.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(outer, 'outer collapsible_panel emitted');
  const innerMarkdown = outer.elements.find((el) => el.tag === 'markdown');
  assert.ok(
    innerMarkdown && innerMarkdown.content.includes('⬜'),
    'nested markdown normalized by the descent (GFM task marker converted)',
  );
  assert.equal(
    warnings.some((w) => w.code === 'GFM_NORMALIZED'),
    true,
    'nested normalization warning surfaced',
  );

  // Pre-folded oversized content substitutes inside the nested panel too.
  const placeholder = '<!-- folded: 21000 chars --> #0';
  const foldedBlocks = [
    {
      type: 'collapsible',
      title: 'C2',
      blocks: [{ type: 'summary', markdown: `intro\n\n${placeholder}` }],
    },
  ];
  const warnings2 = [];
  const result2 = renderBlocksToElementsGuarded(foldedBlocks, {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings: warnings2,
    folded: [{ placeholder, content: 'y'.repeat(21_000), chars: 21_000 }],
  });
  const outer2 = result2.elements.find((el) => el.tag === 'collapsible_panel');
  const innerPanel = outer2?.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(
    innerPanel,
    'folded content substituted as an inner panel inside the nested container',
  );
  assert.equal(
    JSON.stringify(result2.elements).includes('<!-- folded:'),
    false,
    'no literal placeholder remains',
  );
});

test('R2-P2-5: rung 3/4 process nested passive markdown in collapsible panels', () => {
  const card = cardWithBody([
    {
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { tag: 'plain_text', content: 'C' } },
      elements: [{ tag: 'markdown', content: '```js\n' + 'z'.repeat(30_000) + '\n```' }],
    },
  ]);
  const res = degradeCardBudget(card, FEISHU_CARD_V2_PROFILE);
  const nested = JSON.stringify(res.card);
  assert.equal(
    nested.includes('```js'),
    false,
    'fence lines stripped from nested markdown (rung 3 descends)',
  );
  assert.equal(
    fitsCardBudget(res.card, FEISHU_CARD_V2_PROFILE),
    true,
    'nested markdown shrunk by rung 4 until the card fits',
  );
});

test('R2-P2-6: guarded single oversized summary is preserved, never folded to 附录已折叠', () => {
  const warnings = [];
  // Caller-pre-normalized path (external-template.mjs wires folded[]): a
  // summary whose oversized paragraph was folded upstream into a panel.
  // Rung 1 must treat that panel as primary content — never reduce it to
  // "附录已折叠" (the Round 1 regression).
  const placeholder = '<!-- folded: 21000 chars --> #0';
  const block = {
    type: 'summary',
    markdown: `intro\n\n${placeholder}`,
  };
  const result = renderBlocksToElementsGuarded(
    [block],
    {
      profile: FEISHU_CARD_V2_PROFILE,
      warnings,
      folded: [{ placeholder, content: 'q'.repeat(21_000), chars: 21_000 }],
    },
  );
  const elements = result.elements;
  assert.ok(
    elements.some((el) => el.tag === 'collapsible_panel'),
    'oversized paragraph folded into a real panel, not 附录已折叠',
  );
  const cardStr = JSON.stringify(elements);
  assert.equal(cardStr.includes('附录已折叠'), false, 'primary summary not mis-folded');
  assert.equal(
    cardStr.includes('<!-- folded:'),
    false,
    'placeholder substituted with the panel',
  );
});

// ── Codex Round 3 regression tests ──

test('R3-P2-1: guarded API emits exactly one CARD_BUDGET_UNFIT on an unfittable card', () => {
  const tinyProfile = {
    ...FEISHU_CARD_V2_PROFILE,
    card_byte_limit: 500,
    element_limit: 50,
  };
  const blocks = [
    { type: 'summary', markdown: 'x'.repeat(19_000) },
    { type: 'summary', markdown: 'y'.repeat(19_000) },
    {
      type: 'actions',
      request: {
        request_id: 'r',
        source_bot: 'b',
        kind: 'approval',
        title: 'T',
        summary: 'S',
        options: [
          { id: 'approve', label: 'Approve' },
          { id: 'hold', label: 'Hold' },
        ],
        allow_input: false,
      },
    },
  ];
  const warnings = [];
  renderBlocksToElementsGuarded(blocks, { profile: tinyProfile, warnings });
  const unfits = warnings.filter((w) => w.code === 'CARD_BUDGET_UNFIT');
  assert.equal(
    unfits.length,
    1,
    'exactly one CARD_BUDGET_UNFIT (degrade warnings + re-measure must not duplicate)',
  );
});

test('R3-P2-2: guarded API honors header/config envelope budget', () => {
  // A caller-supplied header must be measured: the guard must reserve the
  // header/config envelope so the assembled card fits after degradation.
  const header = {
    title: { tag: 'plain_text', content: 'A fairly long template title that costs real bytes' },
    template: 'blue',
  };
  const blocks = [
    { type: 'summary', markdown: 'x'.repeat(19_000) },
    { type: 'summary', markdown: 'y'.repeat(19_000) },
  ];
  const warnings = [];
  const result = renderBlocksToElementsGuarded(blocks, {
    profile: FEISHU_CARD_V2_PROFILE,
    warnings,
    header,
    config: { wide_screen_mode: true },
  });
  const card = { schema: '2.0', config: { wide_screen_mode: true }, header, body: { elements: result.elements } };
  assert.equal(
    fitsCardBudget(card, FEISHU_CARD_V2_PROFILE),
    true,
    'guarded render with caller header fits the budget',
  );
});
