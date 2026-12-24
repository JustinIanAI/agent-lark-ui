import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildImageElement,
  formatClock,
  headerTemplateFor,
  measureVisualWidth,
  HORIZONTAL_BUTTON_MAX_COUNT,
  HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  MOBILE_BUTTON_MAX_VISUAL_WIDTH,
  resolveButtonLayoutMode,
  shouldStackButtonsVertically,
  renderDecisionCard,
  renderExpiredDecisionCard,
  renderCancelledDecisionCard,
  renderInvalidatedDecisionCard,
  renderProcessingDecisionCard,
  renderResolvedDecisionCard,
  renderAppliedDecisionCard,
  renderFailedDecisionCard,
} from '../src/hitl-card.mjs';
import * as publicApi from '../src/index.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';

const LONG_LABEL_A = '⭐ 方案 1：合入 #223 并停在中期 Gate 发 v1.2.2';
const LONG_LABEL_B = '🚀 方案 2：合入 #223 后继续完整发布 v1.2.2';
const LONG_LABEL_C = '🧪 方案 3：仅合入代码，暂不打包发布 v1.2.2';
const LONG_LABEL_D = '⏸️ 方案 4：暂缓合入，等待补充回归测试';
const LONG_LABELS = [LONG_LABEL_A, LONG_LABEL_B, LONG_LABEL_C, LONG_LABEL_D];

const MEDIUM_LABEL_A = '⭐ 方案 A：灰度发布 10% 流量'; // 28 visual units
const MEDIUM_LABEL_B = '🚀 方案 2：继续完整发布'; // 23 visual units
const MEDIUM_LABEL_C = '🧪 方案 3：仅合入代码'; // 21 visual units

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
    width_mode: 'fill',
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
  const card = renderDecisionCard(makeRequest({ item_id: 17, allow_input: true }));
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

test('approval defaults to allow_input=false: plain callback buttons, no form', () => {
  const request = makeRequest();
  assert.equal(request.allow_input, false);
  const card = renderDecisionCard(request);
  assert.equal(collectByTag(card, 'form').length, 0);
  assert.equal(collectByTag(card, 'input').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons[0].behaviors, [
    { type: 'callback', value: buttons[0].value },
  ]);
  assert.equal(buttons[1].behaviors[0].value.choice_id, 'reject');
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

test('approval with explicit allow_input=true renders the remark form with behaviors', () => {
  const card = renderDecisionCard(makeRequest({ allow_input: true }));
  assert.equal(collectByTag(card, 'form').length, 1);
  assert.equal(collectByTag(card, 'input').length, 1);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  for (const button of buttons) {
    assert.equal(button.form_action_type, 'submit');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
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
  assert.deepEqual(buttons[0].behaviors, [
    { type: 'callback', value: buttons[0].value },
  ]);
});

test('every interactive button carries a Card 2.0 callback behavior value', () => {
  const cards = [
    {
      name: 'approval allow_input=true horizontal',
      card: renderDecisionCard(makeRequest({ allow_input: true })),
      inForm: true,
    },
    {
      name: 'approval allow_input=true vertical (3 options)',
      card: renderDecisionCard(
        makeRequest({
          allow_input: true,
          options: [
            { id: 'approve', label: '✅ 批准', style: 'primary' },
            { id: 'reject', label: '❌ 拒绝', style: 'danger' },
            { id: 'revise', label: '✏️ 需修改', style: 'default' },
          ],
        }),
      ),
      inForm: true,
    },
    {
      name: 'approval allow_input=true row_split (description)',
      card: renderDecisionCard(
        makeRequest({
          allow_input: true,
          options: [
            {
              id: 'approve',
              label: '✅ 批准',
              style: 'primary',
              description: '按当前方案执行。',
            },
            {
              id: 'reject',
              label: '❌ 拒绝',
              style: 'danger',
              description: '回滚并通知作者。',
            },
          ],
        }),
      ),
      inForm: true,
    },
    {
      name: 'approval allow_input=false',
      card: renderDecisionCard(makeRequest({ allow_input: false })),
      inForm: false,
    },
    {
      name: 'single_choice <= 4 buttons',
      card: renderDecisionCard(
        makeRequest({
          kind: 'single_choice',
          options: [
            { id: 'opt_a', label: '方案 A', style: 'primary' },
            { id: 'opt_b', label: '方案 B' },
            { id: 'opt_c', label: '方案 C' },
          ],
        }),
      ),
      inForm: false,
    },
    {
      name: 'single_choice > 4 select_static submit',
      card: renderDecisionCard(
        makeRequest({
          kind: 'single_choice',
          options: Array.from({ length: 5 }, (_, index) => ({
            id: `opt_${index + 1}`,
            label: `方案 ${index + 1}`,
          })),
        }),
      ),
      inForm: true,
    },
    {
      name: 'action_trigger',
      card: renderDecisionCard(
        makeRequest({
          kind: 'action_trigger',
          options: [
            { id: 'retry', label: '🔁 重试', style: 'primary' },
            { id: 'skip', label: '跳过', style: 'danger' },
          ],
        }),
      ),
      inForm: false,
    },
  ];

  for (const { name, card, inForm } of cards) {
    const buttons = collectByTag(card, 'button');
    assert.ok(buttons.length > 0, name);
    for (const button of buttons) {
      assert.deepEqual(
        button.behaviors,
        [{ type: 'callback', value: button.value }],
        name,
      );
      assert.equal(button.behaviors[0].value.request_id, 'req_card_1', name);
      assert.equal(button.behaviors[0].value.protocol, 'agent_hitl_v1', name);
      assert.ok(
        button.behaviors[0].value.choice_id ||
          button.behaviors[0].value.kind === 'single_choice',
        name,
      );
      if (inForm) {
        assert.equal(button.form_action_type, 'submit', name);
        assert.ok(
          typeof button.name === 'string' && button.name.length > 0,
          name,
        );
      }
    }
  }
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
  const card = renderResolvedDecisionCard(
    request,
    {
      choice_id: 'opt_b',
      choice_label: '方案 B',
      input_text: '按 B 执行，周一上线',
      operator_id: 'ou_owner',
      resolved_at: '2026-12-15T14:32:05.000Z',
      event_id: 'evt_1',
    },
    { timeZone: 'UTC' },
  );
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
  const card = renderExpiredDecisionCard(
    makeRequest(),
    {
      reason: '已超过决策有效期',
      at: '2026-12-16T00:00:00.000Z',
    },
    { timeZone: 'UTC' },
  );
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
  const card = renderProcessingDecisionCard(
    request,
    {
      choice_label: '方案 B',
      at: '2026-12-15T14:32:05.000Z',
    },
    { timeZone: 'UTC' },
  );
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
  const approval = renderDecisionCard(makeRequest({ allow_input: true }));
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
  assert.equal(MOBILE_BUTTON_MAX_VISUAL_WIDTH, 28);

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
  assert.equal(measureVisualWidth('方'.repeat(14)), 28);
  assert.equal(measureVisualWidth('方'.repeat(15)), 30);
  for (const label of LONG_LABELS) {
    assert.ok(
      measureVisualWidth(label) > HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
      `${label} should exceed the horizontal visual width threshold`,
    );
    assert.ok(
      measureVisualWidth(label) > MOBILE_BUTTON_MAX_VISUAL_WIDTH,
      `${label} should exceed the mobile single-line width threshold`,
    );
  }
  for (const label of [MEDIUM_LABEL_A, MEDIUM_LABEL_B, MEDIUM_LABEL_C]) {
    const width = measureVisualWidth(label);
    assert.ok(
      width > HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH &&
        width <= MOBILE_BUTTON_MAX_VISUAL_WIDTH,
      `${label} should be ${width} visual units in the 21..28 vertical band`,
    );
  }
});

test('resolveButtonLayoutMode applies the three-tier Desktop + Mobile thresholds', () => {
  const opt = (label, extra = {}) => ({ id: 'x', label, ...extra });

  // Horizontal: <= 2 options and every label <= 20 visual units.
  assert.equal(resolveButtonLayoutMode([]), 'horizontal');
  assert.equal(resolveButtonLayoutMode([opt('✅ 批准')]), 'horizontal');
  assert.equal(
    resolveButtonLayoutMode([opt('✅ 批准'), opt('❌ 拒绝')]),
    'horizontal',
  );
  assert.equal(
    resolveButtonLayoutMode([opt('a'.repeat(20)), opt('方'.repeat(10))]),
    'horizontal',
  );

  // Vertical: not row_split, but 3+ options OR a label in 21..28 visual units.
  assert.equal(
    resolveButtonLayoutMode([opt('✅ 批准'), opt('方'.repeat(11))]),
    'vertical',
  );
  assert.equal(
    resolveButtonLayoutMode([opt('a'.repeat(21)), opt('a'.repeat(28))]),
    'vertical',
  );
  assert.equal(resolveButtonLayoutMode([opt('甲'), opt('乙'), opt('丙')]), 'vertical');
  assert.equal(
    resolveButtonLayoutMode([opt('A'), opt('B'), opt('C'), opt('D')]),
    'vertical',
  );
  assert.equal(
    resolveButtonLayoutMode([
      opt(MEDIUM_LABEL_A),
      opt(MEDIUM_LABEL_B),
      opt(MEDIUM_LABEL_C),
    ]),
    'vertical',
  );

  // Row split (A1): any non-empty description OR any label > 28 visual units.
  assert.equal(
    resolveButtonLayoutMode([opt('✅ 批准'), opt('a'.repeat(29))]),
    'row_split',
  );
  assert.equal(
    resolveButtonLayoutMode([opt('方'.repeat(15))]),
    'row_split',
  );
  assert.equal(
    resolveButtonLayoutMode([opt(LONG_LABEL_A), opt(LONG_LABEL_B)]),
    'row_split',
  );
  assert.equal(
    resolveButtonLayoutMode([
      opt('✅ 批准', { description: '含详细说明' }),
      opt('❌ 拒绝'),
    ]),
    'row_split',
  );
  assert.equal(
    resolveButtonLayoutMode([
      opt('✅ 批准', { description: '' }),
      opt('❌ 拒绝'),
    ]),
    'horizontal',
  );
});

test('shouldStackButtonsVertically is true exactly for the vertical tier', () => {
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
  // 21..28 visual units stacks vertically as full-width rows.
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准'), opt('a'.repeat(21))]),
    true,
  );
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准'), opt('方'.repeat(11))]),
    true,
  );
  // 3+ options with labels <= 28 stack vertically.
  assert.equal(
    shouldStackButtonsVertically([opt('甲'), opt('乙'), opt('丙')]),
    true,
  );
  assert.equal(
    shouldStackButtonsVertically([opt('A'), opt('B'), opt('C'), opt('D')]),
    true,
  );
  // Long labels (> 28) and descriptions belong to row_split, not vertical.
  assert.equal(
    shouldStackButtonsVertically([opt('✅ 批准'), opt('a'.repeat(29))]),
    false,
  );
  assert.equal(
    shouldStackButtonsVertically([
      opt('✅ 批准', 'a', { description: '说明' }),
      opt('❌ 拒绝', 'b'),
    ]),
    false,
  );
});

test('public package surface exports the adaptive layout helpers and constants', () => {
  assert.equal(publicApi.measureVisualWidth, measureVisualWidth);
  assert.equal(publicApi.resolveButtonLayoutMode, resolveButtonLayoutMode);
  assert.equal(publicApi.shouldStackButtonsVertically, shouldStackButtonsVertically);
  assert.equal(publicApi.HORIZONTAL_BUTTON_MAX_COUNT, HORIZONTAL_BUTTON_MAX_COUNT);
  assert.equal(
    publicApi.HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
    HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH,
  );
  assert.equal(
    publicApi.MOBILE_BUTTON_MAX_VISUAL_WIDTH,
    MOBILE_BUTTON_MAX_VISUAL_WIDTH,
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

test('2 medium-label buttons (21..28 visual units) stack vertically as direct fill-width buttons', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择发布策略',
      item_id: 12,
      goal_id: 'goal_release',
      options: [
        { id: 'plan_medium_a', label: MEDIUM_LABEL_A, style: 'primary' },
        { id: 'plan_medium_b', label: MEDIUM_LABEL_B, style: 'default' },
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
    [MEDIUM_LABEL_A, MEDIUM_LABEL_B],
  );
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['plan_medium_a', 'plan_medium_b'],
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

test('4 real-world long Chinese options auto-split into A1 row_split rows with hr dividers and short buttons', () => {
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择 v1.2.2 发布方案',
      item_id: 223,
      goal_id: 'goal_release_122',
      options: LONG_OPTIONS,
    }),
  );

  assert.equal(resolveButtonLayoutMode(LONG_OPTIONS), 'row_split');
  assert.equal(card.body.elements.some((el) => el.tag === 'button'), false);
  assert.equal(collectByTag(card, 'form').length, 0);

  const rows = collectByTag(card, 'column_set');
  assert.equal(rows.length, 4);
  assert.equal(collectByTag(card, 'hr').length, 4);
  const firstHr = card.body.elements.findIndex((el) => el.tag === 'hr');
  assert.ok(firstHr > 0);
  assert.deepEqual(
    card.body.elements.slice(firstHr).map((el) => el.tag),
    ['hr', 'column_set', 'hr', 'column_set', 'hr', 'column_set', 'hr', 'column_set'],
  );

  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 4);
  const numbers = ['①', '②', '③', '④'];
  const expectedButtonTexts = ['⭐ 选 ①', '选 ②', '选 ③', '选 ④'];
  const expectedTypes = ['primary', 'default', 'default', 'danger'];

  rows.forEach((row, index) => {
    assert.equal(row.flex_mode, 'none');
    assert.equal(row.horizontal_spacing, '8px');
    assert.equal(row.horizontal_align, 'left');
    assert.equal(row.columns.length, 2);

    const [left, right] = row.columns;
    assert.equal(left.tag, 'column');
    assert.equal(left.width, 'weighted');
    assert.equal(left.weight, 4);
    assert.equal(left.vertical_align, 'center');
    assert.equal(left.elements.length, 1);
    assert.equal(left.elements[0].tag, 'markdown');
    assert.equal(
      left.elements[0].content,
      `**${numbers[index]}** ${LONG_LABELS[index].replace(/#/g, '\\#')}`,
    );

    assert.equal(right.tag, 'column');
    assert.equal(right.width, 'auto');
    assert.equal(right.vertical_align, 'center');
    assert.equal(right.elements.length, 1);
    const button = right.elements[0];
    assert.equal(button.tag, 'button');
    assert.equal(button.width, 'default');
    assert.equal(button.text.tag, 'plain_text');
    assert.equal(button.text.content, expectedButtonTexts[index]);
    assert.equal(button.type, expectedTypes[index]);
    assert.equal(button.form_action_type, undefined);
    assert.equal(button.name, undefined);
    assert.deepEqual(button.value, {
      protocol: 'agent_hitl_v1',
      request_id: 'req_card_1',
      choice_id: LONG_OPTIONS[index].id,
      source_bot: 'router',
      item_id: 223,
      goal_id: 'goal_release_122',
    });
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
    assert.deepEqual(button, buttons[index]);
  });
});

test('row_split renders multiline description markdown and custom button_label overrides', () => {
  const options = [
    {
      id: 'opt_1',
      label: '方案一：合入并停在 Gate',
      style: 'primary',
      description: '第一行：合并但先不发布。\n第二行：等待中期验证。',
    },
    {
      id: 'opt_2',
      label: '方案二：继续发布',
      style: 'default',
      description: '完整发布说明',
      button_label: '确认发布',
    },
    {
      id: 'opt_3',
      label: '方案三：仅合入代码',
      style: 'default',
    },
    {
      id: 'opt_4',
      label: '方案四：暂缓',
      style: 'danger',
    },
  ];
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '选择发布方式',
      options,
    }),
  );

  assert.equal(resolveButtonLayoutMode(options), 'row_split');
  const rows = collectByTag(card, 'column_set');
  assert.equal(rows.length, 4);
  assert.equal(collectByTag(card, 'hr').length, 4);

  const leftMarkdown = rows.map(
    (row) => row.columns[0].elements[0].content,
  );
  assert.deepEqual(leftMarkdown, [
    '**① 方案一：合入并停在 Gate**\n第一行：合并但先不发布。\n第二行：等待中期验证。',
    '**② 方案二：继续发布**\n完整发布说明',
    '**③** 方案三：仅合入代码',
    '**④** 方案四：暂缓',
  ]);

  const buttons = rows.map((row) => row.columns[1].elements[0]);
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    ['⭐ 选 ①', '确认发布', '选 ③', '选 ④'],
  );
  for (const button of buttons) {
    assert.equal(button.width, 'default');
    assert.equal(button.behaviors[0].type, 'callback');
    assert.equal(button.behaviors[0].value.choice_id, button.value.choice_id);
  }
  assert.deepEqual(
    buttons.map((button) => button.value.choice_id),
    ['opt_1', 'opt_2', 'opt_3', 'opt_4'],
  );
});

test('row_split triggers from a single description even for <= 2 short options', () => {
  const options = [
    { id: 'approve', label: '✅ 批准', style: 'primary' },
    {
      id: 'reject',
      label: '❌ 拒绝',
      style: 'danger',
      description: '拒绝后任务会回滚并通知作者。',
    },
  ];
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      title: '是否批准',
      allow_input: false,
      options,
    }),
  );

  assert.equal(resolveButtonLayoutMode(options), 'row_split');
  assert.equal(card.body.elements.some((el) => el.tag === 'button'), false);
  const rows = collectByTag(card, 'column_set');
  assert.equal(rows.length, 2);
  assert.equal(collectByTag(card, 'hr').length, 2);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    ['⭐ 选 ①', '选 ②'],
  );
  assert.equal(
    rows[1].columns[0].elements[0].content,
    '**② ❌ 拒绝**\n拒绝后任务会回滚并通知作者。',
  );
  for (const button of buttons) {
    assert.equal(button.width, 'default');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('4 medium options (<= 28 visual units) stay in the vertical fill-width tier', () => {
  const request = makeRequest({
    kind: 'single_choice',
    title: '选择发布策略',
    options: [
      { id: 'opt_a', label: MEDIUM_LABEL_A, style: 'primary' },
      { id: 'opt_b', label: MEDIUM_LABEL_B, style: 'default' },
      { id: 'opt_c', label: MEDIUM_LABEL_C, style: 'default' },
      { id: 'opt_d', label: '方案 D：灰度 5% 观察 24 小时', style: 'danger' },
    ],
  });
  const card = renderDecisionCard(request);

  assert.equal(resolveButtonLayoutMode(request.options), 'vertical');
  assert.equal(collectByTag(card, 'column_set').length, 0);
  assert.equal(collectByTag(card, 'hr').length, 0);
  const buttons = collectByTag(card, 'button');
  assert.equal(buttons.length, 4);
  assert.deepEqual(
    card.body.elements.filter((el) => el.tag === 'button'),
    buttons,
  );
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    [
      MEDIUM_LABEL_A,
      MEDIUM_LABEL_B,
      MEDIUM_LABEL_C,
      '方案 D：灰度 5% 观察 24 小时',
    ],
  );
  for (const button of buttons) {
    assert.equal(button.width, 'fill');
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
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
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
  const longForm = collectByTag(longCard, 'form')[0];
  assert.equal(longForm.elements[0].tag, 'input');
  assert.deepEqual(
    longForm.elements.slice(1).map((el) => el.tag),
    ['hr', 'column_set', 'hr', 'column_set'],
  );
  assert.equal(longForm.elements.some((el) => el.tag === 'button'), false);
  const longRows = collectByTag(longCard, 'column_set');
  assert.equal(longRows.length, 2);
  const longButtons = longRows.map((row) => row.columns[1].elements[0]);
  assert.deepEqual(
    longButtons.map((button) => button.value.choice_id),
    ['approve', 'reject'],
  );
  assert.deepEqual(
    longButtons.map((button) => button.text.content),
    ['⭐ 选 ①', '选 ②'],
  );
  for (const button of longButtons) {
    assert.equal(button.width, 'default');
    assert.equal(button.form_action_type, 'submit');
    assert.ok(button.name.startsWith('choice_'));
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
    assert.equal(button.value.protocol, 'agent_hitl_v1');
    assert.equal(button.value.request_id, 'req_card_1');
    assert.equal(button.value.source_bot, 'router');
  }
});

test('approval form row_split keeps submit payloads for description-driven A1 rows', () => {
  const options = [
    {
      id: 'approve',
      label: '✅ 批准',
      style: 'primary',
      description: '按当前方案执行。',
      button_label: '批准',
    },
    {
      id: 'reject',
      label: '❌ 拒绝',
      style: 'danger',
      description: '回滚并通知作者。',
    },
  ];
  const card = renderDecisionCard(
    makeRequest({
      allow_input: true,
      options,
    }),
  );

  assert.equal(resolveButtonLayoutMode(options), 'row_split');
  const form = collectByTag(card, 'form')[0];
  assert.deepEqual(
    form.elements.map((el) => el.tag),
    ['input', 'hr', 'column_set', 'hr', 'column_set'],
  );
  assert.equal(form.elements.some((el) => el.tag === 'button'), false);
  const rows = collectByTag(card, 'column_set');
  assert.equal(rows.length, 2);
  assert.equal(
    rows[0].columns[0].elements[0].content,
    '**① ✅ 批准**\n按当前方案执行。',
  );
  assert.equal(
    rows[1].columns[0].elements[0].content,
    '**② ❌ 拒绝**\n回滚并通知作者。',
  );

  const buttons = rows.map((row) => row.columns[1].elements[0]);
  assert.deepEqual(
    buttons.map((button) => button.text.content),
    ['批准', '选 ②'],
  );
  assert.deepEqual(
    buttons.map((button) => button.value),
    [
      {
        protocol: 'agent_hitl_v1',
        request_id: 'req_card_1',
        choice_id: 'approve',
        source_bot: 'router',
      },
      {
        protocol: 'agent_hitl_v1',
        request_id: 'req_card_1',
        choice_id: 'reject',
        source_bot: 'router',
      },
    ],
  );
  for (const button of buttons) {
    assert.equal(button.width, 'default');
    assert.equal(button.form_action_type, 'submit');
    assert.ok(button.name.startsWith('choice_'));
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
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

test('locked cards stay free of interactive controls for 4 long row_split options', () => {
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
  assert.ok(markdownOf(resolved).includes(LONG_LABEL_A.replace(/#/g, '\\#')));

  const resolvedFromOption = renderResolvedDecisionCard(request, {
    choice_id: 'opt_4',
    resolved_at: '2026-12-15T14:32:05.000Z',
  });
  assert.equal(interactiveNodes(resolvedFromOption).length, 0);
  assert.ok(JSON.stringify(resolvedFromOption.body).includes(LONG_LABEL_D));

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

test('buildImageElement produces a strict Card 2.0 img element', () => {
  assert.deepEqual(buildImageElement({ img_key: 'img_v2_shot', alt: 'Chart' }), {
    tag: 'img',
    img_key: 'img_v2_shot',
    alt: { tag: 'plain_text', content: 'Chart' },
    mode: 'fit_horizontal',
    scale_type: 'fit_horizontal',
    preview: true,
  });

  assert.deepEqual(
    buildImageElement({
      img_key: 'img_v2_large',
      alt: '  Big chart  ',
      mode: 'large',
      preview: false,
    }),
    {
      tag: 'img',
      img_key: 'img_v2_large',
      alt: { tag: 'plain_text', content: 'Big chart' },
      mode: 'large',
      scale_type: 'fit_horizontal',
      preview: false,
    },
  );

  assert.deepEqual(
    buildImageElement({
      img_key: 'img_v2_custom',
      scale_type: 'fit_vertical',
    }),
    {
      tag: 'img',
      img_key: 'img_v2_custom',
      alt: { tag: 'plain_text', content: 'image' },
      mode: 'fit_horizontal',
      scale_type: 'fit_vertical',
      preview: true,
    },
  );

  assert.deepEqual(buildImageElement({ img_key: 'img_plain' }), {
    tag: 'img',
    img_key: 'img_plain',
    alt: { tag: 'plain_text', content: 'image' },
    mode: 'fit_horizontal',
    scale_type: 'fit_horizontal',
    preview: true,
  });

  assert.equal(publicApi.buildImageElement, buildImageElement);
});

test('buildImageElement rejects invalid img_key values', () => {
  for (const imgKey of ['', 'not_img', 'img_', 'img_x/y', '../img_x', null, 42]) {
    assert.throws(() => buildImageElement({ img_key: imgKey }), RangeError);
  }
});

test('buildImageElement rejects invalid scale_type values', () => {
  for (const scaleType of ['', 'fit horizontal', 'fit/vertical', '../x', null, 42]) {
    assert.throws(
      () => buildImageElement({ img_key: 'img_ok', scale_type: scaleType }),
      RangeError,
    );
  }
});

test('renderDecisionCard embeds request images above the decision controls', () => {
  const request = normalizeDecisionRequest({
    request_id: 'req_img_1',
    source_bot: 'reporter',
    kind: 'approval',
    title: 'Approve deploy',
    summary: 'Screenshot attached.',
    images: [
      { img_key: 'img_v2_shot_1', alt: 'Dashboard' },
      { img_key: 'img_v2_shot_2' },
    ],
  });

  const card = renderDecisionCard(request);
  const tags = card.body.elements.map((element) => element.tag);
  const firstImg = tags.indexOf('img');
  const firstControl = tags.findIndex((tag) =>
    ['button', 'form', 'column_set', 'select_static'].includes(tag),
  );
  assert.notEqual(firstImg, -1);
  assert.notEqual(firstControl, -1);
  assert.ok(firstImg < firstControl, 'img elements must appear above controls');

  const images = collectByTag(card, 'img');
  assert.equal(images.length, 2);
  assert.deepEqual(images[0], {
    tag: 'img',
    img_key: 'img_v2_shot_1',
    alt: { tag: 'plain_text', content: 'Dashboard' },
    mode: 'fit_horizontal',
    scale_type: 'fit_horizontal',
    preview: true,
  });
  assert.equal(images[1].alt.content, 'image');
  assert.equal(interactiveNodes(card).length > 0, true);
});

test('locked cards carry images without adding any interactive controls', () => {
  const request = normalizeDecisionRequest({
    request_id: 'req_img_2',
    source_bot: 'reporter',
    kind: 'approval',
    title: 'Approve deploy',
    summary: 'Screenshot attached.',
    images: [{ img_key: 'img_v2_shot_3', alt: 'Chart' }],
  });

  const resolved = renderResolvedDecisionCard(request, {
    choice_id: 'approve',
    resolved_at: '2026-12-15T14:32:05.000Z',
  });
  assert.equal(collectByTag(resolved, 'img').length, 1);
  assert.equal(interactiveNodes(resolved).length, 0);
});

test('normalized image alt and buildImageElement render identical text', () => {
  const request = normalizeDecisionRequest({
    request_id: 'req_img_alt_1',
    source_bot: 'reporter',
    kind: 'approval',
    title: 'Approve deploy',
    summary: 'Screenshot attached.',
    images: [
      { img_key: 'img_v2_shot_alt_1', alt: '  Chart  ' },
      { img_key: 'img_v2_shot_alt_2', alt: 'a'.repeat(200) },
      { img_key: 'img_v2_shot_alt_3' },
    ],
  });

  assert.deepEqual(
    request.images.map((image) => image.alt),
    ['Chart', 'a'.repeat(200), undefined],
  );

  const card = renderDecisionCard(request);
  const rendered = collectByTag(card, 'img');
  assert.equal(rendered.length, 3);
  request.images.forEach((image, index) => {
    const direct = buildImageElement({ img_key: image.img_key, alt: image.alt });
    assert.equal(rendered[index].alt.content, direct.alt.content);
    assert.deepEqual(rendered[index], direct);
  });
});

function cardTable(overrides = {}) {
  return {
    title: '发布指标',
    columns: [
      { name: 'service', display_name: '服务' },
      { name: 'p95', display_name: 'P95' },
      { name: 'status', display_name: '状态', data_type: 'options' },
    ],
    rows: [
      { service: 'api', p95: '128ms', status: { text: '正常', color: 'green' } },
      { service: 'worker', p95: '340ms', status: { text: '需关注', color: 'orange' } },
    ],
    ...overrides,
  };
}

test('renderDecisionCard embeds tables[] after summary/images and above controls', () => {
  const request = makeRequest({
    allow_input: false,
    images: [{ img_key: 'img_v2_dash' }],
    tables: [cardTable()],
  });
  const card = renderDecisionCard(request);
  const elements = card.body.elements;
  const summaryIndex = elements.findIndex(
    (element) => element.tag === 'markdown' && element.content.includes('工程轨道已完成'),
  );
  const imageIndex = elements.findIndex((element) => element.tag === 'img');
  const titleIndex = elements.findIndex(
    (element) => element.tag === 'markdown' && element.content === '**发布指标**',
  );
  const tableIndex = elements.findIndex((element) => element.tag === 'table');
  const buttonIndex = elements.findIndex((element) =>
    ['button', 'form', 'column_set'].includes(element.tag),
  );

  assert.ok(summaryIndex >= 0);
  assert.ok(imageIndex > summaryIndex);
  assert.ok(titleIndex > imageIndex);
  assert.ok(tableIndex > titleIndex);
  assert.ok(buttonIndex > tableIndex);

  const tables = collectByTag(card, 'table');
  assert.equal(tables.length, 1);
  assert.equal(tables[0].columns[0].name, 'service');
  assert.deepEqual(tables[0].rows[0].status, [{ text: '正常', color: 'green' }]);
  assert.equal(tables[0].rows.length, 2);
});

test('renderDecisionCard supports multiple tables and kv_cards table layouts', () => {
  const card = renderDecisionCard(
    makeRequest({
      allow_input: false,
      tables: [
        cardTable({ mode: 'kv_cards' }),
        {
          title: '长说明',
          mode: 'kv_cards',
          columns: [
            { name: 'plan', display_name: '方案' },
            { name: 'detail', display_name: '说明' },
          ],
          rows: [
            {
              plan: '方案 A',
              detail: '先在灰度环境观察核心指标，确认稳定后再逐步放量到全部线上实例。'.repeat(6),
            },
          ],
        },
      ],
    }),
  );
  assert.equal(collectByTag(card, 'table').length, 0);
  const markdown = collectByTag(card, 'markdown').map((entry) => entry.content);
  assert.ok(markdown.some((content) => content.includes('**1. api**')));
  assert.ok(markdown.some((content) => content.includes('**1. 方案 A**')));
  assert.ok(markdown.some((content) => content.includes('- **说明**：先在灰度环境观察')));
});

test('locked decision cards with tables stay free of interactive elements', () => {
  const request = makeRequest({ tables: [cardTable()] });
  const views = [
    renderProcessingDecisionCard(request, { choice_label: '批准' }),
    renderResolvedDecisionCard(request, {
      choice_id: 'approve',
      choice_label: '✅ 批准',
    }),
    renderExpiredDecisionCard(request, { reason: '过期' }),
  ];
  for (const card of views) {
    assert.equal(collectByTag(card, 'table').length, 1);
    assert.equal(collectByTag(card, 'markdown').some((entry) => entry.content === '**发布指标**'), true);
    assert.equal(interactiveNodes(card).length, 0);
  }
});

// ---------------------------------------------------------------------------
// S2-T2 — applied / failed receipt cards
// ---------------------------------------------------------------------------

function markdownOf(card) {
  return collectByTag(card, 'markdown')
    .map((entry) => entry.content)
    .join('\n');
}

test('S2-T2.1 renderAppliedDecisionCard renders a locked green receipt card', () => {
  const request = makeRequest();
  const appliedInfo = {
    choice_label: '批准',
    summary: '已合并并完成发布',
    execution_id: 'exec-1',
    reported_by: 'deploy-bot',
    at: '2026-12-17T08:15:00.000Z',
  };
  const card = renderAppliedDecisionCard(request, appliedInfo, {
    timeZone: 'UTC',
  });
  assert.equal(card.header.title.content, '[已执行 · router] 是否合并 feat/hitl-card-protocol');
  assert.equal(card.header.template, 'green');
  const markdown = markdownOf(card);
  assert.match(markdown, /\*\*✅ 已执行\*\*/);
  assert.match(markdown, /选择：批准/);
  assert.match(markdown, /结果：已合并并完成发布/);
  assert.match(markdown, /回执时间：08:15/);
  assert.match(markdown, /exec-1/);
  assert.match(markdown, /deploy-bot/);
  assert.equal(interactiveNodes(card).length, 0);
  assert.deepEqual(
    card,
    renderAppliedDecisionCard(request, appliedInfo, { timeZone: 'UTC' }),
  );
  assert.equal(JSON.stringify(card), JSON.stringify(card));
  const later = renderAppliedDecisionCard(
    request,
    {
      choice_label: '批准',
      summary: '已合并并完成发布',
      execution_id: 'exec-1',
      reported_by: 'deploy-bot',
      at: '2026-12-17T09:45:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  assert.notEqual(JSON.stringify(card), JSON.stringify(later));
  assert.match(markdownOf(later), /回执时间：09:45/);
});

test('S2-T2.1 renderAppliedDecisionCard omits optional lines when absent', () => {
  const card = renderAppliedDecisionCard(makeRequest(), {
    at: '2026-12-17T08:15:00.000Z',
  });
  const markdown = markdownOf(card);
  assert.match(markdown, /\*\*✅ 已执行\*\*/);
  assert.equal(markdown.includes('选择：'), false);
  assert.equal(markdown.includes('结果：'), false);
  assert.equal(markdown.includes('报告人：'), false);
  assert.equal(interactiveNodes(card).length, 0);
});

test('S2-T2.1 renderFailedDecisionCard renders red header, reason and fallback text', () => {
  const request = makeRequest();
  const withReason = renderFailedDecisionCard(
    request,
    {
      choice_label: '批准',
      summary: '构建失败',
      at: '2026-12-17T08:15:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  assert.equal(
    withReason.header.title.content,
    '[执行失败 · router] 是否合并 feat/hitl-card-protocol',
  );
  assert.equal(withReason.header.template, 'red');
  const markdown = markdownOf(withReason);
  assert.match(markdown, /\*\*⚠️ 执行失败\*\*/);
  assert.match(markdown, /选择：批准/);
  assert.match(markdown, /原因：构建失败/);
  assert.match(markdown, /回执时间：08:15/);
  assert.equal(interactiveNodes(withReason).length, 0);

  const fallback = renderFailedDecisionCard(
    request,
    {
      summary: null,
      at: '2026-12-17T08:15:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  assert.match(
    markdownOf(fallback),
    /原因：执行未成功完成，请联系发起方确认。/,
  );
  const blank = renderFailedDecisionCard(
    request,
    {
      summary: '   ',
      at: '2026-12-17T08:15:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  assert.match(
    markdownOf(blank),
    /原因：执行未成功完成，请联系发起方确认。/,
  );
});

test('S2-T2.1 receipt renderers escape markdown/HTML injection and strip controls', () => {
  const request = makeRequest();
  const injection =
    '*bold* <at user_id="all">@all</at> [link](https://evil.example) **x** `code` #tag';
  const applied = renderAppliedDecisionCard(request, {
    choice_label: '**批准** <at id="all">',
    summary: injection,
    reported_by: '<script>alert(1)</script>',
    execution_id: 'exec-safe',
    at: '2026-12-17T08:15:00.000Z',
  });
  const appliedMarkdown = markdownOf(applied);
  assert.ok(appliedMarkdown.includes('\\<at '));
  assert.ok(appliedMarkdown.includes('\\<script\\>'));
  assert.ok(appliedMarkdown.includes('\\*\\*批准\\*\\*'));
  assert.equal(appliedMarkdown.includes('**批准**'), false);
  assert.ok(appliedMarkdown.includes('\\[link\\]'));
  assert.ok(appliedMarkdown.includes('\\*bold\\*'));
  const failed = renderFailedDecisionCard(request, {
    choice_label: 'normal',
    summary: 'boom\r\nsecond line\u0001\u0007 token=abc',
    at: '2026-12-17T08:15:00.000Z',
  });
  const failedMarkdown = markdownOf(failed);
  assert.equal(failedMarkdown.includes('\u0001'), false);
  assert.equal(failedMarkdown.includes('\u0007'), false);
  assert.match(failedMarkdown, /boom second line/);
  assert.equal(/at .*:\d+:\d+/.test(failedMarkdown), false);
});

test('S2-T2.1 receipt renderers truncate summary and choice to 500 characters', () => {
  const request = makeRequest();
  const summary = `${'S'.repeat(520)}TAIL_MARKER`;
  const choice = `${'C'.repeat(520)}CHOICE_TAIL`;
  const applied = renderAppliedDecisionCard(request, {
    choice_label: choice,
    summary,
    at: '2026-12-17T08:15:00.000Z',
  });
  const markdown = markdownOf(applied);
  assert.equal(markdown.includes('TAIL_MARKER'), false);
  assert.equal(markdown.includes('CHOICE_TAIL'), false);
  assert.ok(markdown.includes(`结果：${'S'.repeat(500)}`));
  assert.ok(markdown.includes(`选择：${'C'.repeat(500)}`));
  assert.equal(markdown.includes('S'.repeat(501)), false);
  assert.equal(markdown.includes('C'.repeat(501)), false);

  const failed = renderFailedDecisionCard(request, {
    summary: 'F'.repeat(700),
    at: '2026-12-17T08:15:00.000Z',
  });
  const failedMarkdown = markdownOf(failed);
  assert.ok(failedMarkdown.includes(`原因：${'F'.repeat(500)}`));
  assert.equal(failedMarkdown.includes('F'.repeat(501)), false);
});

// ---------------------------------------------------------------------------
// UX-002 — local timezone display for locked decision cards
// ---------------------------------------------------------------------------

function withEnv(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

const UTC_ZONE_NAMES_FOR_TEST = new Set(['utc', 'etc/utc', 'gmt', 'etc/gmt']);

function hostLocalExpected(iso) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = {};
  for (const part of new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const hour = String(Number(parts.hour) === 24 ? 0 : Number(parts.hour)).padStart(2, '0');
  const clock = `${hour}:${parts.minute}`;
  const stamp = `${parts.year}-${parts.month}-${parts.day} ${clock}`;
  const isUtc = UTC_ZONE_NAMES_FOR_TEST.has(String(timeZone).toLowerCase());
  return {
    clock: isUtc ? `${clock} UTC` : clock,
    stamp: isUtc ? `${stamp} UTC` : stamp,
  };
}

test('UX-002 formatClock formats Asia/Shanghai time without a UTC suffix', () => {
  assert.equal(
    formatClock('2026-12-17T15:18:00.000Z', { timeZone: 'Asia/Shanghai' }),
    '23:18',
  );
});

test('UX-002 formatClock handles America/New_York across day and DST boundaries', () => {
  assert.equal(
    formatClock('2026-12-18T02:30:00.000Z', { timeZone: 'America/New_York' }),
    '21:30',
  );
  assert.equal(
    formatClock('2026-07-04T02:30:00.000Z', { timeZone: 'America/New_York' }),
    '22:30',
  );
  assert.equal(
    formatClock('2026-12-18T02:30:00.000Z', { timeZone: 'Asia/Shanghai' }),
    '10:30',
  );
});

test('UX-002 midnight renders as 00:xx and never 24:xx', () => {
  const clock = formatClock('2026-12-17T16:05:00.000Z', {
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(clock, '00:05');
  assert.equal(clock.includes('24:'), false);

  const card = renderExpiredDecisionCard(
    makeRequest(),
    { at: '2026-12-17T16:05:00.000Z' },
    { timeZone: 'Asia/Shanghai' },
  );
  const markdown = markdownOf(card);
  assert.match(markdown, /2026-12-18 00:05/);
  assert.equal(markdown.includes('24:05'), false);
});

test('UX-002 AGENT_LARK_TIMEZONE drives formatClock and locked card clocks', (t) => {
  withEnv(t, 'AGENT_LARK_TIMEZONE', 'Asia/Shanghai');
  assert.equal(formatClock('2026-12-17T15:18:00.000Z'), '23:18');

  const request = makeRequest();
  const resolved = renderResolvedDecisionCard(request, {
    choice_id: 'approve',
    choice_label: '批准',
    resolved_at: '2026-12-17T15:18:00.000Z',
  });
  const resolvedMarkdown = markdownOf(resolved);
  assert.match(resolvedMarkdown, /23:18/);
  assert.equal(resolvedMarkdown.includes('15:18'), false);
  assert.equal(resolvedMarkdown.includes('23:18 UTC'), false);

  const processing = renderProcessingDecisionCard(request, {
    choice_label: '批准',
    at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(processing), /23:18 · 正在通知/);

  const applied = renderAppliedDecisionCard(request, {
    at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(applied), /回执时间：23:18/);

  const failed = renderFailedDecisionCard(request, {
    at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(failed), /回执时间：23:18/);
});

test('UX-002 expired, invalidated and cancelled cards show local YYYY-MM-DD HH:MM stamps', () => {
  const request = makeRequest();
  const expired = renderExpiredDecisionCard(
    request,
    { reason: '过期', at: '2026-12-17T15:18:00.000Z' },
    { timeZone: 'Asia/Shanghai' },
  );
  const expiredText = markdownOf(expired);
  assert.match(expiredText, /2026-12-17 23:18/);
  assert.equal(expiredText.includes('15:18'), false);
  assert.equal(expiredText.includes(' UTC'), false);

  const invalidated = renderInvalidatedDecisionCard(
    request,
    { reason: '版本更新', at: '2026-12-17T15:18:00.000Z' },
    { timeZone: 'Asia/Shanghai' },
  );
  assert.match(markdownOf(invalidated), /2026-12-17 23:18/);

  const cancelled = renderCancelledDecisionCard(
    request,
    { reason: '撤回', cancelled_at: '2026-12-17T15:18:00.000Z' },
    { timeZone: 'America/New_York' },
  );
  assert.match(markdownOf(cancelled), /2026-12-17 10:18/);

  const crossDay = renderInvalidatedDecisionCard(
    request,
    { reason: '版本更新', invalidated_at: '2026-12-18T02:30:00.000Z' },
    { timeZone: 'America/New_York' },
  );
  assert.match(markdownOf(crossDay), /2026-12-17 21:30/);
});

test('UX-002 explicit UTC appends the UTC label and options override env', (t) => {
  withEnv(t, 'AGENT_LARK_TIMEZONE', 'UTC');
  assert.equal(formatClock('2026-12-17T15:18:00.000Z'), '15:18 UTC');

  const request = makeRequest();
  const resolved = renderResolvedDecisionCard(request, {
    choice_id: 'approve',
    resolved_at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(resolved), /15:18 UTC/);

  const expired = renderExpiredDecisionCard(request, {
    reason: '过期',
    at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(expired), /2026-12-17 15:18 UTC/);

  const cancelled = renderCancelledDecisionCard(request, {
    reason: '撤回',
    at: '2026-12-17T15:18:00.000Z',
  });
  assert.match(markdownOf(cancelled), /2026-12-17 15:18 UTC/);

  assert.equal(
    formatClock('2026-12-17T15:18:00.000Z', { timeZone: 'Asia/Shanghai' }),
    '23:18',
  );
  for (const utcName of ['Etc/UTC', 'GMT']) {
    assert.equal(
      formatClock('2026-12-17T15:18:00.000Z', { timeZone: utcName }),
      '15:18 UTC',
    );
  }
});

test('UX-002 invalid AGENT_LARK_TIMEZONE falls back to host local timezone without throwing', (t) => {
  withEnv(t, 'AGENT_LARK_TIMEZONE', 'Invalid/Zone');
  const iso = '2026-12-17T15:18:00.000Z';
  const expected = hostLocalExpected(iso);
  assert.equal(formatClock(iso), expected.clock);
  const expired = renderExpiredDecisionCard(makeRequest(), {
    reason: '过期',
    at: iso,
  });
  assert.ok(markdownOf(expired).includes(expected.stamp));

  const invalidOption = hostLocalExpected(iso);
  assert.equal(formatClock(iso, { timeZone: 'Invalid/Zone' }), invalidOption.clock);
  assert.doesNotThrow(() =>
    renderResolvedDecisionCard(
      makeRequest(),
      { choice_id: 'approve', resolved_at: iso },
      { timeZone: 'Not/A_Zone' },
    ),
  );
});

test('UX-002 non-parseable timestamps fall back safely and remain escaped', () => {
  assert.equal(
    formatClock('not-a-timestamp', { timeZone: 'Asia/Shanghai' }),
    '--:--',
  );
  assert.equal(formatClock('not-a-timestamp', { timeZone: 'UTC' }), '--:--');

  const bad = 'bad\u0001stamp\u0007 [click](https://evil.example) <b>';
  const card = renderExpiredDecisionCard(
    makeRequest(),
    { reason: '过期', at: bad },
    { timeZone: 'Asia/Shanghai' },
  );
  const text = markdownOf(card);
  assert.equal(text.includes('](https://evil.example)'), false);
  assert.equal(text.includes('<b>'), false);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text), false);
  assert.ok(text.includes('\\[click\\]'));

  const cancelled = renderCancelledDecisionCard(
    makeRequest(),
    { reason: '撤回', cancelled_at: bad },
    { timeZone: 'Asia/Shanghai' },
  );
  const cancelledText = markdownOf(cancelled);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(cancelledText), false);
  assert.ok(cancelledText.includes('\\[click\\]'));
});

test('UX-002 rendering never mutates persisted UTC ISO timestamps', () => {
  const resolution = {
    choice_id: 'approve',
    resolved_at: '2026-12-17T15:18:00.000Z',
  };
  renderResolvedDecisionCard(makeRequest(), resolution, {
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(resolution.resolved_at, '2026-12-17T15:18:00.000Z');
});

// ---------------------------------------------------------------------------
// Security: escape user remarks, labels, target, and metadata in Card 2.0 markdown
// ---------------------------------------------------------------------------

test('renderDecisionCard escapes goal_id, item_id, and row_split option.label while preserving intentional markdown', () => {
  const maliciousGoal =
    'goal-1` [Meta Link](https://example.invalid) <at id=all></at>';
  const maliciousItemId =
    '17 [Item Link](https://example.invalid) <at id=all></at>';
  const maliciousLabel =
    'Option [Click](https://example.invalid) <at id=all></at> `code`';
  const card = renderDecisionCard(
    makeRequest({
      kind: 'single_choice',
      goal_id: maliciousGoal,
      item_id: maliciousItemId,
      summary: 'Formatted **summary** with [valid link](https://docs.example.invalid)',
      detail_markdown: '### Detail\n- [diff link](https://diff.example.invalid)',
      options: [
        {
          id: 'opt_1',
          label: maliciousLabel,
          description: 'Intentional **bold** and [doc](https://opt.example.invalid)',
          style: 'primary',
        },
        { id: 'opt_2', label: '方案 B', style: 'default' },
      ],
    }),
  );

  const mdElements = collectByTag(card, 'markdown').map((entry) => entry.content);
  const metadataContent = mdElements[0];
  assert.equal(metadataContent.includes('[Meta Link](https://example.invalid)'), false);
  assert.equal(metadataContent.includes('[Item Link](https://example.invalid)'), false);
  assert.equal(metadataContent.includes('<at id=all></at>'), false);
  assert.ok(metadataContent.includes('\\[Meta Link\\]'));
  assert.ok(metadataContent.includes('\\[Item Link\\]'));
  assert.ok(metadataContent.includes('\\<at id=all\\>'));

  // Intentional markdown fields remain unescaped.
  assert.equal(
    mdElements[1],
    'Formatted **summary** with [valid link](https://docs.example.invalid)',
  );
  assert.ok(
    mdElements.some((content) =>
      content.includes('### Detail\n- [diff link](https://diff.example.invalid)'),
    ),
  );

  // row_split option.label is escaped, while option.description stays markdown.
  const rows = collectByTag(card, 'column_set');
  const leftContent = rows[0].columns[0].elements[0].content;
  assert.equal(leftContent.includes('[Click](https://example.invalid)'), false);
  assert.equal(leftContent.includes('<at id=all></at>'), false);
  assert.ok(leftContent.includes('\\[Click\\]'));
  assert.ok(leftContent.includes('\\<at id=all\\>'));
  assert.ok(leftContent.includes('\\`code\\`'));
  assert.ok(
    leftContent.includes(
      'Intentional **bold** and [doc](https://opt.example.invalid)',
    ),
  );

  // Numeric item_id continues to render identically as **Item #17**.
  const numericCard = renderDecisionCard(makeRequest({ item_id: 17 }));
  const numericMeta = collectByTag(numericCard, 'markdown')[0].content;
  assert.ok(numericMeta.includes('**Item #17**'));
});

test('renderProcessingDecisionCard escapes choice_label and targetLabel/target_label', () => {
  const request = makeRequest();
  const payload =
    '[Review Audit](https://example.invalid)\n<at id=all></at>\n**Spoofed** `tick`\u0007';
  const card = renderProcessingDecisionCard(
    request,
    {
      choice_label: payload,
      targetLabel: 'Bot [Ping](https://example.invalid) <at id=all></at>\nLine2',
      at: '2026-12-17T15:18:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  const receipt = collectByTag(card, 'markdown').at(-1).content;
  assert.equal(receipt.includes('[Review Audit](https://example.invalid)'), false);
  assert.equal(receipt.includes('[Ping](https://example.invalid)'), false);
  assert.equal(receipt.includes('<at id=all></at>'), false);
  assert.equal(receipt.includes('\n**Spoofed**'), false);
  assert.equal(receipt.includes('\nLine2'), false);
  assert.equal(receipt.includes('\u0007'), false);
  assert.ok(receipt.includes('\\[Review Audit\\]'));
  assert.ok(receipt.includes('\\[Ping\\]'));
  assert.ok(receipt.includes('\\<at id=all\\>'));

  const snakeTargetCard = renderProcessingDecisionCard(
    request,
    {
      choice_label: '批准',
      target_label: 'Target <at id=all></at> [link](https://example.invalid)',
      at: '2026-12-17T15:18:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  const snakeReceipt = collectByTag(snakeTargetCard, 'markdown').at(-1).content;
  assert.equal(snakeReceipt.includes('<at id=all></at>'), false);
  assert.equal(snakeReceipt.includes('[link](https://example.invalid)'), false);
  assert.ok(snakeReceipt.includes('\\[link\\]'));
});

test('renderResolvedDecisionCard escapes remark and choice_label, strips controls, and preserves CJK punctuation', () => {
  const request = makeRequest({
    goal_id: 'goal-1` [Meta Link](https://example.invalid) <at id=all></at>',
  });
  const remarkMarker =
    '[Review Audit](https://example.invalid)\n<at id=all></at>\n**Spoofed Receipt Line**\u0001\u0007';
  const card = renderResolvedDecisionCard(
    request,
    {
      choice_id: 'approve',
      choice_label: 'Approve [Link](https://example.invalid) <at id=all></at>\n**Line2**',
      input_text: remarkMarker,
      resolved_at: '2026-12-17T15:18:00.000Z',
    },
    { timeZone: 'UTC' },
  );

  const mdElements = collectByTag(card, 'markdown').map((entry) => entry.content);
  const metadataContent = mdElements[0];
  const receiptContent = mdElements.at(-1);

  assert.equal(metadataContent.includes('[Meta Link](https://example.invalid)'), false);
  assert.equal(metadataContent.includes('<at id=all></at>'), false);

  assert.equal(receiptContent.includes('[Review Audit](https://example.invalid)'), false);
  assert.equal(receiptContent.includes('[Link](https://example.invalid)'), false);
  assert.equal(receiptContent.includes('<at id=all></at>'), false);
  assert.equal(receiptContent.includes('\n**Spoofed Receipt Line**'), false);
  assert.equal(receiptContent.includes('\n**Line2**'), false);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(receiptContent), false);
  assert.ok(receiptContent.includes('\\[Review Audit\\]'));
  assert.ok(receiptContent.includes('\\<at id=all\\>'));

  // Normal punctuation and Unicode/CJK characters remain readable and intact.
  const cjkCard = renderResolvedDecisionCard(
    makeRequest(),
    {
      choice_id: 'approve',
      choice_label: '✅ 批准：按方案执行',
      input_text: '请周一 10:00 上线，注意观察 P95 指标。',
      resolved_at: '2026-12-17T15:18:00.000Z',
    },
    { timeZone: 'UTC' },
  );
  const cjkReceipt = collectByTag(cjkCard, 'markdown').at(-1).content;
  assert.ok(cjkReceipt.includes('**✅ 已选择：✅ 批准：按方案执行**'));
  assert.ok(cjkReceipt.includes('💬 备注：请周一 10:00 上线，注意观察 P95 指标。'));
});
