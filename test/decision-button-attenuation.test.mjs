import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDecisionRequest, normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { renderDecisionCard, MOBILE_BUTTON_MAX_VISUAL_WIDTH, measureVisualWidth } from '../src/hitl-card.mjs';

function request(overrides = {}) {
  return {
    request_id: 'req_attenuation_1',
    source_bot: 'router',
    goal_id: 'goal_attenuation',
    item_id: 42,
    kind: 'single_choice',
    title: 'Attenuation test',
    summary: 'Pick a long option.',
    options: [
      {
        id: 'choice_alpha',
        label: '这是一个非常长的选项标签用于测试移动端按钮文案衰减',
        description: '完整说明保留在左侧正文列',
        button_label: 'a'.repeat(28),
      },
      {
        id: 'choice_beta',
        label: '另一个同样很长的选项标签用于测试非主按钮的衰减文案',
        description: '第二条完整说明',
        button_label: 'b'.repeat(29),
        style: 'primary',
      },
    ],
    ...overrides,
  };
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

function markdownContents(node) {
  return collectByTag(node, 'markdown').map((el) => el.content);
}

test('REQ-W35-014: threshold is 28 visual units (28 kept, 29 attenuated)', () => {
  assert.equal(MOBILE_BUTTON_MAX_VISUAL_WIDTH, 28);
  assert.equal(measureVisualWidth('a'.repeat(28)), 28);
  assert.equal(measureVisualWidth('a'.repeat(29)), 29);
  assert.equal(measureVisualWidth('中'.repeat(14)), 28);
  assert.equal(measureVisualWidth('中'.repeat(15)), 30);

  const req = request();
  const card = renderDecisionCard(req);
  const buttons = collectByTag(card.body.elements, 'button');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].text.content, 'a'.repeat(28));
  // Second button is primary (explicit style) -> starred fallback.
  assert.equal(buttons[1].text.content, '⭐ 选 ②');

  // Explicit recommended makes the first option effective primary even with style default.
  const recommendedReq = request({
    options: [
      {
        id: 'choice_alpha',
        label: '长标签一',
        description: '说明一',
        button_label: '超'.repeat(15),
        recommended: true,
      },
      {
        id: 'choice_beta',
        label: '长标签二',
        description: '说明二',
        button_label: 'b'.repeat(29),
      },
    ],
  });
  const recommendedButtons = collectByTag(renderDecisionCard(recommendedReq).body.elements, 'button');
  assert.equal(recommendedButtons[0].text.content, '⭐ 选 ①');
  assert.equal(recommendedButtons[0].type, 'primary');
  assert.equal(recommendedButtons[1].text.content, '选 ②');
  assert.equal(recommendedButtons[1].type, 'default');

  // Non-primary attenuation with 3rd/4th ordinals.
  const four = renderDecisionCard(
    request({
      options: [
        { id: 'a', label: 'A', description: '说明', button_label: 'c'.repeat(29) },
        { id: 'b', label: 'B', description: '说明', button_label: 'd'.repeat(29) },
        { id: 'c', label: 'C', description: '说明', button_label: 'e'.repeat(29) },
        { id: 'd', label: 'D', description: '说明', button_label: 'f'.repeat(29) },
      ],
    }),
  );
  const fourButtons = collectByTag(four.body.elements, 'button');
  assert.deepEqual(
    fourButtons.map((b) => b.text.content),
    ['选 ①', '选 ②', '选 ③', '选 ④'],
  );
});

test('REQ-W35-014: structured body keeps full label/description and callbacks stay intact', () => {
  const req = request();
  const card = renderDecisionCard(req);
  const markdowns = markdownContents(card.body.elements).join('\n');
  assert.match(markdowns, /这是一个非常长的选项标签用于测试移动端按钮文案衰减/);
  assert.match(markdowns, /完整说明保留在左侧正文列/);
  assert.match(markdowns, /另一个同样很长的选项标签用于测试非主按钮的衰减文案/);
  assert.match(markdowns, /第二条完整说明/);

  const buttons = collectByTag(card.body.elements, 'button');
  buttons.forEach((button, index) => {
    const id = index === 0 ? 'choice_alpha' : 'choice_beta';
    for (const value of [button.value, button.behaviors[0].value]) {
      assert.equal(value.protocol, 'agent_hitl_v1');
      assert.equal(value.request_id, 'req_attenuation_1');
      assert.equal(value.choice_id, id);
      assert.equal(value.source_bot, 'router');
      assert.equal(value.item_id, 42);
      assert.equal(value.goal_id, 'goal_attenuation');
    }
    assert.equal(button.behaviors[0].type, 'callback');
  });

  // Stored/outgoing request options remain untouched (full labels and button_label).
  const normalized = normalizeDecisionRequest(req);
  assert.equal(normalized.options[0].label, req.options[0].label);
  assert.equal(normalized.options[0].button_label, 'a'.repeat(28));
  assert.equal(normalized.options[1].button_label, 'b'.repeat(29));
  assert.equal(normalized.options[0].description, req.options[0].description);

  // Protocol validation remains <= 32 chars.
  const tooLong = validateDecisionRequest(
    request({
      options: [
        { id: 'a', label: 'A', button_label: 'x'.repeat(33) },
        { id: 'b', label: 'B' },
      ],
    }),
  );
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.errors.some((e) => e.code === 'INVALID_LENGTH' && /button_label/.test(e.path)));

  const blank = validateDecisionRequest(
    request({
      options: [
        { id: 'a', label: 'A', button_label: '   ' },
        { id: 'b', label: 'B' },
      ],
    }),
  );
  assert.equal(blank.ok, false);
});
