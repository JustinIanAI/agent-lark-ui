import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as publicApi from '../src/index.mjs';
import { measureVisualWidth } from '../src/hitl-card.mjs';
import {
  NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH,
  NATIVE_TABLE_MAX_COLUMNS,
  TableSpecError,
  assertValidTableSpec,
  normalizeTableSpec,
  renderTableCard,
  renderTableElements,
  resolveTableLayoutMode,
  validateTableSpec,
} from '../src/table-card.mjs';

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

function longSpec() {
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

test('table constants match the three-tier thresholds', () => {
  assert.equal(NATIVE_TABLE_MAX_COLUMNS, 5);
  assert.equal(NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH, 32);
  assert.equal(publicApi.NATIVE_TABLE_MAX_COLUMNS, 5);
  assert.equal(publicApi.NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH, 32);
});

test('normalizeTableSpec applies defaults and canonicalizes option pills', () => {
  const input = nativeSpec();
  const snapshot = JSON.stringify(input);
  const normalized = normalizeTableSpec(input);
  assert.equal(JSON.stringify(input), snapshot);

  assert.equal(normalized.title, '本周发布指标');
  assert.equal(normalized.page_size, 5);
  assert.equal(normalized.row_height, 'low');
  assert.equal(normalized.mode, 'auto');
  assert.deepEqual(
    normalized.columns.map((column) => column.data_type),
    ['text', 'number', 'text', 'options'],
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
          status: [
            { text: ' 正常 ', color: 'green' },
            { text: '灰度中' },
          ],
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
  assert.ok(
    unknownRowField.errors.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.path === '$.rows[0].ghost',
    ),
  );

  const missingCell = validateTableSpec({
    ...base(),
    rows: [
      { service: 'api', p95_ms: 1, error_rate: '0%' },
    ],
  });
  assert.equal(missingCell.ok, false);
  assert.ok(
    missingCell.errors.some(
      (entry) => entry.code === 'MISSING_FIELD' && entry.path === '$.rows[0].status',
    ),
  );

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
  const withImage = (wide_image) =>
    validateTableSpec(wideSpec({ wide_image }));

  assert.equal(withImage({ img_key: 'img_v2_matrix_shot' }).ok, true);
  assert.equal(
    withImage({ img_key: 'img_v2_matrix_shot', alt: ' 容量矩阵图 ' }).ok,
    true,
  );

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

  const normalized = normalizeTableSpec(
    wideSpec({ wide_image: { img_key: 'img_ok', alt: '  矩阵图  ' } }),
  );
  assert.deepEqual(normalized.wide_image, { img_key: 'img_ok', alt: '矩阵图' });
});

test('assertValidTableSpec throws TableSpecError with structured errors', () => {
  assert.throws(
    () => assertValidTableSpec(nativeSpec({ mode: 'grid' })),
    (error) => {
      assert.equal(error.name, 'TableSpecError');
      assert.ok(error instanceof TableSpecError);
      assert.ok(error.errors.some((entry) => entry.path === '$.mode'));
      return true;
    },
  );
  assert.equal(
    publicApi.normalizeTableSpec,
    normalizeTableSpec,
  );
  assert.equal(
    publicApi.assertValidTableSpec,
    assertValidTableSpec,
  );
  assert.equal(
    publicApi.resolveTableLayoutMode,
    resolveTableLayoutMode,
  );
  assert.equal(
    publicApi.renderTableElements,
    renderTableElements,
  );
  assert.equal(
    publicApi.renderTableCard,
    renderTableCard,
  );
});

test('resolveTableLayoutMode: explicit modes override auto heuristics', () => {
  assert.equal(resolveTableLayoutMode(nativeSpec({ mode: 'kv_cards' })), 'kv_cards');
  assert.equal(
    resolveTableLayoutMode(wideSpec({ mode: 'native_table' })),
    'native_table',
  );
  assert.equal(
    resolveTableLayoutMode(nativeSpec({ mode: 'wide_fallback' })),
    'wide_fallback',
  );
  assert.equal(resolveTableLayoutMode(nativeSpec()), 'native_table');
  assert.equal(resolveTableLayoutMode(longSpec()), 'kv_cards');
  assert.equal(resolveTableLayoutMode(wideSpec()), 'wide_fallback');
});

test('resolveTableLayoutMode: boundary at 5 columns and 32 visual units', () => {
  const makeShortSpec = (columns, cell) => ({
    columns: Array.from({ length: columns }, (_, index) => ({
      name: `c${index}`,
      display_name: `列${index}`,
    })),
    rows: [
      Object.fromEntries(
        Array.from({ length: columns }, (_, index) => [`c${index}`, cell]),
      ),
    ],
  });

  // Five columns is still native; six falls back to wide.
  assert.equal(resolveTableLayoutMode(makeShortSpec(5, '短文本')), 'native_table');
  assert.equal(
    resolveTableLayoutMode(makeShortSpec(6, '短文本')),
    'wide_fallback',
  );

  const exactAscii = 'a'.repeat(32);
  const overAscii = 'a'.repeat(33);
  assert.equal(measureVisualWidth(exactAscii), 32);
  assert.equal(resolveTableLayoutMode(makeShortSpec(2, exactAscii)), 'native_table');
  assert.equal(resolveTableLayoutMode(makeShortSpec(2, overAscii)), 'kv_cards');

  const exactCjk = '字'.repeat(16); // 32 units
  const overCjk = '字'.repeat(16) + 'a'; // 33 units
  assert.equal(measureVisualWidth(exactCjk), 32);
  assert.equal(resolveTableLayoutMode(makeShortSpec(2, exactCjk)), 'native_table');
  assert.equal(resolveTableLayoutMode(makeShortSpec(2, overCjk)), 'kv_cards');

  assert.equal(
    resolveTableLayoutMode(makeShortSpec(2, '第一行\n第二行')),
    'kv_cards',
  );

  // Long pill text also triggers kv_cards.
  assert.equal(
    resolveTableLayoutMode({
      columns: [
        { name: 'name', display_name: '名称' },
        { name: 'status', display_name: '状态', data_type: 'options' },
      ],
      rows: [
        {
          name: 'api',
          status: [{ text: '这是一个非常非常长的状态标签文字超过三十二个单位宽度了' }],
        },
      ],
    }),
    'kv_cards',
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
  assert.equal(table.row_height, 'medium');
  assert.deepEqual(table.header_style, {
    text_align: 'left',
    text_size: 'normal',
    background_style: 'grey',
    bold: true,
    lines: 1,
  });
  assert.deepEqual(table.columns, [
    { name: 'service', display_name: '服务', data_type: 'text' },
    { name: 'p95_ms', display_name: 'P95 延迟', data_type: 'number' },
    { name: 'error_rate', display_name: '错误率', data_type: 'text' },
    { name: 'status', display_name: '状态', data_type: 'options' },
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
  assert.equal(bare[0].page_size, 5);
  assert.equal(bare[0].row_height, 'low');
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
    data_type: 'text',
    width: '120px',
    horizontal_align: 'center',
  });
  assert.equal(table.columns[1].horizontal_align, 'right');
  assert.equal('width' in table.columns[1], false);
});

test('renderTableElements kv_cards preserves all content with markdown blocks and hr', () => {
  const elements = renderTableElements(longSpec());
  assert.equal(elements.some((element) => element.tag === 'table'), false);
  assert.deepEqual(elements[0], { tag: 'markdown', content: '**发布方案对比**' });

  const rest = elements.slice(1);
  assert.deepEqual(
    rest.map((element) => element.tag),
    ['markdown', 'hr', 'markdown'],
  );
  const first = rest[0].content;
  assert.match(first, /^\*\*1\. 方案 A\*\*/);
  assert.match(
    first,
    /- \*\*优点\*\*：先灰度 10% 流量观察核心指标，确认稳定后再逐步放量到全部线上实例。/,
  );
  assert.match(
    first,
    /- \*\*风险\*\*：整体发布周期变长，需要额外安排一次值班观察窗口，但可以显著降低回滚成本。/,
  );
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
          status: [{ text: '正常', color: 'green' }, { text: '灰度中', color: 'blue' }],
        },
      ],
    }),
  );
  assert.equal(kvWithOptions.length, 1);
  assert.equal(kvWithOptions[0].tag, 'markdown');
  assert.equal(
    kvWithOptions[0].content,
    '**1. api**\n- **P95 延迟**：12\n- **错误率**：0%\n- **状态**：正常 / 灰度中',
  );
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
  const elements = renderTableElements(wideSpec());
  assert.equal(elements.some((element) => element.tag === 'table'), false);
  assert.deepEqual(elements[0], { tag: 'markdown', content: '**多区域容量矩阵**' });
  assert.deepEqual(elements[1], {
    tag: 'markdown',
    content: '⚠️ 表格共 7 列（超过飞书原生表格建议列数 5），已自动转为移动友好分条摘要',
  });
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
      wide_image: { img_key: 'img_v2_matrix', alt: '容量矩阵' },
    }),
  );
  assert.equal(elements.length, 2);
  assert.deepEqual(elements[0], {
    tag: 'img',
    img_key: 'img_v2_matrix',
    alt: { tag: 'plain_text', content: '容量矩阵' },
    mode: 'fit_horizontal',
    preview: true,
  });
  assert.deepEqual(elements[1], {
    tag: 'markdown',
    content: '共 7 列 × 3 行，点击图片可全屏缩放查看',
  });

  const withTitle = renderTableElements(
    wideSpec({ wide_image: { img_key: 'img_v2_matrix' } }),
  );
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
    wide_screen_mode: true,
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

  const custom = renderTableCard(longSpec(), {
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

  assert.throws(
    () => renderTableCard(nativeSpec({ mode: 'grid' })),
    TableSpecError,
  );
  assert.throws(
    () => renderTableCard(nativeSpec(), { header_template: 'neon' }),
    RangeError,
  );
});

test('shipped table examples resolve to the three expected layout modes', () => {
  const cases = [
    ['table-native-metrics.json', 'native_table'],
    ['table-long-comparison.json', 'kv_cards'],
    ['table-wide-matrix.json', 'wide_fallback'],
  ];
  for (const [name, expected] of cases) {
    const raw = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'),
    );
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
