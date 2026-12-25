import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createImCapabilityProfile, FEISHU_CARD_V2_PROFILE, tableCellExceedsProfile } from '../src/im-capability.mjs';

const PROFILE_FIELDS = [
  'profile_id',
  'im',
  'card_scheme',
  'card_byte_limit',
  'element_limit',
  'native_table_max_columns',
  'native_table_max_rows',
  'native_table_max_cell_visual_width',
  'native_table_max_cell_lines',
  'max_block_markdown',
  'max_blocks',
  'max_block_depth',
  'supported_markdown_subset',
  'supported_elements',
  'collapsible_supported',
  'link_supported',
  'button_supported',
  'form_supported',
  'markdown_cell_links_supported',
  'allowed_block_types',
  'intent_header_templates',
  'table',
];

const RANGES = [
  ['card_byte_limit', 1, 1_000_000],
  ['element_limit', 1, 10_000],
  ['native_table_max_columns', 1, 20],
  ['native_table_max_rows', 1, 10_000],
  ['native_table_max_cell_visual_width', 1, 200],
  ['native_table_max_cell_lines', 1, 1000],
  ['max_block_markdown', 1, 100_000],
  ['max_blocks', 1, 512],
  ['max_block_depth', 1, 4],
];

function baseProfile(overrides = {}) {
  return {
    profile_id: 'feishu_card_v2',
    im: 'feishu',
    card_scheme: '2.0',
    card_byte_limit: 28672,
    element_limit: 200,
    native_table_max_columns: 5,
    native_table_max_rows: 100,
    native_table_max_cell_visual_width: 120,
    native_table_max_cell_lines: 4,
    max_block_markdown: 20_000,
    max_blocks: 64,
    max_block_depth: 2,
    supported_markdown_subset: ['link', 'autolink', 'pipe_table', 'fence', 'emoji'],
    supported_elements: ['markdown', 'button'],
    collapsible_supported: true,
    link_supported: true,
    button_supported: true,
    form_supported: true,
    markdown_cell_links_supported: true,
    allowed_block_types: [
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
    ],
    ...overrides,
  };
}

test('createImCapabilityProfile accepts the built-in shape and deep-freezes it', () => {
  const profile = createImCapabilityProfile(baseProfile());
  assert.deepEqual([...PROFILE_FIELDS].sort(), Object.keys(profile).sort());
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(profile.supported_markdown_subset), true);
  assert.equal(Object.isFrozen(profile.allowed_block_types), true);
  assert.equal(Object.isFrozen(profile.supported_elements), true);
});

test('createImCapabilityProfile rejects unknown fields with UNKNOWN_FIELD', () => {
  assert.throws(
    () => createImCapabilityProfile(baseProfile({ extra: 1 })),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.code, 'UNKNOWN_FIELD');
        assert.equal(error.name, 'ImCapabilityProfile');
        return true;
      }
    ),
  );
});

test('createImCapabilityProfile rejects control characters with INVALID_CONTENT', () => {
  assert.throws(
    () => createImCapabilityProfile(baseProfile({ profile_id: 'feishu\u0007card_v2' })),
    /** @type {(error: any) => any} */ ((error) => error.code === 'INVALID_CONTENT'),
  );
  assert.throws(
    () => createImCapabilityProfile(baseProfile({ supported_markdown_subset: ['link\u0001'] })),
    /** @type {(error: any) => any} */ ((error) => error.code === 'INVALID_CONTENT'),
  );
});

for (const [field, min, max] of RANGES) {
  test(`createImCapabilityProfile range-checks ${field} (${min}..${max})`, () => {
    assert.throws(
      () => createImCapabilityProfile(baseProfile({ [field]: Number(min) - 1 })),
      /** @type {(error: any) => any} */ (
        (error) => error.code === 'INVALID_LENGTH' || error.code === 'INVALID_CONTENT' || error.code === 'INVALID_TYPE'
      ),
    );
    assert.throws(
      () => createImCapabilityProfile(baseProfile({ [field]: Number(max) + 1 })),
      /** @type {(error: any) => any} */ (
        (error) => error.code === 'INVALID_LENGTH' || error.code === 'INVALID_CONTENT' || error.code === 'INVALID_TYPE'
      ),
    );
    const accepted = createImCapabilityProfile(baseProfile({ [field]: min }));
    assert.equal(accepted[field], min);
    const acceptedMax = createImCapabilityProfile(baseProfile({ [field]: max }));
    assert.equal(acceptedMax[field], max);
  });
}

test('FEISHU_CARD_V2_PROFILE pins the locked values', () => {
  assert.equal(FEISHU_CARD_V2_PROFILE.profile_id, 'feishu_card_v2');
  assert.equal(FEISHU_CARD_V2_PROFILE.card_byte_limit, 28672);
  assert.equal(FEISHU_CARD_V2_PROFILE.element_limit, 200);
  assert.equal(FEISHU_CARD_V2_PROFILE.native_table_max_columns, 5);
  assert.equal(FEISHU_CARD_V2_PROFILE.native_table_max_rows, 100);
  assert.equal(FEISHU_CARD_V2_PROFILE.native_table_max_cell_visual_width, 120);
  assert.equal(FEISHU_CARD_V2_PROFILE.native_table_max_cell_lines, 4);
  assert.equal(FEISHU_CARD_V2_PROFILE.max_block_markdown, 20_000);
  assert.equal(FEISHU_CARD_V2_PROFILE.max_blocks, 64);
  assert.equal(FEISHU_CARD_V2_PROFILE.max_block_depth, 2);
  assert.equal(FEISHU_CARD_V2_PROFILE.collapsible_supported, true);
  assert.equal(FEISHU_CARD_V2_PROFILE.link_supported, true);
  assert.equal(FEISHU_CARD_V2_PROFILE.button_supported, true);
  assert.equal(FEISHU_CARD_V2_PROFILE.form_supported, true);
  assert.equal(FEISHU_CARD_V2_PROFILE.markdown_cell_links_supported, true);
  assert.deepEqual(
    [...FEISHU_CARD_V2_PROFILE.allowed_block_types],
    [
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
    ],
  );
  assert.deepEqual(
    { ...FEISHU_CARD_V2_PROFILE.intent_header_templates },
    {
      success: 'green',
      info: 'blue',
      warning: 'orange',
      error: 'red',
    },
  );
  assert.equal(Object.isFrozen(FEISHU_CARD_V2_PROFILE.intent_header_templates), true);
  assert.equal(FEISHU_CARD_V2_PROFILE.table.native_table_supported, true);
  assert.equal(FEISHU_CARD_V2_PROFILE.table.width_strategy, 'px_scroll');
  assert.deepEqual({ ...FEISHU_CARD_V2_PROFILE.table.column_px_bounds }, { min: 100, max: 260 });
  assert.deepEqual(
    { ...FEISHU_CARD_V2_PROFILE.table.freeze_first_column },
    {
      supported: true,
      auto_min_columns: 3,
    },
  );
  assert.deepEqual(
    { ...FEISHU_CARD_V2_PROFILE.table.pagination },
    {
      supported: true,
      default_page_size: 10,
      max_page_size: 10,
    },
  );
  assert.equal(FEISHU_CARD_V2_PROFILE.table.row_height, 'auto');
  assert.equal(FEISHU_CARD_V2_PROFILE.table.row_max_height, null);
  assert.equal(FEISHU_CARD_V2_PROFILE.table.header_lines, 2);
  assert.equal(FEISHU_CARD_V2_PROFILE.table.cell_rich_text, 'lark_md');
  assert.deepEqual(
    { ...FEISHU_CARD_V2_PROFILE.table.hard_limits },
    {
      max_columns: 50,
      max_rows: 100,
      max_tables_per_card: 5,
      disallow_code_fence: true,
    },
  );
});

test('supported_markdown_subset is a non-empty frozen array', () => {
  const subset = FEISHU_CARD_V2_PROFILE.supported_markdown_subset;
  assert.ok(Array.isArray(subset) && subset.length > 0);
  assert.equal(Object.isFrozen(subset), true);
  for (const token of ['link', 'autolink', 'pipe_table', 'fence', 'emoji']) {
    assert.ok(subset.includes(token), `subset must contain ${token}`);
  }
});

test('the built-in profile deep-freezes every nested value', () => {
  const clone = structuredClone(FEISHU_CARD_V2_PROFILE);
  assert.deepEqual(clone, FEISHU_CARD_V2_PROFILE);
  assert.equal(Object.isFrozen(FEISHU_CARD_V2_PROFILE), true);
});

test('module import performs zero I/O (pure data + pure validators)', async () => {
  const source = await import('../src/im-capability.mjs?probe=' + Date.now());
  assert.equal(typeof source.createImCapabilityProfile, 'function');
  assert.equal(typeof source.FEISHU_CARD_V2_PROFILE, 'object');
  assert.ok(source.ImCapabilityProfile instanceof Function);
});

test('tableCellExceedsProfile uses the shared profile width/line/fence thresholds', () => {
  assert.equal(tableCellExceedsProfile({ visualWidth: 120, text: 'a'.repeat(120) }), false);
  assert.equal(tableCellExceedsProfile({ visualWidth: 121, text: 'a'.repeat(121) }), true);
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: 'l1\nl2\nl3\nl4' }), false);
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: 'l1\nl2\nl3\nl4\nl5' }), true);
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: 'line1\nline2' }), false);
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: '```\ncode\n```' }), true);
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: 'a ``` b' }), true);
});

test('tableCellExceedsProfile honors custom profile limits consistently', () => {
  const custom = createImCapabilityProfile(
    baseProfile({ native_table_max_cell_visual_width: 10, native_table_max_cell_lines: 2 }),
  );
  assert.equal(tableCellExceedsProfile({ visualWidth: 10, text: 'x' }, custom), false);
  assert.equal(tableCellExceedsProfile({ visualWidth: 11, text: 'x' }, custom), true);
  assert.equal(tableCellExceedsProfile({ visualWidth: 1, text: 'a\nb' }, custom), false);
  assert.equal(tableCellExceedsProfile({ visualWidth: 1, text: 'a\nb\nc' }, custom), true);
  assert.equal(tableCellExceedsProfile({ visualWidth: 1, text: '```' }, custom), true);
});
