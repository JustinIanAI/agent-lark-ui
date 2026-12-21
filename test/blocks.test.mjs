import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCK_TYPES,
  BLOCKS_SCHEMA,
  BlocksValidationError,
  CALLOUT_TONES,
  MAX_BLOCK_DEPTH,
  renderBlocksToElements,
  validateBlocks,
} from '../src/blocks.mjs';
import { buildImageElement } from '../src/hitl-card.mjs';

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

function collectTags(node, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) collectTags(entry, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (typeof node.tag === 'string') out.push(node.tag);
  for (const value of Object.values(node)) collectTags(value, out);
  return out;
}

const SAFE_CARD_TAGS = new Set([
  'markdown',
  'table',
  'collapsible_panel',
  'img',
  'hr',
  'button',
  'column_set',
  'column',
  'form',
  'input',
  'select_static',
  'plain_text',
  'standard_icon',
]);

const approvalRequest = (overrides = {}) => ({
  request_id: 'req_block_1',
  source_bot: 'router',
  kind: 'approval',
  title: '是否合并',
  summary: '等待批准。',
  ...overrides,
});

const sampleTable = {
  title: '指标',
  columns: [
    { name: 'service', display_name: '服务' },
    { name: 'status', display_name: '状态', data_type: 'options' },
  ],
  rows: [
    { service: 'api', status: { text: '正常', color: 'green' } },
  ],
};

test('BLOCK_TYPES and BLOCKS_SCHEMA describe exactly the 12 safe blocks', () => {
  assert.deepEqual([...BLOCK_TYPES], [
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
  ]);
  assert.deepEqual([...CALLOUT_TONES], [
    'info',
    'warning',
    'danger',
    'success',
  ]);
  const serialized = JSON.parse(JSON.stringify(BLOCKS_SCHEMA));
  assert.equal(serialized.type, 'array');
  assert.equal(serialized.items.$ref, '#/$defs/block');
  assert.equal(serialized.$defs.block.oneOf.length, 12);
  for (const type of BLOCK_TYPES) {
    assert.ok(serialized.$defs[type], `schema missing ${type}`);
    assert.equal(serialized.$defs[type].properties.type.const, type);
  }
});

test('summary, table, callout, image and divider render to Card 2.0 elements', () => {
  const elements = renderBlocksToElements([
    { type: 'summary', markdown: '**摘要** 内容' },
    { type: 'table', table: sampleTable },
    {
      type: 'callout',
      tone: 'warning',
      title: '注意',
      markdown: '- 风险一',
    },
    { type: 'image', img_key: 'img_v2_block_1', alt: ' 截图 ' },
    { type: 'divider' },
  ]);

  const first = elements[0];
  assert.deepEqual(first, { tag: 'markdown', content: '**摘要** 内容' });
  assert.equal(collectByTag(elements, 'table').length, 1);
  const callout = collectByTag(elements, 'markdown').find((el) =>
    el.content.includes('注意'),
  );
  assert.match(callout.content, /⚠️/);
  assert.match(callout.content, /- 风险一/);
  const img = collectByTag(elements, 'img')[0];
  assert.deepEqual(
    img,
    buildImageElement({ img_key: 'img_v2_block_1', alt: '截图' }),
  );
  assert.equal(img.scale_type, 'fit_horizontal');
  assert.equal(collectByTag(elements, 'hr').length, 1);
});

test('callout tones map to distinct icons and default to info', () => {
  for (const tone of CALLOUT_TONES) {
    const [element] = renderBlocksToElements([
      { type: 'callout', tone, markdown: 'body' },
    ]);
    assert.equal(element.tag, 'markdown');
    assert.ok(element.content.length > 0);
  }
  const [defaultCallout] = renderBlocksToElements([
    { type: 'callout', markdown: 'body' },
  ]);
  assert.match(defaultCallout.content, /ℹ️/);
  const [dangerCallout] = renderBlocksToElements([
    { type: 'callout', tone: 'danger', markdown: 'body' },
  ]);
  assert.match(dangerCallout.content, /🚨/);
  const [successCallout] = renderBlocksToElements([
    { type: 'callout', tone: 'success', markdown: 'body' },
  ]);
  assert.match(successCallout.content, /✅/);
});

test('table block delegates to the three-tier adaptive table renderer', () => {
  const longTable = {
    columns: [
      { name: 'plan', display_name: '方案' },
      { name: 'detail', display_name: '说明' },
    ],
    rows: [
      {
        plan: 'A',
        detail:
          '这是一段很长的说明文字，用来触发 kv_cards 自适应降级渲染以避免移动端横向滚动。'.repeat(6),
      },
    ],
  };
  const elements = renderBlocksToElements([
    { type: 'table', table: longTable },
  ]);
  // UX-009: ordinary long text stays a native table by default.
  assert.equal(collectByTag(elements, 'table').length, 1);
  assert.equal(collectByTag(elements, 'markdown').length, 0);

  const kvElements = renderBlocksToElements([
    { type: 'table', table: { ...longTable, mode: 'kv_cards' } },
  ]);
  assert.equal(collectByTag(kvElements, 'table').length, 0);
  assert.equal(collectByTag(kvElements, 'markdown').length, 1);
});

test('collapsible maps to Card 2.0 collapsible_panel and supports nested blocks', () => {
  const elements = renderBlocksToElements([
    {
      type: 'collapsible',
      title: '展开详情',
      expanded: false,
      blocks: [
        { type: 'summary', markdown: '内部摘要' },
        {
          type: 'collapsible',
          title: '内层',
          markdown: '内层 markdown',
        },
      ],
    },
  ]);
  const panels = collectByTag(elements, 'collapsible_panel');
  assert.equal(panels.length, 2);
  assert.equal(panels[0].expanded, false);
  assert.equal(panels[0].header.title.content, '**展开详情**');
  const nested = panels[0].elements;
  assert.equal(nested.length, 2);
  assert.deepEqual(nested[0], { tag: 'markdown', content: '内部摘要' });
  assert.equal(nested[1].tag, 'collapsible_panel');
  assert.equal(nested[1].header.title.content, '**内层**');
  assert.deepEqual(nested[1].elements, [
    { tag: 'markdown', content: '内层 markdown' },
  ]);

  const expanded = renderBlocksToElements([
    { type: 'collapsible', title: 'T', expanded: true, markdown: 'M' },
  ]);
  assert.equal(expanded[0].expanded, true);
});

test('collapsible nesting beyond max depth = 2 fails closed', () => {
  assert.equal(MAX_BLOCK_DEPTH, 2);
  // depth 0 -> 1 -> 2 is accepted.
  const allowed = renderBlocksToElements([
    {
      type: 'collapsible',
      title: 'L0',
      blocks: [
        {
          type: 'collapsible',
          title: 'L1',
          blocks: [
            { type: 'collapsible', title: 'L2', markdown: 'deep' },
          ],
        },
      ],
    },
  ]);
  assert.equal(collectByTag(allowed, 'collapsible_panel').length, 3);

  // depth 3 is rejected.
  const tooDeep = [
    {
      type: 'collapsible',
      title: 'L0',
      blocks: [
        {
          type: 'collapsible',
          title: 'L1',
          blocks: [
            {
              type: 'collapsible',
              title: 'L2',
              blocks: [{ type: 'summary', markdown: 'too deep' }],
            },
          ],
        },
      ],
    },
  ];
  const result = validateBlocks(tooDeep);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'MAX_DEPTH'));
  assert.throws(
    () => renderBlocksToElements(tooDeep),
    (error) => {
      assert.equal(error.name, 'BlocksValidationError');
      assert.ok(error.errors.some((entry) => entry.code === 'MAX_DEPTH'));
      return true;
    },
  );
});

test('actions block delegates to adaptive A1/horizontal/vertical/select_static renderer', () => {
  const defaultApproval = renderBlocksToElements([
    { type: 'actions', request: approvalRequest() },
  ]);
  assert.equal(collectByTag(defaultApproval, 'form').length, 0);
  assert.equal(collectByTag(defaultApproval, 'input').length, 0);
  const buttons = collectByTag(defaultApproval, 'button');
  assert.equal(buttons.length, 2);
  const row = collectByTag(defaultApproval, 'column_set');
  assert.equal(row.length, 1);
  assert.equal(row[0].flex_mode, 'flow');
  for (const button of buttons) {
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }

  const formApproval = renderBlocksToElements([
    { type: 'actions', request: approvalRequest({ allow_input: true }) },
  ]);
  assert.equal(collectByTag(formApproval, 'form').length, 1);
  assert.equal(collectByTag(formApproval, 'input').length, 1);
  const formButtons = collectByTag(formApproval, 'button');
  for (const button of formButtons) {
    assert.equal(button.form_action_type, 'submit');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }

  const selectStatic = renderBlocksToElements([
    {
      type: 'actions',
      request: approvalRequest({
        kind: 'single_choice',
        options: Array.from({ length: 5 }, (_, index) => ({
          id: `opt_${index}`,
          label: `选项 ${index}`,
        })),
      }),
    },
  ]);
  assert.equal(collectByTag(selectStatic, 'select_static').length, 1);
  assert.equal(collectByTag(selectStatic, 'button').length, 1);

  const rowSplit = renderBlocksToElements([
    {
      type: 'actions',
      request: approvalRequest({
        kind: 'single_choice',
        options: [
          {
            id: 'opt_a',
            label: '方案 A',
            description: '说明 A',
          },
          {
            id: 'opt_b',
            label: '方案 B',
            description: '说明 B',
          },
        ],
      }),
    },
  ]);
  assert.equal(collectByTag(rowSplit, 'column_set').length, 2);
  assert.equal(collectByTag(rowSplit, 'hr').length, 2);
});

test('validateBlocks fails closed on unknown types, non-objects and unknown fields', () => {
  assert.equal(validateBlocks('nope').ok, false);
  assert.equal(validateBlocks({}).ok, false);
  assert.equal(validateBlocks([]).ok, true);

  const cases = [
    [{ type: 'html', markdown: '<b>x</b>' }, 'UNKNOWN_BLOCK_TYPE'],
    [{ type: 'summary', markdown: 'ok', extra: 1 }, 'UNKNOWN_FIELD'],
    [{ type: 'divider', extra: true }, 'UNKNOWN_FIELD'],
    [{ type: 'summary' }, 'MISSING_FIELD'],
    [{ type: 'summary', markdown: 42 }, 'INVALID_TYPE'],
    [null, 'INVALID_TYPE'],
    [['summary'], 'INVALID_TYPE'],
    [{ type: 'callout', tone: 'loud', markdown: 'x' }, 'INVALID_TONE'],
    [{ type: 'collapsible', title: 'x' }, 'MISSING_FIELD'],
    [{ type: 'collapsible', title: 'x', expanded: 'yes', markdown: 'm' }, 'INVALID_TYPE'],
    [{ type: 'image', img_key: 'bad_key' }, 'INVALID_IMAGE_KEY'],
    [{ type: 'image', img_key: 'img_../secret' }, 'INVALID_IMAGE_KEY'],
    [{ type: 'table', table: { columns: [], rows: [] } }, 'INVALID_LENGTH'],
    [{ type: 'actions', request: { kind: 'vote' } }, 'INVALID_KIND'],
  ];
  for (const [block, expectedCode] of cases) {
    const result = validateBlocks([block]);
    assert.equal(result.ok, false, JSON.stringify(block));
    assert.ok(
      result.errors.some((entry) => entry.code === expectedCode),
      `${expectedCode} not in ${JSON.stringify(result.errors)}`,
    );
  }
  assert.throws(
    () => renderBlocksToElements([{ type: 'html', markdown: 'x' }]),
    BlocksValidationError,
  );
});

test('control characters are rejected in every free-text slot', () => {
  const cases = [
    [{ type: 'summary', markdown: 'bad\u0000text' }],
    [{ type: 'callout', title: 'bad\u0007title', markdown: 'ok' }],
    [{ type: 'callout', markdown: 'bad\u001bmarkdown' }],
    [{ type: 'collapsible', title: 'bad\u0001title', markdown: 'ok' }],
    [{ type: 'collapsible', title: 'ok', markdown: 'bad\u007fmarkdown' }],
    [
      {
        type: 'image',
        img_key: 'img_v2_ok',
        alt: 'bad\u0002alt',
      },
    ],
  ];
  for (const blocks of cases) {
    const result = validateBlocks(blocks);
    assert.equal(result.ok, false, JSON.stringify(blocks));
    assert.ok(
      result.errors.some(
        (entry) =>
          entry.code === 'INVALID_CONTENT' &&
          /control characters/.test(entry.message),
      ),
      JSON.stringify(result.errors),
    );
  }
});

test('renderer only emits allowlisted Card 2.0 tags (no raw HTML/JS tags)', () => {
  const elements = renderBlocksToElements([
    {
      type: 'summary',
      markdown: '<script>alert(1)</script> <img src=x onerror=alert(1)>',
    },
    { type: 'divider' },
    { type: 'actions', request: approvalRequest() },
  ]);
  const tags = collectTags(elements);
  assert.ok(tags.length > 0);
  for (const tag of tags) {
    assert.ok(SAFE_CARD_TAGS.has(tag), `unexpected tag: ${tag}`);
  }
  assert.equal(tags.includes('script'), false);
  assert.equal(tags.includes('html'), false);
});
