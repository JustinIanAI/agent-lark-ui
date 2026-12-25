import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as publicApi from '../src/index.mjs';
import {
  DEFAULT_ROW_HEIGHT,
  DEFAULT_ROW_MAX_HEIGHT,
  NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH,
  NATIVE_TABLE_MAX_COLUMNS,
  ROW_HEIGHT_PX_RE,
  ROW_MAX_HEIGHT_RE,
  TABLE_ROW_HEIGHTS,
  TableSpecError,
  assertValidTableSpec,
  isValidRowHeight,
  normalizeTableSpec,
  resolveColumnWidths,
  renderTableCard,
  renderTableElements,
  resolveTableLayoutMode,
  validateTableSpec,
} from '../src/table-card.mjs';
import {
  FEISHU_CARD_V2_PROFILE,
  TABLE_ROW_HEIGHT_PX_RE,
  TABLE_ROW_HEIGHTS as CAPABILITY_TABLE_ROW_HEIGHTS,
  TABLE_ROW_MAX_HEIGHT_RE,
  isValidTableRowHeight,
} from '../src/im-capability.mjs';
import { degradeCardBudget } from '../src/card-budget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

function nativeSpec(overrides = {}) {
  return {
    title: '本周发布指标',
    columns: [
      { name: 'service', display_name: '服务' },
      { name: 'p95_ms', display_name: 'P95 延迟', data_type: 'number' },
      { name: 'error_rate', display_name: '错误率' },
      { name: 'status', display_name: '状态', data_type: 'options' },
    ],
    rows: [
      {
        service: 'api-gateway',
        p95_ms: 128,
        error_rate: '0.02%',
        status: { text: '正常', color: 'green' },
      },
      {
        service: 'billing-sync',
        p95_ms: 340,
        error_rate: '1.20%',
        status: { text: '需关注', color: 'orange' },
      },
    ],
    ...overrides,
  };
}

function longSpec(overrides = {}) {
  return {
    title: '发布方案对比',
    columns: [
      { name: 'plan', display_name: '方案' },
      { name: 'pros', display_name: '优点' },
      { name: 'risks', display_name: '风险' },
    ],
    rows: [
      {
        plan: '方案 A',
        pros: '先灰度 10% 流量观察核心指标，确认稳定后再逐步放量到全部线上实例。',
        risks: '整体发布周期变长，需要额外安排一次值班观察窗口，但可以显著降低回滚成本。',
      },
      {
        plan: '方案 B',
        pros: '一次性完成全部实例升级，最快恢复新功能上线节奏并减少沟通协调次数。',
        risks: '若核心接口出现异常将影响全部用户，需要提前准备完整的一键回滚脚本与演练。',
      },
    ],
    ...overrides,
  };
}

function wideSpec(overrides = {}) {
  return {
    title: '多区域容量矩阵',
    columns: [
      { name: 'region', display_name: '区域' },
      { name: 'a', display_name: '指标 A' },
      { name: 'b', display_name: '指标 B' },
      { name: 'c', display_name: '指标 C' },
      { name: 'd', display_name: '指标 D' },
      { name: 'e', display_name: '指标 E' },
      { name: 'f', display_name: '指标 F' },
    ],
    rows: [
      { region: 'cn-east', a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 },
      { region: 'cn-north', a: 7, b: 8, c: 9, d: 10, e: 11, f: 12 },
      { region: 'ap-south', a: 13, b: 14, c: 15, d: 16, e: 17, f: 18 },
    ],
    ...overrides,
  };
}

const PERCENT_PROFILE = {
  ...FEISHU_CARD_V2_PROFILE,
  table: {
    ...FEISHU_CARD_V2_PROFILE.table,
    width_strategy: 'percent_fit',
  },
};

test('table constants match the three-tier thresholds and row height defaults', () => {
  assert.equal(NATIVE_TABLE_MAX_COLUMNS, 5);
  assert.equal(NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH, 120);
  assert.equal(publicApi.NATIVE_TABLE_MAX_COLUMNS, 5);
  assert.equal(publicApi.NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH, 120);
  assert.deepEqual([...TABLE_ROW_HEIGHTS], ['low', 'middle', 'high', 'auto']);
  assert.equal(TABLE_ROW_HEIGHTS, CAPABILITY_TABLE_ROW_HEIGHTS);
  assert.equal(ROW_HEIGHT_PX_RE, TABLE_ROW_HEIGHT_PX_RE);
  assert.equal(ROW_MAX_HEIGHT_RE, TABLE_ROW_MAX_HEIGHT_RE);
  assert.equal(isValidRowHeight, isValidTableRowHeight);
  assert.equal(DEFAULT_ROW_HEIGHT, 'auto');
  assert.equal(DEFAULT_ROW_MAX_HEIGHT, null);
  // Official Card 2.0 row_height px range is [32, 124]px.
  assert.equal(ROW_HEIGHT_PX_RE.test('32px'), true);
  assert.equal(ROW_HEIGHT_PX_RE.test('124px'), true);
  assert.equal(ROW_HEIGHT_PX_RE.test('31px'), false);
  assert.equal(ROW_HEIGHT_PX_RE.test('125px'), false);
  // row_max_height is tightened to 32px..999px.
  assert.equal(ROW_MAX_HEIGHT_RE.test('32px'), true);
  assert.equal(ROW_MAX_HEIGHT_RE.test('999px'), true);
  assert.equal(ROW_MAX_HEIGHT_RE.test('31px'), false);
  assert.equal(ROW_MAX_HEIGHT_RE.test('0px'), false);
  assert.equal(ROW_MAX_HEIGHT_RE.test('1000px'), false);
  assert.equal(ROW_MAX_HEIGHT_RE.test('01px'), false);
  assert.equal(ROW_MAX_HEIGHT_RE.test('120'), false);
});

test('normalizeTableSpec applies defaults and canonicalizes option pills', () => {
  const input = nativeSpec();
  const snapshot = JSON.stringify(input);
  const normalized = normalizeTableSpec(input);
  assert.equal(JSON.stringify(input), snapshot);

  assert.equal(normalized.title, '本周发布指标');
  assert.equal(normalized.page_size, 10);
  assert.equal(normalized.row_height, 'auto');
  assert.equal('row_max_height' in normalized, false);
  assert.equal(normalized.mode, 'auto');
  assert.deepEqual(
    normalized.columns.map((column) => column.data_type),
    ['lark_md', 'number', 'lark_md', 'options'],
  );
  // Single pill object becomes a 1-element array; missing color defaults to blue.
  assert.deepEqual(normalized.rows[0].status, [{ text: '正常', color: 'green' }]);
  assert.equal(normalized.rows[0].p95_ms, 128);

  const sanitized = normalizeTableSpec(
    nativeSpec({
      title: '  带空格的标题  ',
      rows: [
        {
          service: 'api',
          p95_ms: '128',
          error_rate: '0%',
          status: [{ text: ' 正常 ', color: 'green' }, { text: '灰度中' }],
        },
      ],
    }),
  );
  assert.equal(sanitized.title, '带空格的标题');
  assert.deepEqual(sanitized.rows[0].status, [
    { text: '正常', color: 'green' },
    { text: '灰度中', color: 'blue' },
  ]);
});

test('normalizeTableSpec preserves optional column width and horizontal_align', () => {
  const normalized = normalizeTableSpec(
    nativeSpec({
      columns: [
        {
          name: 'service',
          display_name: '服务',
          width: '120px',
          horizontal_align: 'left',
        },
        { name: 'p95_ms', display_name: 'P95', data_type: 'number', horizontal_align: 'right' },
        { name: 'error_rate', display_name: '错误率' },
        { name: 'status', display_name: '状态', data_type: 'options' },
      ],
    }),
  );
  assert.equal(normalized.columns[0].width, '120px');
  assert.equal(normalized.columns[0].horizontal_align, 'left');
  assert.equal(normalized.columns[1].horizontal_align, 'right');
  assert.equal('width' in normalized.columns[1], false);
  assert.equal('horizontal_align' in normalized.columns[2], false);
});

test('normalizeTableSpec resolves row_height/row_max_height defaults and rules', () => {
  for (const height of ['low', 'middle', 'high', '32px', '124px']) {
    const normalized = normalizeTableSpec(nativeSpec({ row_height: height }));
    assert.equal(normalized.row_height, height);
    assert.equal('row_max_height' in normalized, false);
    assert.equal(validateTableSpec(nativeSpec({ row_height: height })).ok, true);
  }
  // Legacy alias `medium` is accepted and normalized at render time.
  assert.equal(normalizeTableSpec(nativeSpec({ row_height: 'medium' })).row_height, 'medium');
  assert.equal(validateTableSpec(nativeSpec({ row_height: 'medium' })).ok, true);
  for (const invalidHeight of ['31px', '125px', 'tall']) {
    const result = validateTableSpec(nativeSpec({ row_height: invalidHeight }));
    assert.equal(result.ok, false, invalidHeight);
    assert.ok(result.errors.some((entry) => entry.code === 'INVALID_ROW_HEIGHT'));
  }
  assert.equal(normalizeTableSpec(nativeSpec({ row_height: 'auto', row_max_height: '80px' })).row_max_height, '80px');
  assert.equal(normalizeTableSpec(nativeSpec({ row_max_height: '32px' })).row_max_height, '32px');
  assert.equal(normalizeTableSpec(nativeSpec({ row_max_height: '999px' })).row_max_height, '999px');

  const bad = validateTableSpec(nativeSpec({ row_height: 'low', row_max_height: '80px' }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((entry) => entry.code === 'INVALID_ROW_MAX_HEIGHT'));
  for (const invalidMax of ['0px', '31px', '1000px']) {
    const invalid = validateTableSpec(nativeSpec({ row_max_height: invalidMax }));
    assert.equal(invalid.ok, false, invalidMax);
    assert.ok(invalid.errors.some((entry) => entry.code === 'INVALID_ROW_MAX_HEIGHT'));
  }
});

test('validateTableSpec rejects malformed specs fail-closed', () => {
  assert.equal(validateTableSpec(null).ok, false);
  assert.equal(validateTableSpec([]).ok, false);
  assert.equal(validateTableSpec('table').ok, false);

  const cases = [
    { ...nativeSpec(), extra: true },
    { ...nativeSpec(), title: 123 },
    { ...nativeSpec(), title: '   ' },
    { ...nativeSpec(), title: 'a'.repeat(201) },
    { ...nativeSpec(), columns: [] },
    { ...nativeSpec(), columns: 'nope' },
    { ...nativeSpec(), rows: 'nope' },
    { ...nativeSpec(), page_size: 0 },
    { ...nativeSpec(), page_size: 11 },
    { ...nativeSpec(), page_size: 2.5 },
    { ...nativeSpec(), page_size: '5' },
    { ...nativeSpec(), row_height: 'tall' },
    { ...nativeSpec(), row_max_height: '' },
    { ...nativeSpec(), row_max_height: '0px' },
    { ...nativeSpec(), row_max_height: '1000px' },
    { ...nativeSpec(), row_max_height: '120' },
    { ...nativeSpec(), row_max_height: 120 },
    { ...nativeSpec(), row_max_height: '01px' },
    { ...nativeSpec(), row_height: 'low', row_max_height: '80px' },
    { ...nativeSpec(), row_height: 'medium', row_max_height: '80px' },
    { ...nativeSpec(), mode: 'grid' },
  ];
  for (const input of cases) {
    assert.equal(validateTableSpec(input).ok, false, JSON.stringify(input));
  }
});

test('validateTableSpec rejects bad columns and unknown/missing cells', () => {
  const base = () => nativeSpec();

  const badColumn = (patch) =>
    validateTableSpec({
      ...base(),
      columns: [{ name: 'service', display_name: '服务', ...patch }],
      rows: [{ service: 'api' }],
    });
  for (const patch of [
    { extra: true },
    { name: '' },
    { name: '   ' },
    { name: 42 },
    { display_name: '' },
    { display_name: '   ' },
    { display_name: 'x'.repeat(201) },
    { data_type: 'date' },
    { width: 100 },
    { width: '' },
    { horizontal_align: 'justify' },
  ]) {
    const result = badColumn(patch);
    assert.equal(result.ok, false, JSON.stringify(patch));
    assert.ok(result.errors.length > 0);
  }

  const duplicate = validateTableSpec({
    ...base(),
    columns: [
      { name: 'same', display_name: 'A' },
      { name: 'same', display_name: 'B' },
    ],
    rows: [{ same: 'x' }],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.errors.some((entry) => entry.code === 'DUPLICATE_COLUMN_NAME'));

  const unknownRowField = validateTableSpec({
    ...base(),
    rows: [{ ...nativeSpec().rows[0], ghost: 'x' }],
  });
  assert.equal(unknownRowField.ok, false);
  assert.ok(unknownRowField.errors.some((entry) => entry.code === 'UNKNOWN_FIELD' && entry.path === '$.rows[0].ghost'));

  const missingCell = validateTableSpec({
    ...base(),
    rows: [{ service: 'api', p95_ms: 1, error_rate: '0%' }],
  });
  assert.equal(missingCell.ok, false);
  assert.ok(missingCell.errors.some((entry) => entry.code === 'MISSING_FIELD' && entry.path === '$.rows[0].status'));

  const badCellTypes = [
    { ...base().rows[0], p95_ms: {} },
    { ...base().rows[0], service: ['api'] },
    { ...base().rows[0], service: null },
    { ...base().rows[0], p95_ms: Number.NaN },
  ];
  for (const row of badCellTypes) {
    assert.equal(validateTableSpec({ ...base(), rows: [row] }).ok, false);
  }
});

test('validateTableSpec rejects invalid option pills and colors', () => {
  const withStatus = (status) =>
    validateTableSpec({
      ...nativeSpec(),
      rows: [{ ...nativeSpec().rows[0], status }],
    });

  for (const status of [
    'ok',
    42,
    [],
    [null],
    [{ text: '' }],
    [{ text: '   ' }],
    [{ text: 7 }],
    [{ text: '正常', color: 'pink' }],
    [{ text: '正常', extra: true }],
    { text: '正常', color: 'pink' },
    { text: '正常', extra: true },
  ]) {
    assert.equal(withStatus(status).ok, false, JSON.stringify(status));
  }
});

test('validateTableSpec validates wide_image with the strict img_key rules', () => {
  const withImage = (wide_image) => validateTableSpec(wideSpec({ wide_image }));

  assert.equal(withImage({ img_key: 'img_v2_matrix_shot' }).ok, true);
  assert.equal(withImage({ img_key: 'img_v2_matrix_shot', alt: ' 容量矩阵图 ' }).ok, true);

  for (const wide_image of [
    null,
    'img_v2_matrix_shot',
    {},
    { img_key: '' },
    { img_key: 'img_' },
    { img_key: 'pic_123' },
    { img_key: 'img_v2/bad' },
    { img_key: 'img_v2_..' },
    { img_key: 'img_' + 'a'.repeat(256) },
    { img_key: 'img_ok', alt: '' },
    { img_key: 'img_ok', alt: '   ' },
    { img_key: 'img_ok', alt: 'a'.repeat(201) },
    { img_key: 'img_ok', alt: 42 },
    { img_key: 'img_ok', caption: 'extra' },
  ]) {
    assert.equal(withImage(wide_image).ok, false, JSON.stringify(wide_image));
  }

  const normalized = normalizeTableSpec(wideSpec({ wide_image: { img_key: 'img_ok', alt: '  矩阵图  ' } }));
  assert.deepEqual(normalized.wide_image, { img_key: 'img_ok', alt: '矩阵图' });
});

test('assertValidTableSpec throws TableSpecError with structured errors', () => {
  assert.throws(
    () => assertValidTableSpec(nativeSpec({ mode: 'grid' })),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.name, 'TableSpecError');
        assert.ok(error instanceof TableSpecError);
        assert.ok(error.errors.some((entry) => entry.path === '$.mode'));
        return true;
      }
    ),
  );
  assert.equal(publicApi.normalizeTableSpec, normalizeTableSpec);
  assert.equal(publicApi.assertValidTableSpec, assertValidTableSpec);
  assert.equal(publicApi.resolveTableLayoutMode, resolveTableLayoutMode);
  assert.equal(publicApi.renderTableElements, renderTableElements);
  assert.equal(publicApi.renderTableCard, renderTableCard);
});

test('resolveTableLayoutMode: explicit modes override auto heuristics', () => {
  assert.equal(resolveTableLayoutMode(nativeSpec({ mode: 'kv_cards' })), 'kv_cards');
  assert.equal(resolveTableLayoutMode(wideSpec({ mode: 'native_table' })), 'native_table');
  assert.equal(resolveTableLayoutMode(nativeSpec({ mode: 'wide_fallback' })), 'wide_fallback');
  assert.equal(resolveTableLayoutMode(nativeSpec()), 'native_table');
  assert.equal(resolveTableLayoutMode(longSpec()), 'native_table');
  assert.equal(resolveTableLayoutMode(longSpec({ mode: 'kv_cards' })), 'kv_cards');
  assert.equal(resolveTableLayoutMode(wideSpec()), 'native_table');
  assert.equal(resolveTableLayoutMode(wideSpec({ mode: 'wide_fallback' })), 'wide_fallback');
});

test('resolveTableLayoutMode: hard limits at 50 columns, 100 rows, 5 tables and code fence', () => {
  const makeSpec = (columns, rows = 1, cell = '短文本') => ({
    columns: Array.from({ length: columns }, (_, index) => ({
      name: `c${index}`,
      display_name: `列${index}`,
    })),
    rows: Array.from({ length: rows }, () =>
      Object.fromEntries(Array.from({ length: columns }, (_, index) => [`c${index}`, cell])),
    ),
  });

  // Up to 50 columns stay native; 51 columns degrade to kv_cards.
  assert.equal(resolveTableLayoutMode(makeSpec(50)), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(51)), 'kv_cards');

  // Up to 100 rows stay native; 101 rows degrade to kv_cards.
  assert.equal(resolveTableLayoutMode(makeSpec(2, 100)), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(2, 101)), 'kv_cards');

  // Medium/long text, multiple lines and long option pills never degrade by themselves.
  const longSentences = '这是一段很长的中文说明文字。'.repeat(12);
  assert.equal(resolveTableLayoutMode(makeSpec(2, 1, longSentences)), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(2, 1, 'l1\nl2\nl3\nl4\nl5\nl6')), 'native_table');
  assert.equal(
    resolveTableLayoutMode({
      columns: [
        { name: 'name', display_name: '名称' },
        { name: 'status', display_name: '状态', data_type: 'options' },
      ],
      rows: [
        {
          name: 'api',
          status: [{ text: '字'.repeat(120) }],
        },
      ],
    }),
    'native_table',
  );

  // Fenced code triggers kv_cards even when short.
  assert.equal(resolveTableLayoutMode(makeSpec(2, 1, '```\ncode\n```')), 'kv_cards');
  // 6th table in a card exceeds max_tables_per_card = 5.
  assert.equal(resolveTableLayoutMode(makeSpec(2), FEISHU_CARD_V2_PROFILE, { table_index: 4 }), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(2), FEISHU_CARD_V2_PROFILE, { table_index: 5 }), 'kv_cards');
});

test('resolveTableLayoutMode honors custom profile table capability limits', () => {
  const makeSpec = (columns, rows = 1, cell = 'x') => ({
    columns: Array.from({ length: columns }, (_, index) => ({
      name: `c${index}`,
      display_name: `C${index}`,
    })),
    rows: Array.from({ length: rows }, () =>
      Object.fromEntries(Array.from({ length: columns }, (_, index) => [`c${index}`, cell])),
    ),
  });
  const noNative = {
    ...FEISHU_CARD_V2_PROFILE,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      native_table_supported: false,
    },
  };
  assert.equal(resolveTableLayoutMode(makeSpec(2), noNative), 'kv_cards');
  assert.equal(resolveTableLayoutMode({ ...makeSpec(2), mode: 'native_table' }, noNative), 'kv_cards');

  const twoColumnsOnly = {
    ...FEISHU_CARD_V2_PROFILE,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      hard_limits: {
        ...FEISHU_CARD_V2_PROFILE.table.hard_limits,
        max_columns: 2,
        max_rows: 2,
        max_tables_per_card: 1,
      },
    },
  };
  assert.equal(resolveTableLayoutMode(makeSpec(2), twoColumnsOnly), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(3), twoColumnsOnly), 'kv_cards');
  assert.equal(resolveTableLayoutMode(makeSpec(2, 2), twoColumnsOnly), 'native_table');
  assert.equal(resolveTableLayoutMode(makeSpec(2, 3), twoColumnsOnly), 'kv_cards');
  assert.equal(resolveTableLayoutMode(makeSpec(2), twoColumnsOnly, { table_index: 1 }), 'kv_cards');
  assert.equal(resolveTableLayoutMode(makeSpec(2), twoColumnsOnly, { table_index: 0 }), 'native_table');
});

test('resolveColumnWidths distributes remaining budget by max visual width', () => {
  // Equal weights: largest-remainder tie-break gives the earlier column the extra percent.
  const equal = normalizeTableSpec({
    columns: [
      { name: 'a', display_name: 'A' },
      { name: 'b', display_name: 'B' },
      { name: 'c', display_name: 'C' },
    ],
    rows: [{ a: 'x', b: 'y', c: 'z' }],
  });
  assert.deepEqual(resolveColumnWidths(equal, PERCENT_PROFILE), ['34%', '33%', '33%']);

  // Explicit percentages are reserved verbatim; auto columns split the remainder.
  const mixed = normalizeTableSpec({
    columns: [
      { name: 'a', display_name: 'A', width: '30%' },
      { name: 'b', display_name: 'B' },
      { name: 'c', display_name: 'C', width: '20%' },
      { name: 'd', display_name: 'D' },
    ],
    rows: [{ a: 'x', b: 'bb', c: 'y', d: 'dddd' }],
  });
  const widths = resolveColumnWidths(mixed, PERCENT_PROFILE);
  assert.equal(widths[0], '30%');
  assert.equal(widths[2], '20%');
  assert.equal(Number.parseInt(widths[1], 10) + Number.parseInt(widths[3], 10), 50);
  assert.equal(Number.parseInt(widths[1], 10) > 0, true);
  assert.equal(Number.parseInt(widths[3], 10) > Number.parseInt(widths[1], 10), true);

  // Explicit non-percentage width is kept verbatim and does not reserve % budget.
  const px = normalizeTableSpec({
    columns: [
      { name: 'a', display_name: 'A', width: '120px' },
      { name: 'b', display_name: 'B' },
    ],
    rows: [{ a: 'x', b: 'y' }],
  });
  assert.deepEqual(resolveColumnWidths(px, PERCENT_PROFILE), ['120px', '100%']);

  // All-explicit columns are untouched.
  const allExplicit = normalizeTableSpec({
    columns: [
      { name: 'a', display_name: 'A', width: '60%' },
      { name: 'b', display_name: 'B', width: '60%' },
    ],
    rows: [{ a: 'x', b: 'y' }],
  });
  assert.deepEqual(resolveColumnWidths(allExplicit, PERCENT_PROFILE), ['60%', '60%']);

  // Overflowing explicit percentages cap reserved budget at 99 so auto columns still get >=1%.
  const overflow = normalizeTableSpec({
    columns: [
      { name: 'a', display_name: 'A', width: '60%' },
      { name: 'b', display_name: 'B', width: '60%' },
      { name: 'c', display_name: 'C' },
    ],
    rows: [{ a: 'x', b: 'y', c: 'z' }],
  });
  const overflowWidths = resolveColumnWidths(overflow, PERCENT_PROFILE);
  assert.equal(overflowWidths[0], '60%');
  assert.equal(overflowWidths[1], '60%');
  assert.equal(overflowWidths[2], '1%');
});

test('UX-008 resolveColumnWidths damps auto widths with column-count floor/cap', () => {
  const autoSpec = (names, widths, extra = {}) =>
    normalizeTableSpec({
      columns: names.map((name, index) => ({
        name,
        display_name: String.fromCharCode(65 + index),
        ...(widths[index] !== undefined ? { width: widths[index] } : {}),
      })),
      rows: [Object.fromEntries(names.map((name, index) => [name, 'x'.repeat(Math.max(1, widths[index] ?? 1))]))],
      ...extra,
    });
  const widthsOf = (lengths) =>
    resolveColumnWidths(
      normalizeTableSpec({
        columns: lengths.map((_, index) => ({ name: `c${index}`, display_name: String.fromCharCode(65 + index) })),
        rows: [Object.fromEntries(lengths.map((length, index) => [`c${index}`, 'x'.repeat(length)]))],
      }),
      PERCENT_PROFILE,
    );

  // 3-column check table 25:6:100 stays within [16,58] and sums to 100.
  const check = widthsOf([25, 6, 100]);
  assert.deepEqual(check, ['33%', '16%', '51%']);
  assert.equal(
    check.reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    100,
  );
  for (const w of check) {
    const pct = Number.parseInt(w, 10);
    assert.equal(pct >= 16 && pct <= 58, true);
  }

  // 5-column review matrix 28:2:2:2:4: category capped, numerics readable, strict sum.
  const matrix = widthsOf([28, 2, 2, 2, 4]);
  assert.deepEqual(matrix, ['50%', '12%', '12%', '12%', '14%']);
  const matrixPcts = matrix.map((w) => Number.parseInt(w, 10));
  assert.equal(matrixPcts[0] <= 52 && matrixPcts[0] >= 44, true);
  assert.equal(
    matrixPcts.slice(1).every((pct) => pct >= 12),
    true,
  );
  assert.equal(
    matrixPcts.reduce((sum, pct) => sum + pct, 0),
    100,
  );

  // 1-column auto, extreme 2-column, 4-column auto, explicit-only.
  assert.deepEqual(widthsOf([10]), ['100%']);
  assert.deepEqual(widthsOf([100, 1]), ['80%', '20%']);
  const four = widthsOf([12, 8, 6, 6]);
  assert.deepEqual(four, ['33%', '25%', '21%', '21%']);
  assert.equal(
    four.reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    100,
  );
  for (const w of four) {
    const pct = Number.parseInt(w, 10);
    assert.equal(pct >= 14 && pct <= 55, true);
  }
  assert.deepEqual(
    resolveColumnWidths(
      normalizeTableSpec({
        columns: [
          { name: 'a', display_name: 'A', width: '25%' },
          { name: 'b', display_name: 'B', width: '30%' },
        ],
        rows: [{ a: 'x', b: 'y' }],
      }),
      PERCENT_PROFILE,
    ),
    ['25%', '30%'],
  );

  // Mixed explicit + auto: explicit verbatim, auto sum closes to B.
  const mixed = autoSpec(['a', 'b', 'c', 'd'], ['30%', undefined, '20%', undefined]);
  const mixedWidths = resolveColumnWidths(mixed, PERCENT_PROFILE);
  assert.equal(mixedWidths[0], '30%');
  assert.equal(mixedWidths[2], '20%');
  assert.equal(Number.parseInt(mixedWidths[1], 10) + Number.parseInt(mixedWidths[3], 10), 50);
  assert.deepEqual(resolveColumnWidths(mixed, PERCENT_PROFILE), mixedWidths);

  // Tight auto budget for A > 1: equal split floor/ceil by index tie.
  const tightFive = resolveColumnWidths(
    normalizeTableSpec({
      columns: [
        { name: 'a', display_name: 'A', width: '55%' },
        { name: 'b', display_name: 'B' },
        { name: 'c', display_name: 'C' },
        { name: 'd', display_name: 'D' },
        { name: 'e', display_name: 'E' },
      ],
      rows: [{ a: 'x', b: '1', c: '22', d: '333', e: '4444' }],
    }),
    PERCENT_PROFILE,
  );
  assert.deepEqual(tightFive, ['55%', '12%', '11%', '11%', '11%']);
  assert.equal(
    tightFive.slice(1).reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    45,
  );
  const tightThree = resolveColumnWidths(
    normalizeTableSpec({
      columns: [
        { name: 'a', display_name: 'A', width: '80%' },
        { name: 'b', display_name: 'B' },
        { name: 'c', display_name: 'C' },
      ],
      rows: [{ a: 'x', b: '1', c: '22' }],
    }),
    PERCENT_PROFILE,
  );
  assert.deepEqual(tightThree, ['80%', '10%', '10%']);
  assert.equal(
    tightThree.slice(1).reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    20,
  );

  // Reachable forced over-cap at A = 1: N=5, four explicit 1% + one auto.
  const overCap = resolveColumnWidths(
    normalizeTableSpec({
      columns: [
        { name: 'a', display_name: 'A', width: '1%' },
        { name: 'b', display_name: 'B', width: '1%' },
        { name: 'c', display_name: 'C', width: '1%' },
        { name: 'd', display_name: 'D', width: '1%' },
        { name: 'e', display_name: 'E' },
      ],
      rows: [{ a: '1', b: '2', c: '3', d: '4', e: 'xxxxxxxx' }],
    }),
    PERCENT_PROFILE,
  );
  assert.deepEqual(overCap, ['1%', '1%', '1%', '1%', '96%']);

  // Empty/blank auto column resolves to weight 1 and never emits 0%/NaN/negative.
  const blank = resolveColumnWidths(
    normalizeTableSpec({
      columns: [
        { name: 'a', display_name: 'A' },
        { name: 'b', display_name: 'B' },
      ],
      rows: [{ a: '', b: '' }],
    }),
    PERCENT_PROFILE,
  );
  for (const w of blank) {
    assert.match(w, /^\d+%$/);
    const pct = Number.parseInt(w, 10);
    assert.equal(pct >= 1 && pct <= 100, true);
  }
  assert.equal(
    blank.reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    100,
  );

  // N > 5 custom-profile bounds fallback [1,100].
  const six = resolveColumnWidths(
    normalizeTableSpec({
      columns: ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, display_name: name.toUpperCase() })),
      rows: [{ a: '1', b: '22', c: '333', d: '4444', e: '55555', f: '666666' }],
    }),
    PERCENT_PROFILE,
  );
  assert.equal(six.length, 6);
  for (const w of six) {
    const pct = Number.parseInt(w, 10);
    assert.equal(pct >= 1 && pct <= 100, true);
  }
  assert.equal(
    six.reduce((sum, w) => sum + Number.parseInt(w, 10), 0),
    100,
  );
});

test('renderTableElements native widths use px_scroll by default and keep explicit widths', () => {
  const rendered = renderTableElements(nativeSpec({ row_height: 'medium' }));
  const table = rendered.find((element) => element.tag === 'table');
  assert.deepEqual(
    table.columns.map((column) => column.width),
    ['140px', '127px', '120px', '120px'],
  );
  assert.equal(table.row_height, 'middle');
  assert.equal('row_max_height' in table, false);

  const auto = renderTableElements(nativeSpec({ title: undefined }));
  const autoTable = auto[0];
  assert.equal(autoTable.row_height, 'auto');
  assert.equal('row_max_height' in autoTable, false);

  const custom = renderTableElements(nativeSpec({ row_height: 'auto', row_max_height: '90px' }));
  assert.equal(custom.find((element) => element.tag === 'table').row_max_height, '90px');

  const explicit = renderTableElements(
    nativeSpec({
      columns: [
        { name: 'service', display_name: '服务', width: '50%' },
        { name: 'p95_ms', display_name: 'P95', data_type: 'number' },
        { name: 'error_rate', display_name: '错误率' },
        { name: 'status', display_name: '状态', data_type: 'options' },
      ],
    }),
  );
  const explicitTable = explicit.find((element) => element.tag === 'table');
  assert.equal(explicitTable.columns[0].width, '50%');
  for (const column of explicitTable.columns.slice(1)) {
    assert.match(column.width, /^\d+px$/);
  }

  const percentProfiled = renderTableElements(nativeSpec(), { profile: PERCENT_PROFILE });
  const percentTable = percentProfiled.find((element) => element.tag === 'table');
  assert.deepEqual(
    percentTable.columns.map((column) => column.width),
    ['33%', '25%', '21%', '21%'],
  );
});

test('card-budget table degradation uses resolveTableProfile hard_limits', () => {
  const makeCard = (columnCount) => ({
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
    header: { title: { tag: 'plain_text', content: 'T' }, template: 'blue' },
    body: {
      elements: [
        {
          tag: 'table',
          row_height: 'auto',
          row_max_height: '120px',
          columns: Array.from({ length: columnCount }, (_, i) => ({
            name: `c${i}`,
            display_name: `C${i}`,
            data_type: 'text',
          })),
          rows: [Object.fromEntries(Array.from({ length: columnCount }, (_, i) => [`c${i}`, '12345678901']))],
        },
      ],
    },
  });
  // Legacy visual-width knobs are ignored: a legal 2-column table survives.
  const legacyTight = {
    ...FEISHU_CARD_V2_PROFILE,
    native_table_max_cell_visual_width: 10,
    native_table_max_cell_lines: 2,
    card_byte_limit: 200,
  };
  const kept = degradeCardBudget(makeCard(2), legacyTight);
  assert.equal(
    kept.card.body.elements.some((element) => element.tag === 'table'),
    true,
    'legacy visual-width fields must not degrade a legal native table',
  );
  // Custom hard_limits are honored by rung 2: max_columns 1 degrades 2 columns.
  const limited = {
    ...FEISHU_CARD_V2_PROFILE,
    card_byte_limit: 100,
    table: {
      ...FEISHU_CARD_V2_PROFILE.table,
      hard_limits: {
        ...FEISHU_CARD_V2_PROFILE.table.hard_limits,
        max_columns: 1,
      },
    },
  };
  const degraded = degradeCardBudget(makeCard(2), limited);
  assert.equal(
    degraded.card.body.elements.some((element) => element.tag === 'table'),
    false,
  );
  assert.equal(degraded.card.body.elements[0].tag, 'markdown');
  // A legal 2-column table that cannot fit only via table rewrite gets rung 4
  // markdown shrink; if nothing shrinkable remains, CARD_BUDGET_UNFIT is reported.
  const tiny = degradeCardBudget(makeCard(2), {
    ...FEISHU_CARD_V2_PROFILE,
    card_byte_limit: 10,
  });
  assert.equal(
    tiny.card.body.elements.some((element) => element.tag === 'table'),
    true,
  );
  assert.equal(
    tiny.warnings.some((warning) => warning.code === 'CARD_BUDGET_UNFIT'),
    true,
  );
});

test('renderTableElements native_table emits authentic Card 2.0 table element', () => {
  const spec = nativeSpec({ page_size: 3, row_height: 'medium' });
  const elements = renderTableElements(spec);
  assert.equal(elements.length, 2);
  assert.deepEqual(elements[0], { tag: 'markdown', content: '**本周发布指标**' });

  const table = elements[1];
  assert.equal(table.tag, 'table');
  assert.equal(table.page_size, 3);
  assert.equal(table.row_height, 'middle');
  assert.equal('row_max_height' in table, false);
  assert.equal(table.freeze_first_column, true);
  assert.deepEqual(table.header_style, {
    text_align: 'left',
    text_size: 'normal',
    background_style: 'grey',
    bold: true,
    lines: 2,
  });
  assert.deepEqual(table.columns, [
    { name: 'service', display_name: '服务', data_type: 'lark_md', width: '140px' },
    { name: 'p95_ms', display_name: 'P95 延迟', data_type: 'number', width: '127px' },
    { name: 'error_rate', display_name: '错误率', data_type: 'lark_md', width: '120px' },
    { name: 'status', display_name: '状态', data_type: 'options', width: '120px' },
  ]);
  assert.deepEqual(table.rows, [
    {
      service: 'api-gateway',
      p95_ms: 128,
      error_rate: '0.02%',
      status: [{ text: '正常', color: 'green' }],
    },
    {
      service: 'billing-sync',
      p95_ms: 340,
      error_rate: '1.20%',
      status: [{ text: '需关注', color: 'orange' }],
    },
  ]);

  // Optional title omitted -> table is the first element.
  const bare = renderTableElements(nativeSpec({ title: undefined }));
  assert.equal(bare.length, 1);
  assert.equal(bare[0].tag, 'table');
  assert.equal(bare[0].page_size, 10);
  assert.equal(bare[0].row_height, 'auto');
  assert.equal('row_max_height' in bare[0], false);
});

test('renderTableElements native_table forwards column width and alignment', () => {
  const elements = renderTableElements(
    nativeSpec({
      columns: [
        { name: 'service', display_name: '服务', width: '120px', horizontal_align: 'center' },
        { name: 'p95_ms', display_name: 'P95', data_type: 'number', horizontal_align: 'right' },
        { name: 'error_rate', display_name: '错误率' },
        { name: 'status', display_name: '状态', data_type: 'options' },
      ],
    }),
  );
  const table = elements.find((element) => element.tag === 'table');
  assert.deepEqual(table.columns[0], {
    name: 'service',
    display_name: '服务',
    data_type: 'lark_md',
    width: '120px',
    horizontal_align: 'center',
  });
  assert.equal(table.columns[1].horizontal_align, 'right');
  assert.equal(table.columns[1].width, '110px');
  assert.equal(table.columns[2].width, '120px');
  assert.equal(table.columns[3].width, '120px');
});

test('renderTableElements kv_cards preserves all content with markdown blocks and hr', () => {
  const elements = renderTableElements(longSpec({ mode: 'kv_cards' }));
  assert.equal(
    elements.some((element) => element.tag === 'table'),
    false,
  );
  assert.deepEqual(elements[0], { tag: 'markdown', content: '**发布方案对比**' });

  const rest = elements.slice(1);
  assert.deepEqual(
    rest.map((element) => element.tag),
    ['markdown', 'hr', 'markdown'],
  );
  const first = rest[0].content;
  assert.match(first, /^\*\*1\. 方案 A\*\*/);
  assert.match(first, /- \*\*优点\*\*：先灰度 10% 流量观察核心指标，确认稳定后再逐步放量到全部线上实例。/);
  assert.match(first, /- \*\*风险\*\*：整体发布周期变长，需要额外安排一次值班观察窗口，但可以显著降低回滚成本。/);
  const second = rest[2].content;
  assert.match(second, /^\*\*2\. 方案 B\*\*/);
  assert.match(second, /一次性完成全部实例升级/);
  assert.match(second, /一键回滚脚本与演练/);

  // Options cells are flattened to readable text in kv mode.
  const kvWithOptions = renderTableElements(
    nativeSpec({
      title: undefined,
      mode: 'kv_cards',
      rows: [
        {
          service: 'api',
          p95_ms: 12,
          error_rate: '0%',
          status: [
            { text: '正常', color: 'green' },
            { text: '灰度中', color: 'blue' },
          ],
        },
      ],
    }),
  );
  assert.equal(kvWithOptions.length, 1);
  assert.equal(kvWithOptions[0].tag, 'markdown');
  assert.equal(kvWithOptions[0].content, '**1. api**\n- **P95 延迟**：12\n- **错误率**：0%\n- **状态**：正常 / 灰度中');
});

test('renderTableElements kv_cards handles single-column tables', () => {
  const elements = renderTableElements({
    columns: [{ name: 'name', display_name: '名称' }],
    rows: [{ name: '第一条内容非常长需要自动进入卡片模式展示完整信息不能截断任何字符' }],
    mode: 'kv_cards',
  });
  assert.deepEqual(elements, [
    {
      tag: 'markdown',
      content: '**1. 第一条内容非常长需要自动进入卡片模式展示完整信息不能截断任何字符**',
    },
  ]);
});

test('renderTableElements wide_fallback without image emits notice and full kv summary', () => {
  const elements = renderTableElements(wideSpec({ mode: 'wide_fallback' }));
  assert.equal(
    elements.some((element) => element.tag === 'table'),
    false,
  );
  assert.deepEqual(elements[0], { tag: 'markdown', content: '**多区域容量矩阵**' });
  assert.deepEqual(elements[1], {
    tag: 'markdown',
    content: '⚠️ 表格共 7 列，已按显式 `wide_fallback` 模式转为摘要视图',
  });
  assert.equal(elements[1].content.includes('超过当前 IM 能力上限'), false);
  assert.equal(elements[1].content.includes('50 列'), false);
  const body = elements.slice(2);
  assert.deepEqual(
    body.map((element) => element.tag),
    ['markdown', 'hr', 'markdown', 'hr', 'markdown'],
  );
  assert.match(body[0].content, /^\*\*1\. cn-east\*\*/);
  assert.match(body[0].content, /- \*\*指标 A\*\*：1/);
  assert.match(body[0].content, /- \*\*指标 F\*\*：6/);
  assert.match(body[4].content, /^\*\*3\. ap-south\*\*/);
  assert.match(body[4].content, /- \*\*指标 F\*\*：18/);
});

test('renderTableElements wide_fallback with wide_image emits zoomable img and metadata note', () => {
  const elements = renderTableElements(
    wideSpec({
      title: undefined,
      mode: 'wide_fallback',
      wide_image: { img_key: 'img_v2_matrix', alt: '容量矩阵' },
    }),
  );
  assert.equal(elements.length, 2);
  assert.deepEqual(elements[0], {
    tag: 'img',
    img_key: 'img_v2_matrix',
    alt: { tag: 'plain_text', content: '容量矩阵' },
    mode: 'fit_horizontal',
    scale_type: 'fit_horizontal',
    preview: true,
  });
  assert.deepEqual(elements[1], {
    tag: 'markdown',
    content: '共 7 列 × 3 行，点击图片可全屏缩放查看',
  });

  const withTitle = renderTableElements(wideSpec({ mode: 'wide_fallback', wide_image: { img_key: 'img_v2_matrix' } }));
  assert.equal(withTitle[0].tag, 'markdown');
  assert.equal(withTitle[1].tag, 'img');
  assert.equal(withTitle[2].tag, 'markdown');
  assert.equal(collectByTag(withTitle, 'img').length, 1);
});

test('renderTableCard produces a complete standalone Card 2.0', () => {
  const card = renderTableCard(nativeSpec(), {
    subtitle: '数据更新于今日 09:00',
  });
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.config, {
    width_mode: 'fill',
    update_multi: true,
  });
  assert.deepEqual(card.header, {
    title: { tag: 'plain_text', content: '本周发布指标' },
    template: 'blue',
  });
  assert.equal(card.body.elements[0].tag, 'markdown');
  assert.equal(card.body.elements[0].content, '数据更新于今日 09:00');
  assert.equal(card.body.elements[1].tag, 'markdown');
  assert.equal(card.body.elements[1].content, '**本周发布指标**');
  assert.equal(card.body.elements[2].tag, 'table');
  assert.equal(collectByTag(card, 'table').length, 1);

  const custom = renderTableCard(longSpec({ mode: 'kv_cards' }), {
    title: '自定义标题',
    header_template: 'orange',
  });
  assert.equal(custom.header.title.content, '自定义标题');
  assert.equal(custom.header.template, 'orange');
  assert.equal(collectByTag(custom, 'table').length, 0);

  const untitled = renderTableCard({
    columns: [{ name: 'a', display_name: 'A' }],
    rows: [{ a: 'x' }],
  });
  assert.equal(untitled.header.title.content, '数据表格');

  assert.throws(() => renderTableCard(nativeSpec({ mode: 'grid' })), TableSpecError);
  assert.throws(() => renderTableCard(nativeSpec(), { header_template: 'neon' }), RangeError);
});

test('shipped table examples resolve to the three expected layout modes', () => {
  const cases = [
    ['table-native-metrics.json', 'native_table'],
    ['table-long-comparison.json', 'kv_cards'],
    ['table-wide-matrix.json', 'wide_fallback'],
  ];
  for (const [name, expected] of cases) {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'));
    const spec = normalizeTableSpec(raw);
    assert.equal(resolveTableLayoutMode(spec), expected, name);
    const card = renderTableCard(spec);
    assert.equal(card.schema, '2.0', name);
    if (expected === 'native_table') {
      assert.equal(collectByTag(card, 'table').length, 1, name);
    } else {
      assert.equal(collectByTag(card, 'table').length, 0, name);
    }
  }
});
