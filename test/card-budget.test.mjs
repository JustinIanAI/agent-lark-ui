import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createImCapabilityProfile,
  FEISHU_CARD_V2_PROFILE,
} from '../src/im-capability.mjs';
import {
  degradeCardBudget,
  fitsCardBudget,
  measureCardBudget,
} from '../src/card-budget.mjs';
import { renderBlocksToElements } from '../src/blocks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function buttonElement(value, label) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: 'default',
    value,
    behaviors: [{ type: 'callback', value }],
  };
}

function cardWithBody(elements) {
  return { schema: '2.0', config: {}, header: {}, body: { elements } };
}

function smallProfile(overrides = {}) {
  return createImCapabilityProfile({
    ...FEISHU_CARD_V2_PROFILE,
    profile_id: 'small',
    card_byte_limit: 20_000,
    element_limit: 50,
    ...overrides,
  });
}

function rawProfile(overrides = {}) {
  return { ...FEISHU_CARD_V2_PROFILE, profile_id: 'raw', ...overrides };
}

function snapshotDecisionControls(card) {
  const snapshot = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (
      value.tag === 'button' ||
      value.tag === 'form' ||
      value.tag === 'input' ||
      value.tag === 'select_static'
    ) {
      snapshot.push(JSON.parse(JSON.stringify(value)));
    }
    for (const key of Object.keys(value)) {
      visit(value[key]);
    }
  };
  visit(card);
  return snapshot;
}

function assertSurrogateSafe(text) {
  assert.equal(text.includes('�'), false, 'no U+FFFD');
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      assert.ok(
        next >= 0xdc00 && next <= 0xdfff,
        `unpaired high surrogate at ${index}`,
      );
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`unpaired low surrogate at ${index}`);
    }
  }
}

test('measureCardBudget reports UTF-8 byte length and recursive element count', () => {
  const card = cardWithBody([
    { tag: 'markdown', content: 'hello' },
    {
      tag: 'column_set',
      columns: [
        { tag: 'column', elements: [buttonElement('a', 'Approve')] },
        { tag: 'column', elements: [{ tag: 'markdown', content: 'x' }] },
      ],
    },
    {
      tag: 'collapsible_panel',
      elements: [{ tag: 'markdown', content: 'folded' }],
    },
  ]);
  const measured = measureCardBudget(card, FEISHU_CARD_V2_PROFILE);
  assert.equal(
    measured.byte_length,
    Buffer.byteLength(JSON.stringify(card), 'utf8'),
  );
  // 3 body elements + button + markdown inside column_set + 1 inside collapsible = 6
  assert.equal(measured.element_count, 6);
  assert.equal(measured.over_budget, false);
  assert.equal(measured.bytes_over, 0);
  assert.equal(measured.elements_over, 0);
});

test('fitsCardBudget flips with a synthetic profile limit', () => {
  const card = cardWithBody([{ tag: 'markdown', content: 'x'.repeat(500) }]);
  assert.equal(fitsCardBudget(card, FEISHU_CARD_V2_PROFILE), true);
  const tight = smallProfile({ card_byte_limit: 100 });
  assert.equal(fitsCardBudget(card, tight), false);
  assert.equal(measureCardBudget(card, tight).over_budget, true);
  const elementTight = rawProfile({ element_limit: 0 });
  assert.equal(fitsCardBudget(card, elementTight), false);
  assert.equal(measureCardBudget(card, elementTight).elements_over > 0, true);
});

test('rung 1 folds trailing appendix collapsible panels into one note', () => {
  const elements = [
    { tag: 'markdown', content: '正文' },
    {
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { tag: 'plain_text', content: '附录 A' } },
      elements: [{ tag: 'markdown', content: 'appendix one' }],
    },
    {
      tag: 'collapsible_panel',
      expanded: false,
      header: { title: { tag: 'plain_text', content: '附录 B' } },
      elements: [{ tag: 'markdown', content: 'appendix two' }],
    },
  ];
  const card = cardWithBody(elements);
  const tight = smallProfile({ card_byte_limit: 300 });
  assert.equal(fitsCardBudget(card, tight), false);
  const { card: degraded, applied_rungs } = degradeCardBudget(card, tight);
  assert.ok(applied_rungs.includes('fold_appendix_collapsibles'));
  assert.equal(fitsCardBudget(degraded, tight), true);
  const panels = degraded.body.elements.filter((el) => el.tag === 'collapsible_panel');
  assert.equal(panels.length, 0);
  assert.equal(
    degraded.body.elements.some((el) => el.tag === 'markdown' && el.content.includes('附录已折叠')),
    true,
  );
});

test('rung 2 degrades over-wide tables and over-long tables to Markdown', () => {
  // UX-009 hard limits: > 50 columns or > 100 rows. Visually wide 6-column
  // tables with long cells are legal native tables and must NOT degrade.
  const wideColumns = Array.from({ length: 51 }, (_, i) => ({
    name: `c${i}`,
    display_name: `C${i}`,
    data_type: 'text',
  }));
  const wideRow = Object.fromEntries(
    wideColumns.map((column, i) => [column.name, String(i)]),
  );
  const wideCard = cardWithBody([
    { tag: 'table', columns: wideColumns, rows: [wideRow], page_size: 5, row_height: 'low' },
    { tag: 'markdown', content: '正文 ' + 'p'.repeat(400) },
  ]);
  const tight = smallProfile({ element_limit: 1, card_byte_limit: 500 });
  const wideResult = degradeCardBudget(wideCard, tight);
  assert.ok(wideResult.applied_rungs.includes('degrade_oversized_tables'));
  assert.equal(
    wideResult.card.body.elements.some((el) => el.tag === 'markdown'),
    true,
  );

  const longRows = Array.from({ length: 101 }, (_, i) => ({ n: String(i) }));
  const longCard = cardWithBody([
    {
      tag: 'table',
      columns: [{ name: 'n', display_name: 'N', data_type: 'text' }],
      rows: longRows,
      page_size: 5,
      row_height: 'low',
    },
    { tag: 'markdown', content: '正文 ' + 'p'.repeat(2000) },
  ]);
  const longTight = rawProfile({ card_byte_limit: 2000 });
  assert.equal(fitsCardBudget(longCard, longTight), false);
  const longResult = degradeCardBudget(longCard, longTight);
  assert.ok(longResult.applied_rungs.includes('degrade_oversized_tables'));
  assert.equal(
    longResult.card.body.elements.some((el) => el.tag === 'markdown'),
    true,
  );

  // Boundaries: 50 columns and 100 rows stay native (not degraded by rung 2).
  const wide50 = cardWithBody([
    {
      tag: 'table',
      columns: Array.from({ length: 50 }, (_, i) => ({
        name: `c${i}`,
        display_name: `C${i}`,
        data_type: 'text',
      })),
      rows: [Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`c${i}`, String(i)]))],
      page_size: 5,
      row_height: 'low',
    },
    { tag: 'markdown', content: 'p'.repeat(4000) },
  ]);
  const wide50Result = degradeCardBudget(wide50, rawProfile({ card_byte_limit: 5000 }));
  assert.equal(wide50Result.applied_rungs.includes('degrade_oversized_tables'), false);
  assert.equal(
    wide50Result.card.body.elements.some((el) => el.tag === 'table'),
    true,
  );

  const rows100 = cardWithBody([
    {
      tag: 'table',
      columns: [{ name: 'n', display_name: 'N', data_type: 'text' }],
      rows: Array.from({ length: 100 }, (_, i) => ({ n: String(i) })),
      page_size: 5,
      row_height: 'low',
    },
    { tag: 'markdown', content: 'p'.repeat(4000) },
  ]);
  const rows100Result = degradeCardBudget(rows100, rawProfile({ card_byte_limit: 5000 }));
  assert.equal(rows100Result.applied_rungs.includes('degrade_oversized_tables'), false);
  assert.equal(
    rows100Result.card.body.elements.some((el) => el.tag === 'table'),
    true,
  );
});

test('rung 3 strips code-fence wrapper lines keeping body text inline', () => {
  const bigBody = 'x'.repeat(400);
  const card = cardWithBody([
    { tag: 'markdown', content: '```js\n' + bigBody + '\n```' },
  ]);
  const tight = smallProfile({ card_byte_limit: 500 });
  assert.equal(fitsCardBudget(card, tight), false);
  const { card: degraded, applied_rungs } = degradeCardBudget(card, tight);
  assert.ok(applied_rungs.includes('strip_code_fences'));
  const content = degraded.body.elements[0].content;
  assert.equal(content.includes('```'), false);
  assert.equal(content.includes(bigBody), true);
});

test('rung 4 shrinks passive markdown with a trailing ellipsis', () => {
  const card = cardWithBody([{ tag: 'markdown', content: 'y'.repeat(2000) }]);
  const tight = smallProfile({ card_byte_limit: 600 });
  const { card: degraded, applied_rungs } = degradeCardBudget(card, tight);
  assert.ok(applied_rungs.includes('shrink_passive_markdown'));
  const content = degraded.body.elements[0].content;
  assert.ok(content.endsWith('…'));
  assert.ok(content.length < 2000);
  assertSurrogateSafe(content);
});

test('button-preservation invariant holds for every rung and pathological inputs', () => {
  const cards = [
    // rung 1
    cardWithBody([
      { tag: 'markdown', content: '正文' },
      {
        tag: 'collapsible_panel',
        expanded: false,
        header: { title: { tag: 'plain_text', content: '附录' } },
        elements: [{ tag: 'markdown', content: 'x'.repeat(300) }],
      },
      buttonElement('cb-1', '✅ 批准合并'),
    ]),
    // rung 2 (hard-limit + buttons)
    cardWithBody([
      {
        tag: 'table',
        columns: Array.from({ length: 51 }, (_, i) => ({
          name: `c${i}`,
          display_name: `C${i}`,
          data_type: 'text',
        })),
        rows: [Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`c${i}`, 'v']))],
        page_size: 5,
        row_height: 'low',
      },
      buttonElement('cb-2', '批准'),
    ]),
    // rung 3 (fenced body + buttons)
    cardWithBody([
      { tag: 'markdown', content: '```\n' + 'z'.repeat(300) + '\n```' },
      buttonElement('cb-3', 'hold'),
    ]),
    // rung 4 (huge passive + buttons)
    cardWithBody([
      { tag: 'markdown', content: 'w'.repeat(5000) },
      buttonElement('cb-4', '⏸️ 暂缓'),
    ]),
    // pathological: button label alone exceeds the byte budget
    cardWithBody([
      buttonElement('cb-pathological', '审'.repeat(4000)),
      { tag: 'markdown', content: 'passive' },
    ]),
  ];
  const tight = smallProfile({ card_byte_limit: 800, element_limit: 10 });
  for (const card of cards) {
    const before = snapshotDecisionControls(card);
    const { card: degraded } = degradeCardBudget(card, tight);
    const after = snapshotDecisionControls(degraded);
    assert.deepEqual(after, before, 'decision controls must survive byte-identically');
    for (const control of after) {
      assert.equal(
        JSON.stringify(control).includes('cb-'),
        true,
        'callback values preserved',
      );
    }
  }
});

test('surrogate safety on CJK and emoji content', () => {
  const emojiBody = '🎉'.repeat(300) + '审'.repeat(300);
  const card = cardWithBody([{ tag: 'markdown', content: emojiBody }]);
  const tight = smallProfile({ card_byte_limit: 600 });
  const { card: degraded, warnings } = degradeCardBudget(card, tight);
  for (const element of degraded.body.elements) {
    if (element.tag === 'markdown') assertSurrogateSafe(element.content);
  }
  const unfitted = warnings.find((w) => w.code === 'CARD_BUDGET_UNFIT');
  if (unfitted) assertSurrogateSafe(JSON.stringify(degraded));
});

test('unfit path returns closest fit plus exactly one CARD_BUDGET_UNFIT warning', () => {
  const card = cardWithBody([
    buttonElement('cb', '审'.repeat(4000)),
    { tag: 'markdown', content: 'passive ' + 'p'.repeat(3000) },
  ]);
  const tight = smallProfile({ card_byte_limit: 700 });
  const { card: degraded, warnings } = degradeCardBudget(card, tight);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'CARD_BUDGET_UNFIT');
  assert.equal(typeof warnings[0].bytes_over, 'number');
  assert.equal(typeof warnings[0].elements_over, 'number');
  assert.equal(warnings[0].bytes_over > 0, true);
  assert.equal(typeof warnings[0].suggestion, 'string');
});

test('purity: the input card is never mutated', () => {
  const card = cardWithBody([
    { tag: 'markdown', content: 'm'.repeat(3000) },
    buttonElement('cb', 'ok'),
  ]);
  const before = structuredClone(card);
  const tight = smallProfile({ card_byte_limit: 700 });
  degradeCardBudget(card, tight);
  assert.deepEqual(card, before);
});

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P1-2: rung 1 never folds a trailing collapsible containing nested actions', () => {
  const card = renderBlocksToElements([
    { type: 'summary', markdown: '中'.repeat(12_000) },
    {
      type: 'collapsible',
      title: '附录',
      blocks: [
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
      ],
    },
  ]);
  const cardObj = {
    schema: '2.0',
    config: {},
    header: { title: { tag: 'plain_text', content: 'T' }, template: 'blue' },
    body: { elements: card },
  };
  assert.ok(
    !fitsCardBudget(cardObj, FEISHU_CARD_V2_PROFILE),
    'card should be over budget',
  );
  const before = snapshotDecisionControls(cardObj);
  assert.equal(before.length, 2, 'two buttons before degradation');
  const { card: degraded } = degradeCardBudget(cardObj, FEISHU_CARD_V2_PROFILE);
  const after = snapshotDecisionControls(degraded);
  assert.equal(after.length, 2, 'two buttons after degradation');
  assert.deepEqual(after, before, 'buttons must survive byte-identically');
});

test('P1-6: two 20,000-char markdown elements shrink to fit the budget', () => {
  const card = cardWithBody([
    { tag: 'markdown', content: 'M'.repeat(20_000) },
    { tag: 'markdown', content: 'N'.repeat(20_000) },
  ]);
  const res = degradeCardBudget(card, FEISHU_CARD_V2_PROFILE);
  assert.equal(
    fitsCardBudget(res.card, FEISHU_CARD_V2_PROFILE),
    true,
    'card must fit after rung 4',
  );
  assert.equal(res.warnings.length, 0, 'no CARD_BUDGET_UNFIT warning');
  for (const el of res.card.body.elements) {
    if (el.tag === 'markdown') {
      assert.ok(el.content.length < 20_000, 'each element shrunk');
    }
  }
});

test('UX-009: rung 2 no longer degrades legal tables for visual width or line count', () => {
  const wideCell = '汉'.repeat(121); // old visual-width trigger is retired
  const card = cardWithBody([
    {
      tag: 'table',
      columns: [
        { name: 'c0', display_name: 'C0', data_type: 'text' },
        { name: 'c1', display_name: 'C1', data_type: 'text' },
        { name: 'c2', display_name: 'C2', data_type: 'text' },
        { name: 'c3', display_name: 'C3', data_type: 'text' },
        { name: 'c4', display_name: 'C4', data_type: 'text' },
        { name: 'c5', display_name: 'C5', data_type: 'text' },
      ],
      rows: [{ c0: wideCell, c1: '线1\n线2\n线3\n线4', c2: 'c', c3: 'd', c4: 'e', c5: 'f' }],
      page_size: 5,
      row_height: 'low',
    },
    { tag: 'markdown', content: '正文 ' + 'p'.repeat(5000) },
  ]);
  const tight = { ...FEISHU_CARD_V2_PROFILE, card_byte_limit: 2500 };
  const res = degradeCardBudget(card, tight);
  assert.equal(
    res.applied_rungs.includes('degrade_oversized_tables'),
    false,
    'legal 6-column table must not be degraded by visual width/line count',
  );
  assert.equal(
    res.card.body.elements.some((el) => el.tag === 'table'),
    true,
    'native table survives rung 2',
  );
  assert.ok(
    res.applied_rungs.includes('shrink_passive_markdown'),
    'rung 4 shrinks passive markdown instead of rewriting the table',
  );
});

test('P2-6: applied_rungs empty when card already fits', () => {
  const card = cardWithBody([{ tag: 'markdown', content: 'small' }]);
  const res = degradeCardBudget(card, FEISHU_CARD_V2_PROFILE);
  assert.deepEqual(res.applied_rungs, [], 'no rungs applied to a fitting card');
});

test('UX-009: card-budget rung 2 uses resolveTableProfile hard_limits, not visual width', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'card-budget.mjs'), 'utf8');
  assert.ok(
    src.includes('resolveTableProfile'),
    'card-budget rung 2 must resolve the IM capability table profile',
  );
  assert.ok(
    src.includes('hard_limits'),
    'card-budget rung 2 must read UX-009 hard_limits',
  );
  assert.equal(
    src.includes('tableCellExceedsProfile'),
    false,
    'legacy visual-width/line-count predicate must be removed from rung 2',
  );
  assert.equal(
    src.includes('measureVisualWidth'),
    false,
    'rung 2 must not measure cell visual width',
  );
});

// ── Codex Round 2 regression tests ──

test('R2-P1-3: headered card at 28,400 chars shrinks to fit (no CARD_BUDGET_UNFIT)', () => {
  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: 'H'.repeat(200) }, template: 'blue' },
    body: { elements: [{ tag: 'markdown', content: 'M'.repeat(28_400) }] },
  };
  const res = degradeCardBudget(card, FEISHU_CARD_V2_PROFILE);
  assert.equal(
    fitsCardBudget(res.card, FEISHU_CARD_V2_PROFILE),
    true,
    'headered 28,400-char card must fit after rung 4',
  );
  assert.deepEqual(
    res.warnings.filter((w) => w.code === 'CARD_BUDGET_UNFIT'),
    [],
    'no CARD_BUDGET_UNFIT warning',
  );
});

test('R2-P1-3: headered card at 28,500 chars shrinks to fit', () => {
  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: 'H'.repeat(200) }, template: 'blue' },
    body: { elements: [{ tag: 'markdown', content: 'M'.repeat(28_500) }] },
  };
  const res = degradeCardBudget(card, FEISHU_CARD_V2_PROFILE);
  assert.equal(
    fitsCardBudget(res.card, FEISHU_CARD_V2_PROFILE),
    true,
    'headered 28,500-char card must fit after rung 4',
  );
  assert.deepEqual(
    res.warnings.filter((w) => w.code === 'CARD_BUDGET_UNFIT'),
    [],
    'no CARD_BUDGET_UNFIT warning',
  );
});
