import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TABLE_PROFILE,
  FEISHU_CARD_V2_PROFILE,
  TABLE_CELL_RICH_TEXT_MODES,
  TABLE_WIDTH_STRATEGIES,
  createImCapabilityProfile,
  resolveTableProfile,
} from '../src/im-capability.mjs';
import {
  DEFAULT_ROW_HEIGHT,
  DEFAULT_ROW_MAX_HEIGHT,
  normalizeTableSpec,
  renderTableCard,
  renderTableElements,
  resolveColumnWidths,
  resolveFreezeFirstColumn,
  resolveTableLayoutMode,
  validateTableSpec,
} from '../src/table-card.mjs';
import { parseMarkdownSegments, buildCardContent } from '../src/reply.mjs';
import { renderBlocksToElements } from '../src/blocks.mjs';
import { sanitizeProtocolDiagnostic } from '../src/templates/sanitize.mjs';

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

function tableSpec(columns, rows, overrides = {}) {
  return {
    columns: columns.map((column, index) => ({
      name: `c${index}`,
      display_name: typeof column === 'string' ? column : column.display_name,
      ...(typeof column === 'object' ? column : {}),
    })),
    rows: rows.map((cells) =>
      Object.fromEntries(cells.map((cell, index) => [`c${index}`, cell])),
    ),
    ...overrides,
  };
}

function profileWithTable(tableOverrides = {}, topOverrides = {}) {
  return createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    ...topOverrides,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      ...tableOverrides,
    },
  });
}

function renderedTable(spec, options) {
  const elements = renderTableElements(spec, options);
  const table = elements.find((element) => element.tag === 'table');
  assert.ok(table, 'native table element expected');
  return table;
}

test('UX-009 table capability profile exposes the locked defaults', () => {
  assert.deepEqual({ ...DEFAULT_TABLE_PROFILE }, {
    native_table_supported: true,
    width_strategy: 'px_scroll',
    column_px_bounds: { min: 100, max: 260 },
    freeze_first_column: { supported: true, auto_min_columns: 3 },
    pagination: {
      supported: true,
      default_page_size: 10,
      max_page_size: 10,
    },
    row_height: 'auto',
    row_max_height: null,
    header_lines: 2,
    cell_rich_text: 'lark_md',
    hard_limits: {
      max_columns: 50,
      max_rows: 100,
      max_tables_per_card: 5,
      disallow_code_fence: true,
    },
  });
  assert.deepEqual([...TABLE_WIDTH_STRATEGIES], ['px_scroll', 'percent_fit', 'auto']);
  assert.deepEqual([...TABLE_CELL_RICH_TEXT_MODES], ['lark_md', 'plain_text']);
  assert.equal(DEFAULT_ROW_HEIGHT, 'auto');
  assert.equal(DEFAULT_ROW_MAX_HEIGHT, null);

  assert.deepEqual({ ...resolveTableProfile(FEISHU_CARD_V2_PROFILE) }, {
    ...DEFAULT_TABLE_PROFILE,
  });
  // Legacy/custom profiles that omit `table` transparently receive defaults.
  assert.deepEqual({ ...resolveTableProfile({}) }, { ...DEFAULT_TABLE_PROFILE });
  assert.equal(resolveTableProfile(null).width_strategy, 'px_scroll');
});

test('createImCapabilityProfile validates and deep-freezes profile.table', () => {
  const profile = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    table: {
      native_table_supported: false,
      width_strategy: 'percent_fit',
      column_px_bounds: { min: 80, max: 600 },
      freeze_first_column: { supported: true, auto_min_columns: 4 },
      pagination: { supported: true, default_page_size: 5, max_page_size: 8 },
      row_height: 'auto',
      row_max_height: '180px',
      header_lines: 3,
      cell_rich_text: 'plain_text',
      hard_limits: {
        max_columns: 40,
        max_rows: 80,
        max_tables_per_card: 3,
        disallow_code_fence: false,
      },
    },
  });
  assert.equal(profile.table.native_table_supported, false);
  assert.equal(profile.table.width_strategy, 'percent_fit');
  assert.equal(profile.table.cell_rich_text, 'plain_text');
  assert.equal(Object.isFrozen(profile.table), true);
  assert.equal(Object.isFrozen(profile.table.column_px_bounds), true);
  assert.equal(Object.isFrozen(profile.table.hard_limits), true);

  const invalidCases = [
    [{ table: { unknown: true } }, 'UNKNOWN_FIELD'],
    [{ table: { width_strategy: 'fluid' } }, 'INVALID_CONTENT'],
    [{ table: { native_table_supported: 'yes' } }, 'INVALID_TYPE'],
    [{ table: { column_px_bounds: { min: 79, max: 200 } } }, 'INVALID_LENGTH'],
    [{ table: { column_px_bounds: { min: 300, max: 200 } } }, 'INVALID_CONTENT'],
    [{ table: { pagination: { default_page_size: 11, max_page_size: 10 } } }, 'INVALID_CONTENT'],
    [{ table: { pagination: { max_page_size: 0 } } }, 'INVALID_LENGTH'],
    [{ table: { freeze_first_column: { auto_min_columns: 0 } } }, 'INVALID_LENGTH'],
    [{ table: { row_height: 'tall' } }, 'INVALID_CONTENT'],
    [{ table: { row_height: '31px' } }, 'INVALID_CONTENT'],
    [{ table: { row_height: '125px' } }, 'INVALID_CONTENT'],
    [{ table: { row_max_height: '0px' } }, 'INVALID_ROW_MAX_HEIGHT'],
    [{ table: { row_max_height: '31px' } }, 'INVALID_ROW_MAX_HEIGHT'],
    [{ table: { row_max_height: '1000px' } }, 'INVALID_ROW_MAX_HEIGHT'],
    [{ table: { header_lines: 0 } }, 'INVALID_LENGTH'],
    [{ table: { cell_rich_text: 'html' } }, 'INVALID_CONTENT'],
    [{ table: { hard_limits: { max_columns: 0 } } }, 'INVALID_LENGTH'],
    [{ table: { hard_limits: { disallow_code_fence: 'no' } } }, 'INVALID_TYPE'],
  ];
  for (const [override, code] of invalidCases) {
    assert.throws(
      () => createImCapabilityProfile({ ...FEISHU_CARD_V2_PROFILE, ...override }),
      (error) => error.name === 'ImCapabilityProfile' && error.code === code,
      JSON.stringify(override),
    );
  }
});

test('createImCapabilityProfile accepts middle, legacy medium, [32,124]px row_height and 32..999px row_max_height', () => {
  for (const table of [
    { row_height: 'middle' },
    { row_height: 'medium' },
    { row_height: '32px' },
    { row_height: '124px' },
    { row_height: 'auto', row_max_height: '32px' },
    { row_height: 'auto', row_max_height: '999px' },
  ]) {
    const profile = createImCapabilityProfile({
      ...FEISHU_CARD_V2_PROFILE,
      table: { ...FEISHU_CARD_V2_PROFILE.table, ...table },
    });
    assert.equal(profile.table.row_height, table.row_height);
    if ('row_max_height' in table) {
      assert.equal(profile.table.row_max_height, table.row_max_height);
    }
  }
});

test('px_scroll widths stay within profile bounds for 2/3/4/5-column tables', () => {
  // 2-column short table fits the viewport (both widths near the minimum).
  const shortTwo = tableSpec(
    ['名称', '值'],
    [['A', '1'], ['B', '2']],
  );
  const shortTwoTable = renderedTable(shortTwo);
  const shortTwoPx = shortTwoTable.columns.map((column) =>
    Number.parseInt(column.width, 10),
  );
  for (const px of shortTwoPx) {
    assert.equal(px >= 100 && px <= 260, true);
    assert.match(String(px), /^\d+$/);
  }
  assert.equal(
    shortTwoTable.columns.every((column) => column.width.endsWith('px')),
    true,
  );
  assert.equal(shortTwoPx.reduce((sum, px) => sum + px, 0) <= 480, true);

  // 3/4/5-column tables: long content maps to the upper bound; the table stays
  // native (horizontal scroll is handled by the native table viewport).
  const longCell = '很长的单元格内容用于触发列宽上限映射'.repeat(8);
  for (const count of [3, 4, 5]) {
    const spec = tableSpec(
      Array.from({ length: count }, (_, index) => `列${index}`),
      [Array.from({ length: count }, () => longCell)],
    );
    const table = renderedTable(spec);
    assert.equal(table.columns.length, count);
    for (const column of table.columns) {
      assert.equal(column.width, '260px');
    }
    assert.equal(resolveTableLayoutMode(spec), 'native_table');
  }

  // Every auto width lands inside the configured bounds even with mixed content.
  for (const count of [2, 3, 4, 5]) {
    const spec = tableSpec(
      Array.from({ length: count }, (_, index) => `Col ${index}`),
      [
        Array.from({ length: count }, (_, index) =>
          index % 2 === 0 ? 'x' : longCell,
        ),
      ],
    );
    const table = renderedTable(spec);
    for (const column of table.columns) {
      const px = Number.parseInt(column.width, 10);
      assert.equal(Number.isInteger(px), true);
      assert.equal(px >= 100 && px <= 260, true, column.width);
    }
  }
});

test('px_scroll preserves explicit column widths and honors custom bounds', () => {
  const spec = tableSpec(
    [
      { display_name: '名称', width: '120px' },
      { display_name: '占比', width: '33%' },
      '说明',
      '状态',
    ],
    [['api', '10%', '很长的说明文字'.repeat(4), '正常']],
  );
  const table = renderedTable(spec);
  assert.equal(table.columns[0].width, '120px');
  assert.equal(table.columns[1].width, '33%');
  assert.match(table.columns[2].width, /^\d+px$/);
  assert.match(table.columns[3].width, /^\d+px$/);
  assert.deepEqual(
    resolveColumnWidths(normalizeTableSpec(spec)).slice(0, 2),
    ['120px', '33%'],
  );

  const custom = profileWithTable({
    column_px_bounds: { min: 80, max: 200 },
  });
  const customTable = renderedTable(
    tableSpec(['名称', '说明'], [['a', '很长的说明文字'.repeat(5)]]),
    { profile: custom },
  );
  for (const column of customTable.columns) {
    const px = Number.parseInt(column.width, 10);
    assert.equal(px >= 80 && px <= 200, true, column.width);
  }
  // Explicit widths stay verbatim under custom bounds too.
  const explicit = renderedTable(
    tableSpec(
      [{ display_name: '名称', width: '150px' }, '说明'],
      [['a', 'x']],
    ),
    { profile: custom },
  );
  assert.equal(explicit.columns[0].width, '150px');
});

test('width_strategy percent_fit and auto switch behavior through the profile', () => {
  const spec = tableSpec(
    ['A', 'B', 'C'],
    [['x', 'y', 'z']],
  );
  const percentProfile = profileWithTable({ width_strategy: 'percent_fit' });
  const percentTable = renderedTable(spec, { profile: percentProfile });
  assert.deepEqual(
    percentTable.columns.map((column) => column.width),
    ['34%', '33%', '33%'],
  );

  const percentExplicit = renderedTable(
    tableSpec(
      [{ display_name: 'A', width: '50%' }, 'B'],
      [['x', 'y']],
    ),
    { profile: percentProfile },
  );
  assert.equal(percentExplicit.columns[0].width, '50%');
  assert.equal(percentExplicit.columns[1].width, '50%');

  const autoProfile = profileWithTable({ width_strategy: 'auto' });
  const autoTable = renderedTable(
    tableSpec(
      [{ display_name: 'A', width: '120px' }, 'B'],
      [['x', 'y']],
    ),
    { profile: autoProfile },
  );
  assert.equal(autoTable.columns[0].width, '120px');
  assert.equal('width' in autoTable.columns[1], false);
});

test('freeze_first_column resolves automatically, honors overrides, and respects profiles', () => {
  const twoCols = tableSpec(['A', 'B'], [['1', '2']]);
  const threeCols = tableSpec(['A', 'B', 'C'], [['1', '2', '3']]);
  const fourCols = tableSpec(['A', 'B', 'C', 'D'], [['1', '2', '3', '4']]);
  const fiveCols = tableSpec(['A', 'B', 'C', 'D', 'E'], [['1', '2', '3', '4', '5']]);

  assert.equal(resolveFreezeFirstColumn(normalizeTableSpec(twoCols)), false);
  assert.equal(resolveFreezeFirstColumn(normalizeTableSpec(threeCols)), true);
  assert.equal(resolveFreezeFirstColumn(normalizeTableSpec(fourCols)), true);
  assert.equal(resolveFreezeFirstColumn(normalizeTableSpec(fiveCols)), true);

  assert.equal(renderedTable(twoCols).freeze_first_column, false);
  assert.equal(renderedTable(threeCols).freeze_first_column, true);
  assert.equal(renderedTable(fourCols).freeze_first_column, true);
  assert.equal(renderedTable(fiveCols).freeze_first_column, true);

  // Explicit overrides win.
  assert.equal(
    renderedTable({ ...twoCols, freeze_first_column: true }).freeze_first_column,
    true,
  );
  assert.equal(
    renderedTable({ ...fourCols, freeze_first_column: false }).freeze_first_column,
    false,
  );

  // Unsupported profile forces false even with an explicit true.
  const noFreeze = profileWithTable({
    freeze_first_column: { supported: false, auto_min_columns: 3 },
  });
  assert.equal(
    renderedTable({ ...fourCols, freeze_first_column: true }, { profile: noFreeze })
      .freeze_first_column,
    false,
  );

  // Custom auto threshold is profile-driven.
  const thresholdFour = profileWithTable({
    freeze_first_column: { supported: true, auto_min_columns: 4 },
  });
  assert.equal(
    renderedTable(threeCols, { profile: thresholdFour }).freeze_first_column,
    false,
  );
  assert.equal(
    renderedTable(fourCols, { profile: thresholdFour }).freeze_first_column,
    true,
  );

  // Validation accepts boolean freeze_first_column and rejects other types.
  assert.equal(
    validateTableSpec({ ...fourCols, freeze_first_column: true }).ok,
    true,
  );
  const invalid = validateTableSpec({ ...fourCols, freeze_first_column: 'yes' });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((entry) => entry.code === 'INVALID_TYPE'));
});

test('pagination defaults to 10, uses native pages above 10 rows, and clamps overrides', () => {
  const rowsOf = (count) =>
    Array.from({ length: count }, (_, index) => [`row${index}`, String(index)]);
  const columns = ['名称', '值'];

  const ten = renderedTable(tableSpec(columns, rowsOf(10)));
  assert.equal(ten.page_size, 10);

  const fifteen = renderedTable(tableSpec(columns, rowsOf(15)));
  assert.equal(fifteen.page_size, 10);
  assert.equal(fifteen.rows.length, 15);

  for (const pageSize of [1, 3, 10]) {
    const table = renderedTable(
      tableSpec(columns, rowsOf(5), { page_size: pageSize }),
    );
    assert.equal(table.page_size, pageSize);
  }
  for (const bad of [0, 11, 2.5, '5']) {
    assert.equal(
      validateTableSpec(tableSpec(columns, rowsOf(2), { page_size: bad })).ok,
      false,
    );
  }

  // Explicit page_size is validated against profile.table.pagination.max_page_size.
  const smallPages = profileWithTable({
    pagination: { supported: true, default_page_size: 5, max_page_size: 5 },
  });
  assert.equal(
    renderedTable(tableSpec(columns, rowsOf(12)), { profile: smallPages }).page_size,
    5,
  );
  assert.equal(
    renderedTable(tableSpec(columns, rowsOf(2), { page_size: 3 }), {
      profile: smallPages,
    }).page_size,
    3,
  );
  assert.equal(
    validateTableSpec(tableSpec(columns, rowsOf(2), { page_size: 6 }), {
      profile: smallPages,
    }).ok,
    false,
  );
  assert.equal(
    validateTableSpec(tableSpec(columns, rowsOf(2), { page_size: 11 })).ok,
    false,
  );

  // Pagination unsupported still emits a valid page_size within the profile max.
  const noPagination = profileWithTable({
    pagination: { supported: false, default_page_size: 10, max_page_size: 10 },
  });
  const noPageTable = renderedTable(tableSpec(columns, rowsOf(12)), {
    profile: noPagination,
  });
  assert.equal(noPageTable.page_size <= 10, true);
});

test('markdown tables default to lark_md, preserve explicit data_type, and strip for plain_text profiles', () => {
  const md = [
    '| 服务 | 说明 |',
    '| --- | --- |',
    '| `api` | 使用 `lark_md` 渲染 [文档](https://example.com/doc) |',
  ].join('\n');
  const segments = parseMarkdownSegments(md);
  assert.equal(segments.length, 1);
  assert.deepEqual(
    segments[0].spec.columns.map((column) => column.data_type),
    ['lark_md', 'lark_md'],
  );
  const card = JSON.parse(buildCardContent(md));
  const table = card.body.elements.find((element) => element.tag === 'table');
  assert.ok(table);
  assert.equal(table.columns[0].data_type, 'lark_md');
  assert.equal(table.columns[1].data_type, 'lark_md');
  assert.equal(table.rows[0].col_0, '`api`');
  assert.equal(
    table.rows[0].col_1,
    '使用 `lark_md` 渲染 [文档](https://example.com/doc)',
  );

  // Explicit data_type values are preserved.
  const explicit = renderedTable(
    tableSpec(
      [
        { display_name: '文本', data_type: 'text' },
        { display_name: 'MD', data_type: 'markdown' },
        { display_name: 'LM', data_type: 'lark_md' },
        { display_name: '数字', data_type: 'number' },
        { display_name: '状态', data_type: 'options' },
      ],
      [['`a`', '`b`', '`c`', 42, { text: '正常', color: 'green' }]],
    ),
  );
  assert.deepEqual(
    explicit.columns.map((column) => column.data_type),
    ['text', 'markdown', 'lark_md', 'number', 'options'],
  );

  // Plain-text IM profile emits text columns and strips bare backticks.
  const plainProfile = profileWithTable({ cell_rich_text: 'plain_text' });
  const plain = renderedTable(
    tableSpec(
      [
        { display_name: '文本', data_type: 'text' },
        { display_name: 'MD', data_type: 'markdown' },
        { display_name: '默认' },
        { display_name: '状态', data_type: 'options' },
      ],
      [['`plain`', 'use `code` here', '`auto`', { text: '正常', color: 'green' }]],
    ),
    { profile: plainProfile },
  );
  assert.deepEqual(
    plain.columns.map((column) => column.data_type),
    ['text', 'text', 'text', 'options'],
  );
  assert.equal(plain.rows[0].c0, 'plain');
  assert.equal(plain.rows[0].c1, 'use code here');
  assert.equal(plain.rows[0].c2, 'auto');
  assert.deepEqual(plain.rows[0].c3, [{ text: '正常', color: 'green' }]);

  // Safe links still render under lark_md; unsafe links are rejected with a warning.
  const warnings = [];
  const safe = renderedTable(
    tableSpec(['说明'], [['[文档](https://example.com/doc)']]),
    { warnings },
  );
  assert.equal(safe.rows[0].c0, '[文档](https://example.com/doc)');
  assert.deepEqual(warnings, []);
  const rejected = renderedTable(
    tableSpec(
      [{ display_name: '说明', data_type: 'lark_md' }],
      [['[点我](javascript:alert(1))']],
    ),
    { warnings },
  );
  assert.equal(rejected.rows[0].c0.includes('javascript:'), false);
  assert.ok(warnings.some((entry) => entry.code === 'UNSAFE_CELL_LINK_REJECTED'));
});

test('row_height defaults to auto without row_max_height cap and header lines default to 2', () => {
  const spec = tableSpec(['名称', '说明'], [['a', 'b']]);

  const table = renderedTable(spec);
  assert.equal(table.row_height, 'auto');
  assert.equal('row_max_height' in table, false);
  assert.equal(table.header_style.lines, 2);

  // Explicit row_max_height is emitted; fixed/preset heights never emit it.
  const capped = renderedTable({ ...spec, row_max_height: '160px' });
  assert.equal(capped.row_max_height, '160px');
  for (const height of ['low', 'middle', 'high']) {
    const fixed = renderedTable({ ...spec, row_height: height });
    assert.equal(fixed.row_height, height);
    assert.equal('row_max_height' in fixed, false);
  }
  // Schema-aligned Card 2.0 row_height: legacy alias medium normalizes to
  // middle, and explicit [32,124]px heights pass through unchanged.
  assert.equal(renderedTable({ ...spec, row_height: 'medium' }).row_height, 'middle');
  assert.equal(
    normalizeTableSpec({ ...spec, row_height: 'medium' }).row_height,
    'medium',
    'normalized TableSpec keeps the accepted input value',
  );
  assert.equal(renderedTable({ ...spec, row_height: '32px' }).row_height, '32px');
  assert.equal(renderedTable({ ...spec, row_height: '124px' }).row_height, '124px');

  // Profile row_max_height applies only when the spec omits it.
  const profileCap = profileWithTable({ row_max_height: '140px' });
  assert.equal(renderedTable(spec, { profile: profileCap }).row_max_height, '140px');
  assert.equal(
    renderedTable({ ...spec, row_max_height: '90px' }, { profile: profileCap })
      .row_max_height,
    '90px',
  );

  // Profile header_lines and explicit render option overrides.
  const threeLineProfile = profileWithTable({ header_lines: 3 });
  assert.equal(
    renderedTable(spec, { profile: threeLineProfile }).header_style.lines,
    3,
  );
  assert.equal(
    renderedTable(spec, { profile: threeLineProfile, header_lines: 1 })
      .header_style.lines,
    1,
  );
  const card = renderTableCard(spec, { header_lines: 4 });
  assert.equal(collectByTag(card, 'table')[0].header_style.lines, 4);
});

test('hard limits degrade to kv_cards at 50/100/5 boundaries and on code fences', () => {
  const wide51 = tableSpec(
    Array.from({ length: 51 }, (_, index) => `C${index}`),
    [Array.from({ length: 51 }, (_, index) => String(index))],
  );
  assert.equal(resolveTableLayoutMode(wide51), 'kv_cards');
  const wide51Elements = renderTableElements(wide51);
  assert.equal(collectByTag(wide51Elements, 'table').length, 0);
  assert.ok(wide51Elements.every((element) => element.tag === 'markdown'));

  const wide50 = tableSpec(
    Array.from({ length: 50 }, (_, index) => `C${index}`),
    [Array.from({ length: 50 }, (_, index) => String(index))],
  );
  assert.equal(resolveTableLayoutMode(wide50), 'native_table');
  assert.equal(collectByTag(renderTableElements(wide50), 'table').length, 1);

  const rows101 = tableSpec(
    ['名称'],
    Array.from({ length: 101 }, (_, index) => [`row${index}`]),
  );
  assert.equal(resolveTableLayoutMode(rows101), 'kv_cards');
  assert.equal(collectByTag(renderTableElements(rows101), 'table').length, 0);

  const rows100 = tableSpec(
    ['名称'],
    Array.from({ length: 100 }, (_, index) => [`row${index}`]),
  );
  assert.equal(resolveTableLayoutMode(rows100), 'native_table');
  assert.equal(collectByTag(renderTableElements(rows100), 'table').length, 1);

  // Code fence in a cell triggers kv_cards when disallow_code_fence is true.
  const fenced = tableSpec(
    ['名称', '代码'],
    [['a', '```js\nconst x = 1;\n```']],
  );
  assert.equal(resolveTableLayoutMode(fenced), 'kv_cards');
  assert.equal(collectByTag(renderTableElements(fenced), 'table').length, 0);

  // Custom profile can allow fences and adjust hard limits.
  const allowFences = profileWithTable({
    hard_limits: {
      max_columns: 2,
      max_rows: 10,
      max_tables_per_card: 2,
      disallow_code_fence: false,
    },
  });
  assert.equal(resolveTableLayoutMode(fenced, allowFences), 'native_table');
  assert.equal(collectByTag(renderTableElements(fenced, { profile: allowFences }), 'table').length, 1);
  assert.equal(resolveTableLayoutMode(wide50, allowFences), 'kv_cards');
});

test('more than five tables per card degrades the 6th table through blocks and reply', () => {
  const simpleTable = tableSpec(['A', 'B'], [['1', '2']]);
  const blocks = Array.from({ length: 6 }, () => ({
    type: 'table',
    table: simpleTable,
  }));
  const elements = renderBlocksToElements(blocks);
  assert.equal(collectByTag(elements, 'table').length, 5);
  assert.equal(elements.filter((element) => element.tag === 'markdown').length, 1);

  const mdTable = '| A | B |\n| --- | --- |\n| 1 | 2 |';
  const md = Array.from({ length: 6 }, () => mdTable).join('\n\n');
  const card = JSON.parse(buildCardContent(md));
  assert.equal(collectByTag(card, 'table').length, 5);
  assert.equal(
    card.body.elements.some(
      (element) => element.tag === 'markdown' && element.content.includes('**1. 1**'),
    ),
    true,
  );
});

test('explicit kv_cards, explicit wide_fallback, and unsupported profiles switch layout', () => {
  const spec = tableSpec(
    ['A', 'B', 'C'],
    [['1', '2', '3']],
  );
  assert.equal(resolveTableLayoutMode({ ...spec, mode: 'kv_cards' }), 'kv_cards');
  assert.equal(
    resolveTableLayoutMode({ ...spec, mode: 'wide_fallback' }),
    'wide_fallback',
  );
  const kvElements = renderTableElements({ ...spec, mode: 'kv_cards' });
  assert.equal(collectByTag(kvElements, 'table').length, 0);
  assert.ok(kvElements.some((element) => element.tag === 'markdown'));

  // Explicit native_table still respects hard limits.
  const tooWideNative = {
    ...tableSpec(
      Array.from({ length: 51 }, (_, index) => `C${index}`),
      [Array.from({ length: 51 }, (_, index) => String(index))],
    ),
    mode: 'native_table',
  };
  assert.equal(resolveTableLayoutMode(tooWideNative), 'kv_cards');

  // Cross-IM profile: a plain-text IM without native tables degrades even explicit native_table.
  const plainIm = createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    profile_id: 'plain_im',
    im: 'generic_plain',
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      native_table_supported: false,
      width_strategy: 'percent_fit',
      cell_rich_text: 'plain_text',
    },
  });
  assert.equal(resolveTableLayoutMode(spec, plainIm), 'kv_cards');
  assert.equal(
    resolveTableLayoutMode({ ...spec, mode: 'native_table' }, plainIm),
    'kv_cards',
  );
  const plainElements = renderTableElements(
    tableSpec(['A', 'B'], [['`1`', '2']]),
    { profile: plainIm },
  );
  assert.equal(collectByTag(plainElements, 'table').length, 0);
  const plainKv = plainElements
    .filter((element) => element.tag === 'markdown')
    .map((element) => element.content)
    .join('\n');
  assert.equal(plainKv.includes('`'), false);
});

test('protocol diagnostic sanitizer allowlists freeze_first_column and row_max_height paths', () => {
  const freeze = sanitizeProtocolDiagnostic({
    path: '$.tables[0].freeze_first_column',
    code: 'INVALID_TYPE',
    message: 'must be a boolean',
  });
  assert.equal(freeze.field, 'tables[0].freeze_first_column');

  const maxHeight = sanitizeProtocolDiagnostic({
    path: '$.tables[0].row_max_height',
    code: 'INVALID_ROW_MAX_HEIGHT',
    message: 'must match pattern',
  });
  assert.equal(maxHeight.field, 'tables[0].row_max_height');

  const unknown = sanitizeProtocolDiagnostic({
    path: '$.tables[0].ghost_field',
    code: 'UNKNOWN_FIELD',
    message: 'is not part of TableSpec',
  });
  assert.equal(unknown.field, 'tables[0]');
});

// ── Codex Round 2 regressions ──

test('UX-009 P1: nested table blocks inside collapsible_panel render kv_cards, never nested native table', () => {
  const rootSpec = tableSpec(['名称', '值'], [['root', '1']]);
  const nestedSpec = tableSpec(['名称', '值'], [['nested', '2']]);
  const elements = renderBlocksToElements([
    { type: 'table', table: rootSpec },
    {
      type: 'collapsible',
      title: '详情',
      blocks: [
        { type: 'table', table: nestedSpec },
        {
          type: 'review_bug_matrix',
          categories: [{ category: 'auth', p0: 1, p1: 0, p2: 0 }],
        },
      ],
    },
  ]);
  assert.equal(collectByTag(elements, 'table').length, 1, 'only the root table is native');
  const panel = collectByTag(elements, 'collapsible_panel')[0];
  assert.ok(panel, 'collapsible_panel expected');
  assert.equal(collectByTag(panel, 'table').length, 0, 'no native table may be nested in collapsible_panel');
  const panelMarkdown = collectByTag(panel, 'markdown')
    .map((element) => element.content)
    .join('\n');
  assert.ok(panelMarkdown.includes('**1. nested**'), 'nested table rendered as kv_cards');
  assert.ok(panelMarkdown.includes('**1. auth**'), 'nested review matrix rendered as kv_cards');
});

test('UX-009 P2: review_round_matrix precheck uses the same table_index as renderer (6th table warns)', () => {
  const simpleTable = { type: 'table', table: tableSpec(['A', 'B'], [['1', '2']]) };
  const roundBlock = {
    type: 'review_round_matrix',
    rounds: [{
      round: 1,
      verdict: 'approved',
      p0: 0,
      p1: 0,
      p2: 0,
      resolved: { p0: 0, p1: 0, p2: 0 },
      url: 'https://example.com/review/1',
    }],
  };

  const fifthWarnings = [];
  const fifth = renderBlocksToElements(
    [...Array.from({ length: 4 }, () => simpleTable), roundBlock],
    { warnings: fifthWarnings },
  );
  assert.equal(collectByTag(fifth, 'table').length, 5, '5th table stays native');
  assert.equal(
    fifthWarnings.some((entry) => entry.code === 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED'),
    false,
  );

  const sixthWarnings = [];
  const sixth = renderBlocksToElements(
    [...Array.from({ length: 5 }, () => simpleTable), roundBlock],
    { warnings: sixthWarnings },
  );
  assert.equal(collectByTag(sixth, 'table').length, 5, '6th table degrades');
  assert.equal(
    sixthWarnings.some((entry) => entry.code === 'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED'),
    true,
    'precheck must see table_index 5 and emit fallback warning',
  );
});

test('UX-009 P2: containsCodeFence ignores spec.title and column display_name, only cell text', () => {
  const spec = tableSpec(
    [
      { display_name: '```js\n标题代码```', data_type: 'text' },
      { display_name: '说明', data_type: 'text' },
    ],
    [['普通内容', '另一格']],
    { title: '```fence in title```', mode: 'native_table' },
  );
  assert.equal(validateTableSpec(spec).ok, true);
  assert.equal(resolveTableLayoutMode(spec), 'native_table');
  const elements = renderTableElements(spec);
  const table = collectByTag(elements, 'table')[0];
  assert.ok(table, 'title/display_name fences must not degrade the table');
  assert.equal(table.columns[0].display_name, '```js\n标题代码```');

  // Actual fenced code in a cell still triggers the hard limit.
  const cellFenced = tableSpec(
    ['名称', '代码'],
    [['a', '```js\nconst x = 1;\n```']],
  );
  assert.equal(resolveTableLayoutMode(cellFenced), 'kv_cards');
});
