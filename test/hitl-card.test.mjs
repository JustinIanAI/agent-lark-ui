import test from 'node:test';
import assert from 'node:assert/strict';

import {
  headerTemplateFor,
  measureVisualWidth,
  HORIZONTAL_BUTTON_MAX_COUNT,
  HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  shouldStackButtonsVertically,
  renderDecisionCard,
  renderExpiredDecisionCard,
  renderProcessingDecisionCard,
  renderResolvedDecisionCard,
} from '../src/hitl-card.mjs';
import * as publicApi from '../src/index.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';

const LONG_LABEL_A = '⭐ 方案 1：合入 #223 并停在中期 Gate 发 v1.2.2';
const LONG_LABEL_B = '🚀 方案 2：合入 #223 后继续完整发布 v1.2.2';
const LONG_LABEL_C = '🧪 方案 3：仅合入代码，暂不打包发布 v1.2.2';
const LONG_LABEL_D = '⏸️ 方案 4：暂缓合入，等待补充回归测试';
const LONG_LABELS = [LONG_LABEL_A, LONG_LABEL_B, LONG_LABEL_C, LONG_LABEL_D];

const LONG_OPTIONS = [
  { id: 'opt_1', label: LONG_LABEL_A, style: 'primary' },
  { id: 'opt_2', label: LONG_LABEL_B, style: 'default' },
  { id: 'opt_3', label: LONG_LABEL_C, style: 'default' },
  { id: 'opt_4', label: LONG_LABEL_D, style: 'danger' },
];

const INTERACTIVE_TAGS = new Set([
  'button',
  'form',
  'input',
  'select_static',
  'select_person',
]);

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

function interactiveNodes(card) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (INTERACTIVE_TAGS.has(node.tag)) found.push(node);
    Object.values(node).forEach(walk);
  };
  walk(card);
  return found;
}

function bodyText(card) {
  return JSON.stringify(card.body);
}

function makeRequest(overrides = {}) {
  return normalizeDecisionRequest({
    request_id: 'req_card_1',
    source_bot: 'router',
    kind: 'approval',
    title: '是否合并 feat/hitl-card-protocol',
    summary: '工程轨道已完成，等待人工 Gate 批准。',
    ...overrides,
  });
}

test('renderDecisionCard emits valid Feishu Card 2.0 JSON with orange approval header', () => {
  const request = makeRequest({ item_id: 17, goal_id: 'goal_1' });
  const card = renderDecisionCard(request);
  const parsed = JSON.parse(JSON.stringify(card));

  assert.equal(parsed.schema, '2.0');
  assert.deepEqual(parsed.config, {
    wide_screen_mode: true,
    update_multi: true,
  });
  assert.equal(
    parsed.header.title.content,
    '[待决策 · router] 是否合并 feat/hitl-card-protocol',
  );
  assert.equal(parsed.header.template, 'orange');
  assert.ok(Array.isArray(parsed.body.elements));

  const text = bodyText(parsed);
  assert.match(text, /goal_1/);
  assert.match(text, /Item #17/);
  assert.match(text, /req_card_1|req_card_1/);
  assert.match(text, /工程轨道已完成/);
  assert.equal(collectByTag(parsed, 'collapsible_panel').length, 0);
});

test('approval with allow_input renders one-click buttons inside a remark form', () => {
  const card = renderDecisionCard(makeRequest({ item_id: 17 }));
  const forms = collectByTag(card, 'form');
  assert.equal(forms.length, 1);
  assert.equal(forms[0].tag, 'form');

  const inputs = collectByTag(card, 'input');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].name, 'remark');

  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  const [approve, reject] = buttons;
  assert.equal(approve.type, 'primary');
  assert.equal(reject.type, 'danger');
  assert.equal(approve.form_action_type, 'submit');
  assert.equal(reject.form_action_type, 'submit');
  assert.ok(approve.name);
  assert.ok(reject.name);
  assert.deepEqual(approve.value, {
    protocol: 'agent_hitl_v1',
    request_id: 'req_card_1',
    choice_id: 'approve',
    source_bot: 'router',
    item_id: 17,
  });
  assert.equal(reject.value.choice_id, 'reject');
  assert.equal(reject.value.item_id, 17);
});

test('approval with allow_input=false renders plain callback buttons', () => {
  const card = renderDecisionCard(makeRequest({ allow_input: false }));
  assert.equal(collectByTag(card, 'form').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[0].behaviors, [
    { type: 'callback', value: buttons[0].value },
  ]);
  assert.equal(buttons[1].behaviors[0].value.choice_id, 'reject');
});

test('approval supports a third button and folds detail_markdown', () => {
  const detail = '# 详细方案\n\n- 变更 1\n- 变更 2';
  const card = renderDecisionCard(
    makeRequest({
      detail_markdown: detail,
      options: [
        { id: 'approve', label: '✅ 批准', style: 'primary' },
        { id: 'reject', label: '❌ 拒绝', style: 'danger' },
        { id: 'revise', label: '✏️ 需修改', style: 'default' },
      ],
    }),
  );
  const panels = collectByTag(card, 'collapsible_panel');
  assert.equal(panels.length, 1);
  assert.equal(panels[0].expanded, false);
  assert.match(JSON.stringify(panels[0].header), /查看完整方案/);
  assert.match(JSON.stringify(panels[0].elements), /变更 1/);
  assert.equal(JSON.stringify(panels[0].elements).includes('"tag":"form"'), false);

  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 3);
  assert.equal(buttons[2].type, 'default');
  assert.equal(buttons[2].value.choice_id, 'revise');
});

test('single_choice with 3 short options stacks fill-width callback buttons', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择发布方案',
      source_bot: 'reporter',
      options: [
        { id: 'opt_a', label: '方案 A', style: 'primary' },
        { id: 'opt_b', label: '方案 B' },
        { id: 'opt_c', label: '方案 C', style: 'default' },
      ],
    }),
  );
  assert.equal(card.header.template, 'blue');
  assert.equal(collectByTag(card, 'select_static').length, 0);
  assert.equal(collectByTag(card, 'form').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['opt_a', 'opt_b', 'opt_c'],
  );
  assert.equal(buttons[1].type, 'default');
});

test('single_choice with > 4 options uses a select_static form and submit button', () => {
  const options = Array.from({ length: 6 }, (_, index) => ({
    id: `opt_${index + 1}`,
    label: `方案 ${index + 1}`,
  }));
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择方案',
      options,
    }),
  );
  const forms = collectByTag(card, 'form');
  assert.equal(forms.length, 1);
  const selects = collectByTag(card, 'select_static');
  assert.equal(selects.length, 1);
  assert.equal(selects[0].name, 'selected_choice');
  assert.equal(selects[0].options.length, 6);
  assert.deepEqual(selects[0].options[0], {
    text: { tag: 'plain_text', content: '方案 1' },
    value: 'opt_1',
  });

  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].form_action_type, 'submit');
  assert.deepEqual(buttons[0].value, {
    protocol: 'agent_hitl_v1',
    request_id: 'req_card_1',
    source_bot: 'router',
    kind: 'single_choice',
    select_field: 'selected_choice',
  });
});

test('action_trigger uses a red header and quick-trigger buttons', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'action_trigger',
      title: '重试失败的发布任务',
      options: [
        { id: 'retry', label: '🔁 重试', style: 'primary' },
        { id: 'skip', label: '跳过', style: 'danger' },
      ],
    }),
  );
  assert.equal(card.header.template, 'red');
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].value.choice_id, 'retry');
  assert.equal(buttons[1].type, 'danger');
});

test('header template mapping follows urgency and kind priority', () => {
  assert.equal(headerTemplateFor({ kind: 'single_choice', urgency: 'critical' }), 'red');
  assert.equal(headerTemplateFor({ kind: 'approval', urgency: 'warning' }), 'orange');
  assert.equal(headerTemplateFor({ kind: 'single_choice', urgency: 'normal' }), 'blue');
  assert.equal(headerTemplateFor({ kind: 'action_trigger', urgency: 'normal' }), 'red');
});

test('renderResolvedDecisionCard locks every interactive component', () => {
  const request = makeRequest({
    detail_markdown: 'long detail',
    options: [
      { id: 'opt_a', label: '方案 A', style: 'primary' },
      { id: 'opt_b', label: '方案 B', style: 'primary' },
    ],
    kind: 'single_choice',
  });
  const card = renderResolvedDecisionCard(request, {
    choice_id: 'opt_b',
    choice_label: '方案 B',
    input_text: '按 B 执行，周一上线',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T14:32:05.000Z',
    event_id: 'evt_1',
  });
  const parsed = JSON.parse(JSON.stringify(card));

  assert.equal(parsed.schema, '2.0');
  assert.equal(parsed.header.template, 'green');
  assert.match(parsed.header.title.content, /已决策/);
  assert.equal(interactiveNodes(parsed).length, 0);
  const text = JSON.stringify(parsed.body);
  assert.match(text, /✅ 已选择：方案 B/);
  assert.match(text, /14:32/);
  assert.match(text, /由你确认/);
  assert.match(text, /按 B 执行，周一上线/);
  assert.match(text, /long detail/);
  assert.equal(collectByTag(parsed, 'collapsible_panel').length, 1);
});

test('renderResolvedDecisionCard uses a grey header for a reject choice', () => {
  const request = makeRequest();
  const card = renderResolvedDecisionCard(request, {
    choice_id: 'reject',
    choice_label: '❌ 拒绝',
    operator_id: 'ou_owner',
    resolved_at: '2026-12-15T14:32:05.000Z',
    event_id: 'evt_2',
  });
  assert.equal(card.header.template, 'grey');
  assert.equal(interactiveNodes(card).length, 0);
  assert.match(JSON.stringify(card.body), /❌ 已选择：❌ 拒绝/);
});

test('renderExpiredDecisionCard replaces controls with a warning banner', () => {
  const card = renderExpiredDecisionCard(makeRequest(), {
    reason: '已超过决策有效期',
    at: '2026-12-16T00:00:00.000Z',
  });
  const parsed = JSON.parse(JSON.stringify(card));
  assert.equal(parsed.schema, '2.0');
  assert.equal(parsed.header.template, 'grey');
  assert.equal(interactiveNodes(parsed).length, 0);
  const text = JSON.stringify(parsed.body);
  assert.match(text, /⚠️ 该决策已处理或已失效/);
  assert.match(text, /已超过决策有效期/);
  assert.match(text, /2026-12-16/);
});

test('all card variants are pure JSON with no interactive elements after locking', () => {
  const request = makeRequest({
    kind: 'single_choice',
    options: Array.from({ length: 5 }, (_, index) => ({
      id: `opt_${index}`,
      label: `选项 ${index}`,
    })),
  });
  const live = renderDecisionCard(request);
  assert.ok(collectTags(live).includes('select_static'));
  assert.equal(
    interactiveNodes(
      renderResolvedDecisionCard(request, {
        choice_id: 'opt_1',
        choice_label: '选项 1',
        resolved_at: '2026-12-15T14:32:05.000Z',
      }),
    ).length,
    0,
  );
  assert.equal(
    interactiveNodes(renderExpiredDecisionCard(request, { reason: 'expired' })).length,
    0,
  );
});

test('renderProcessingDecisionCard shows a locked in-flight banner', () => {
  const request = makeRequest({
    kind: 'single_choice',
    options: [
      { id: 'opt_a', label: '方案 A' },
      { id: 'opt_b', label: '方案 B' },
    ],
  });
  const card = renderProcessingDecisionCard(request, {
    choice_label: '方案 B',
    at: '2026-12-15T14:32:05.000Z',
  });
  const parsed = JSON.parse(JSON.stringify(card));
  assert.equal(parsed.schema, '2.0');
  assert.equal(interactiveNodes(parsed).length, 0);
  const text = JSON.stringify(parsed.body);
  assert.match(text, /⏳ 已提交：方案 B/);
  assert.match(text, /正在通知 Agent/);
  assert.match(text, /14:32/);
});

test('renderDecisionCard can carry a retry notice while staying clickable', () => {
  const card = renderDecisionCard(makeRequest({ allow_input: false }), {
    notice: '⚠️ 投递 Agent 失败，请点击重试',
  });
  const text = JSON.stringify(card.body);
  assert.match(text, /⚠️ 投递 Agent 失败，请点击重试/);
  assert.ok(collectByTag(card, 'button').length >= 2);
});

test('short <= 2 button rows use responsive flow layout instead of squeezed fixed columns', () => {
  const variants = [
    makeRequest({ allow_input: false }),
    makeRequest({
      kind: 'action_trigger',
      options: [
        { id: 'retry', label: '🔁 重试', style: 'primary' },
        { id: 'skip', label: '忽略' },
      ],
    }),
  ];

  for (const request of variants) {
    const card = renderDecisionCard(request);
    const rows = collectByTag(card, 'column_set');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].flex_mode, 'flow');
    assert.equal(rows[0].horizontal_align, 'left');
    assert.equal(rows[0].horizontal_spacing, '8px');
    for (const column of rows[0].columns) {
      assert.equal(column.width, 'auto');
      assert.equal(column.vertical_align, 'center');
      for (const button of column.elements) {
        assert.equal(button.tag, 'button');
        assert.equal(button.width, 'default');
      }
    }
  }

  // Approval-with-remark keeps the same flow row inside its form.
  const approval = renderDecisionCard(makeRequest());
  const approvalRow = collectByTag(approval, 'column_set')[0];
  assert.equal(approvalRow.flex_mode, 'flow');
  assert.equal(approvalRow.horizontal_align, 'left');
  for (const column of approvalRow.columns) {
    assert.equal(column.elements[0].width, 'default');
  }

  // The sole submit button inside the >4-option select form stays full width.
  const selectCard = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      options: Array.from({ length: 6 }, (_, index) => ({
        id: `opt_${index}`,
        label: `选项 ${index}`,
      })),
    }),
  );
  const submit = collectByTag(selectCard, 'button')[0];
  assert.equal(submit.form_action_type, 'submit');
  assert.equal(submit.width, 'fill');
});

test('measureVisualWidth counts ASCII as 1 and CJK/fullwidth/emoji as 2 visual units', () => {
  assert.equal(HORIZONTAL_BUTTON_MAX_COUNT, 2);
  assert.equal(HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH, 20);

  assert.equal(measureVisualWidth(''), 0);
  assert.equal(measureVisualWidth(null), 0);
  assert.equal(measureVisualWidth(undefined), 0);
  assert.equal(measureVisualWidth('Approve'), 7);
  assert.equal(measureVisualWidth('A1!'), 3);
  assert.equal(measureVisualWidth('批准'), 4);
  assert.equal(measureVisualWidth('方案 A'), 6);
  assert.equal(measureVisualWidth('✅ 批准'), 7);
  assert.equal(measureVisualWidth('🚀🔥'), 4);
  assert.equal(measureVisualWidth('合入 #223 发 v1.2.2'), 19);
  assert.equal(measureVisualWidth('a'.repeat(20)), 20);
  assert.equal(measureVisualWidth('a'.repeat(21)), 21);
  assert.equal(measureVisualWidth('方'.repeat(10)), 20);
  assert.equal(measureVisualWidth('方'.repeat(11)), 22);
  for (const label of LONG_LABELS) {
    assert.ok(
      measureVisualWidth(label) > HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
      `${label} should exceed the horizontal visual width threshold`,
    );
  }
});

test('shouldStackButtonsVertically applies the count and visual-width thresholds', () => {
  const opt = (label, id = 'x') => ({ id, label });

  assert.equal(shouldStackButtonsVertically([]), false);
  assert.equal(shouldStackButtonsVertically([opt('✅ 批准')]), false);
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准', 'a'), opt('❌ 拒绝', 'b')]),
    false,
  );
  // Exactly 20 visual units stays horizontal (10 CJK or 20 ASCII).
  assert.equal(
    shouldStackButtonsVertically([opt('a'.repeat(20)), opt('方'.repeat(10))]),
    false,
  );
  // A single label over 20 visual units forces vertical stacking.
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准'), opt('a'.repeat(21))]),
    true,
  );
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准'), opt('方'.repeat(11))]),
    true,
  );
  // 3+ options always stack even when every label is short.
  assert.equal(
    shouldStackButtonsVertically([opt('甲'), opt('乙'), opt('丙')]),
    true,
  );
  assert.equal(
    shouldStackButtonsVertically([opt('A'), opt('B'), opt('C'), opt('D')]),
    true,
  );
});

test('public package surface exports the adaptive layout helpers and constants', () => {
  assert.equal(publicApi.measureVisualWidth, measureVisualWidth);
  assert.equal(publicApi.shouldStackButtonsVertically, shouldStackButtonsVertically);
  assert.equal(publicApi.HORIZONTAL_BUTTON_MAX_COUNT, HORIZONTAL_BUTTON_MAX_COUNT);
  assert.equal(
    publicApi.HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
    HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  );
});

test('<= 2 short buttons keep one horizontal flow column_set inside or outside a form', () => {
  const outside = renderDecisionCard(makeRequest({ allow_input: false }));
  assert.equal(collectByTag(outside, 'column_set').length, 1);
  assert.equal(outside.body.elements.some((el) => el.tag === 'button'), false);
  const outsideRow = collectByTag(outside, 'column_set')[0];
  assert.equal(outsideRow.flex_mode, 'flow');
  assert.equal(outsideRow.horizontal_align, 'left');
  assert.equal(outsideRow.horizontal_spacing, '8px');
  assert.equal(outsideRow.columns.length, 2);
  for (const column of outsideRow.columns) {
    assert.equal(column.width, 'auto');
    assert.equal(column.vertical_align, 'center');
    assert.equal(column.elements.length, 1);
    assert.equal(column.elements[0].tag, 'button');
    assert.equal(column.elements[0].width, 'default');
  }

  const insideForm = renderDecisionCard(makeRequest({ allow_input: true }));
  assert.equal(collectByTag(insideForm, 'column_set').length, 1);
  const form = collectByTag(insideForm, 'form')[0];
  const row = form.elements.find((el) => el.tag === 'column_set');
  assert.ok(row);
  assert.equal(row.flex_mode, 'flow');
  assert.equal(row.horizontal_align, 'left');
  assert.equal(row.horizontal_spacing, '8px');
  assert.equal(row.columns.length, 2);
  assert.equal(form.elements.some((el) => el.tag === 'button'), false);
  for (const column of row.columns) {
    const button = column.elements[0];
    assert.equal(column.width, 'auto');
    assert.equal(button.width, 'default');
    assert.equal(button.form_action_type, 'submit');
  }
});

test('2 long-label buttons stack vertically as direct fill-width buttons with zero column_set', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择发布策略',
      item_id: 12,
      goal_id: 'goal_release',
      options: [
        { id: 'plan_long_a', label: LONG_LABEL_A, style: 'primary' },
        { id: 'plan_long_b', label: LONG_LABEL_B, style: 'default' },
      ],
    }),
  );

  assert.equal(collectByTag(card, 'column_set').length, 0);
  assert.equal(collectByTag(card, 'form').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    card.body.elements.filter((el) => el.tag === 'button'),
    buttons,
  );
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    [LONG_LABEL_A, LONG_LABEL_B],
  );
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['plan_long_a', 'plan_long_b'],
  );
  assert.equal(buttons[0].type, 'primary');
  assert.equal(buttons[1].type, 'default');
  for (const button of buttons) {
    assert.equal(button.width, 'fill');
    assert.equal(button.form_action_type, undefined);
    assert.deepEqual(button.value, {
      protocol: 'agent_hitl_v1',
      request_id: 'req_card_1',
      choice_id: button.value.choice_id,
      source_bot: 'router',
      item_id: 12,
      goal_id: 'goal_release',
    });
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('3 short buttons stack vertically as direct fill-width buttons with zero column_set', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择方案',
      options: [
        { id: 'opt_a', label: '方案 A', style: 'primary' },
        { id: 'opt_b', label: '方案 B' },
        { id: 'opt_c', label: '方案 C', style: 'default' },
      ],
    }),
  );

  assert.equal(collectByTag(card, 'column_set').length, 0);
  assert.equal(collectByTag(card, 'form').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 3);
  assert.deepEqual(
    card.body.elements.filter((el) => el.tag === 'button'),
    buttons,
  );
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['opt_a', 'opt_b', 'opt_c'],
  );
  for (const button of buttons) {
    assert.equal(button.width, 'fill');
    assert.equal(button.value.protocol, 'agent_hitl_v1');
    assert.equal(button.value.request_id, 'req_card_1');
    assert.equal(button.value.source_bot, 'router');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('4 real-world long Chinese options stack vertically with complete agent_hitl_v1 payloads', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择 v1.2.2 发布方案',
      item_id: 223,
      goal_id: 'goal_release_122',
      options: LONG_OPTIONS,
    }),
  );

  assert.equal(collectByTag(card, 'column_set').length, 0);
  assert.equal(collectByTag(card, 'form').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 4);
  assert.deepEqual(
    card.body.elements.filter((el) => el.tag === 'button'),
    buttons,
  );
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    LONG_LABELS,
  );
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['opt_1', 'opt_2', 'opt_3', 'opt_4'],
  );
  assert.equal(buttons[0].type, 'primary');
  assert.equal(buttons[1].type, 'default');
  assert.equal(buttons[2].type, 'default');
  assert.equal(buttons[3].type, 'danger');
  for (const button of buttons) {
    assert.equal(button.width, 'fill');
    assert.equal(button.text.tag, 'plain_text');
    assert.deepEqual(button.value, {
      protocol: 'agent_hitl_v1',
      request_id: 'req_card_1',
      choice_id: button.value.choice_id,
      source_bot: 'router',
      item_id: 223,
      goal_id: 'goal_release_122',
    });
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('approval form keeps 2 short buttons horizontal but stacks >= 3 or long labels inside form.elements', () => {
  const shortCard = renderDecisionCard(makeRequest({ allow_input: true }));
  const shortForm = collectByTag(shortCard, 'form')[0];
  assert.equal(shortForm.elements.filter((el) => el.tag === 'input').length, 1);
  assert.equal(shortForm.elements.some((el) => el.tag === 'button'), false);
  const shortRow = shortForm.elements.find((el) => el.tag === 'column_set');
  assert.ok(shortRow);
  assert.equal(shortRow.columns.length, 2);
  for (const button of collectByTag(shortForm, 'button')) {
    assert.equal(button.width, 'default');
    assert.equal(button.form_action_type, 'submit');
  }

  const threeCard = renderDecisionCard(
    makeRequest({
      allow_input: true,
      options: [
        { id: 'approve', label: '✅ 批准', style: 'primary' },
        { id: 'reject', label: '❌ 拒绝', style: 'danger' },
        { id: 'revise', label: '✏️ 需修改', style: 'default' },
      ],
    }),
  );
  assert.equal(collectByTag(threeCard, 'column_set').length, 0);
  const threeForm = collectByTag(threeCard, 'form')[0];
  assert.equal(threeForm.elements[0].tag, 'input');
  const threeButtons = threeForm.elements.slice(1);
  assert.equal(threeButtons.length, 3);
  assert.deepEqual(
    threeButtons.map((button) => button.tag),
    ['button', 'button', 'button'],
  );
  assert.deepEqual(
    threeButtons.map((button) => button.value.choice_id),
    ['approve', 'reject', 'revise'],
  );
  for (const button of threeButtons) {
    assert.equal(button.width, 'fill');
    assert.equal(button.form_action_type, 'submit');
    assert.ok(button.name.startsWith('choice_'));
    assert.equal(button.behaviors, undefined);
    assert.equal(button.value.protocol, 'agent_hitl_v1');
    assert.equal(button.value.request_id, 'req_card_1');
    assert.equal(button.value.source_bot, 'router');
  }

  const longCard = renderDecisionCard(
    makeRequest({
      allow_input: true,
      options: [
        { id: 'approve', label: LONG_LABEL_A, style: 'primary' },
        { id: 'reject', label: LONG_LABEL_D, style: 'danger' },
      ],
    }),
  );
  assert.equal(collectByTag(longCard, 'column_set').length, 0);
  const longForm = collectByTag(longCard, 'form')[0];
  assert.equal(longForm.elements[0].tag, 'input');
  const longButtons = longForm.elements.slice(1);
  assert.equal(longButtons.length, 2);
  assert.deepEqual(
    longButtons.map((button) => button.tag),
    ['button', 'button'],
  );
  assert.deepEqual(
    longButtons.map((button) => button.value.choice_id),
    ['approve', 'reject'],
  );
  for (const button of longButtons) {
    assert.equal(button.width, 'fill');
    assert.equal(button.form_action_type, 'submit');
    assert.ok(button.name.startsWith('choice_'));
    assert.equal(button.behaviors, undefined);
  }
});

test('> 4 options keep the select_static dropdown + fill submit button regardless of label length', () => {
  const options = Array.from({ length: 5 }, (_, index) => ({
    id: `opt_${index + 1}`,
    label: index === 0 ? LONG_LABEL_A : `方案 ${index + 1}`,
  }));
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择方案',
      options,
    }),
  );

  assert.equal(collectByTag(card, 'column_set').length, 0);
  const forms = collectByTag(card, 'form');
  assert.equal(forms.length, 1);
  assert.equal(forms[0].name, 'choice_form');
  const selects = collectByTag(card, 'select_static');
  assert.equal(selects.length, 1);
  assert.equal(selects[0].name, 'selected_choice');
  assert.equal(selects[0].options.length, 5);
  assert.equal(selects[0].width, 'fill');
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].name, 'submit_choice');
  assert.equal(buttons[0].width, 'fill');
  assert.equal(buttons[0].form_action_type, 'submit');
  assert.equal(forms[0].elements.some((el) => el.tag === 'button'), true);
});

test('locked cards stay free of interactive controls for 4 long stacked options', () => {
  const request = makeRequest({
    kind: 'single_choice',
    title: '选择 v1.2.2 发布方案',
    options: LONG_OPTIONS,
  });
  const resolved = renderResolvedDecisionCard(request, {
    choice_id: 'opt_1',
    choice_label: LONG_LABEL_A,
    resolved_at: '2026-12-15T14:32:05.000Z',
  });
  assert.equal(interactiveNodes(resolved).length, 0);
  assert.equal(collectByTag(resolved, 'column_set').length, 0);
  assert.equal(collectByTag(resolved, 'button').length, 0);

  const processing = renderProcessingDecisionCard(request, {
    choice_label: LONG_LABEL_A,
    at: '2026-12-15T14:32:05.000Z',
  });
  assert.equal(interactiveNodes(processing).length, 0);
  assert.equal(collectByTag(processing, 'column_set').length, 0);

  const expired = renderExpiredDecisionCard(request, {
    reason: 'expired',
    at: '2026-12-16T00:00:00.000Z',
  });
  assert.equal(interactiveNodes(expired).length, 0);
  assert.equal(collectByTag(expired, 'column_set').length, 0);
});
