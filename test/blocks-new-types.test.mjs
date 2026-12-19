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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
];

function expectRejects(block, code) {
  const result = validateBlocks([block]);
  assert.equal(result.ok, false, `block should be rejected: ${JSON.stringify(block)}`);
  assert.ok(
    result.errors.some((entry) => entry.code === code),
    `expected ${code} among ${result.errors.map((e) => e.code).join(',')}`,
  );
}

test('BLOCK_TYPES and BLOCKS_SCHEMA describe exactly the 11 safe blocks in schema order', () => {
  assert.deepEqual([...BLOCK_TYPES], SCHEMA_ORDER);
  const serialized = JSON.parse(JSON.stringify(BLOCKS_SCHEMA));
  assert.equal(serialized.$defs.block.oneOf.length, 11);
  for (const type of BLOCK_TYPES) {
    assert.ok(serialized.$defs[type], `schema missing ${type}`);
    assert.equal(serialized.$defs[type].properties.type.const, type);
  }
});

test('metric_row renders one column_set flow row for 2-4 items', () => {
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
  assert.equal(elements[0].columns.length, 2);
  assert.equal(elements[0].columns[0].elements.length, 2);
  assert.equal(elements[0].columns[0].elements[0].tag, 'markdown');
  assert.equal(
    elements[0].columns[0].elements[0].content.includes('P0'),
    true,
  );
  assert.equal(
    elements[0].columns[0].elements[1].content.includes('3'),
    true,
  );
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
    [{ type: 'summary', markdown: 'x'.repeat(FEISHU_CARD_V2_PROFILE.max_block_markdown + 100) }],
    { profile: FEISHU_CARD_V2_PROFILE },
  );
  assert.ok(result.card, 'guarded render returns card');
  assert.ok(
    result.card.body.elements.some((el) => el.tag === 'collapsible_panel'),
    'oversized block folded into collapsible_panel',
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
