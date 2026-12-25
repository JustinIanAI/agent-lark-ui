import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDecisionRequest, normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import { renderDecisionCard } from '../src/hitl-card.mjs';
import { listTemplates, getTemplate, compileTemplate } from '../src/templates/index.mjs';
import { validateExternalTemplateDefinition, buildExternalTemplate } from '../src/templates/external-template.mjs';
import { compilePrReviewInput } from '../src/index.mjs';

function request(overrides = {}) {
  return {
    request_id: 'req_recommended_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Recommended test',
    summary: 'Pick one.',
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

function externalDefinition(optionOverrides = {}) {
  const definition = {
    template_schema_version: '1.0',
    template: 'recommended-demo',
    version: '1.0',
    description: 'Recommended option demo.',
    kind: 'approval',
    title_template: 'Decision {{demo_title}}',
    summary_template: '{{demo_body}}',
    fields: [
      { name: 'demo_title', type: 'string', required: true, max_length: 100, single_line: true },
      { name: 'demo_body', type: 'string', required: true, max_length: 1000 },
    ],
    options: [
      { id: 'approve', label: '批准', style: 'default', recommended: true },
      { id: 'reject', label: '拒绝', style: 'danger' },
    ],
    blocks: [{ type: 'summary', markdown: '{{demo_body}}' }],
    minimal_example: {
      request_id: 'req_external_rec_1',
      source_bot: 'bot',
      demo_title: 'Demo',
      demo_body: 'Body text',
    },
    ...optionOverrides,
  };
  return definition;
}

test('REQ-W35-013: protocol validates recommended and keeps true only', () => {
  const normalized = normalizeDecisionRequest(
    request({
      options: [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B', style: 'danger', recommended: true },
        { id: 'c', label: 'C', recommended: false },
      ],
    }),
  );
  assert.equal(normalized.options[0].recommended, undefined);
  assert.equal(normalized.options[1].recommended, true);
  assert.equal(normalized.options[1].style, 'danger');
  assert.equal(normalized.options[2].recommended, undefined);
  assert.equal('recommended' in normalized.options[2], false);

  const bad = validateDecisionRequest(
    request({
      options: [
        { id: 'a', label: 'A', recommended: 'yes' },
        { id: 'b', label: 'B' },
      ],
    }),
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'INVALID_TYPE' && e.path === '$.options[0].recommended'));

  const badField = validateDecisionRequest(
    request({
      options: [
        { id: 'a', label: 'A', recommended: true, extra: 1 },
        { id: 'b', label: 'B' },
      ],
    }),
  );
  assert.equal(badField.ok, false);
  assert.ok(badField.errors.some((e) => e.code === 'UNKNOWN_FIELD'));
});

test('REQ-W35-013: all built-in option schemas and external templates accept recommended', () => {
  for (const name of listTemplates()) {
    const schema = getTemplate(name).getSchema();
    const props =
      schema.json_schema?.properties?.options?.items?.properties ??
      schema.schema?.properties?.options?.items?.properties;
    assert.equal(props?.recommended?.type, 'boolean', name);
  }

  const valid = validateExternalTemplateDefinition(externalDefinition());
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  const template = buildExternalTemplate(valid.definition);
  const compiled = template.compile({
    request_id: 'req_external_rec_2',
    source_bot: 'bot',
    demo_title: 'Demo',
    demo_body: 'Body text',
  });
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  assert.equal(compiled.request.options[0].recommended, true);
  assert.equal(compiled.request.options[0].style, 'default');
  const buttons = collectByTag(compiled.card.body.elements, 'button');
  assert.equal(buttons[0].type, 'primary');
  assert.equal(buttons[1].type, 'danger');

  // External payload stays forbidden even with recommended.
  const payloadRejected = validateExternalTemplateDefinition(
    externalDefinition({
      options: [
        { id: 'approve', label: 'Approved', recommended: true, payload: { x: 1 } },
        { id: 'reject', label: 'Rejected' },
      ],
    }),
  );
  assert.equal(payloadRejected.ok, false);

  const nonBoolean = validateExternalTemplateDefinition(
    externalDefinition({
      options: [
        { id: 'approve', label: 'Approved', recommended: 'yes' },
        { id: 'reject', label: 'Rejected' },
      ],
    }),
  );
  assert.equal(nonBoolean.ok, false);
});

test('REQ-W35-013: first recommended wins primary without reordering or mutation', () => {
  const req = request({
    options: [
      { id: 'a', label: '甲选项', style: 'default', recommended: true },
      { id: 'b', label: '乙选项', style: 'danger', recommended: true },
      { id: 'c', label: '丙选项', style: 'default' },
    ],
  });
  const snapshot = JSON.stringify(req);
  const card = renderDecisionCard(req);
  assert.equal(JSON.stringify(req), snapshot);

  const buttons = collectByTag(card.body.elements, 'button');
  assert.deepEqual(
    buttons.map((b) => b.text.content),
    ['甲选项', '乙选项', '丙选项'],
  );
  assert.deepEqual(
    buttons.map((b) => b.type),
    ['primary', 'danger', 'default'],
  );
  assert.deepEqual(
    buttons.map((b) => b.value.choice_id),
    ['a', 'b', 'c'],
  );

  // row_split: effective primary controls star copy and button type.
  const rowSplitReq = request({
    options: [
      { id: 'a', label: '不是推荐的选项', style: 'default' },
      { id: 'b', label: '推荐选项', style: 'default', recommended: true, description: '详细说明' },
    ],
  });
  const rowCard = renderDecisionCard(rowSplitReq);
  const rowButtons = collectByTag(rowCard.body.elements, 'button');
  assert.equal(rowButtons[0].type, 'default');
  assert.equal(rowButtons[0].text.content, '选 ①');
  assert.equal(rowButtons[1].type, 'primary');
  assert.equal(rowButtons[1].text.content, '⭐ 选 ②');
  assert.equal(rowButtons[1].value.choice_id, 'b');

  // Later flags ignored; no flag preserves legacy styles/order.
  const later = renderDecisionCard(
    request({
      options: [
        { id: 'a', label: '甲', style: 'danger' },
        { id: 'b', label: '乙', style: 'default', recommended: true },
      ],
    }),
  );
  assert.deepEqual(
    collectByTag(later.body.elements, 'button').map((b) => b.type),
    ['danger', 'primary'],
  );

  const legacy = renderDecisionCard(request());
  assert.deepEqual(
    collectByTag(legacy.body.elements, 'button').map((b) => b.type),
    ['primary', 'danger'],
  );
});

test('REQ-W35-012: allow_input parity across all built-in templates and external compile', () => {
  for (const name of listTemplates()) {
    const template = getTemplate(name);
    const example = template.getSchema().minimal_example;
    const omitted = template.compile(example);
    assert.equal(omitted.ok, true, name);
    assert.equal(omitted.request.allow_input, false, name);
    assert.equal(JSON.stringify(omitted.card.body.elements).includes('"tag":"form"'), false, name);

    const explicit = template.compile({ ...example, allow_input: true });
    assert.equal(explicit.ok, true, name);
    assert.equal(explicit.request.allow_input, true, name);
    assert.ok(JSON.stringify(explicit.card.body.elements).includes('"tag":"form"'), name);

    const invalid = template.compile({ ...example, allow_input: 'yes' });
    assert.equal(invalid.ok, false, name);
    assert.ok(
      invalid.errors.some((e) => e.code === 'INVALID_TYPE' && e.field === 'allow_input'),
      name,
    );
  }

  const valid = validateExternalTemplateDefinition(externalDefinition());
  const template = buildExternalTemplate(valid.definition);
  const externalBase = {
    request_id: 'req_external_allow_1',
    source_bot: 'bot',
    demo_title: 'Demo',
    demo_body: 'Body text',
  };
  const omitted = template.compile(externalBase);
  assert.equal(omitted.ok, true);
  assert.equal(omitted.request.allow_input, false);
  const explicit = template.compile({ ...externalBase, allow_input: true });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.request.allow_input, true);
  const invalid = template.compile({ ...externalBase, allow_input: 'yes' });
  assert.equal(invalid.ok, false);

  // Sanity: compileTemplate registry path preserves defaults too.
  const registryResult = compileTemplate('pr-review', getTemplate('pr-review').getSchema().minimal_example);
  assert.equal(registryResult.ok, true);
  assert.equal(registryResult.request.allow_input, false);
  assert.equal(compilePrReviewInput(getTemplate('pr-review').getSchema().minimal_example).request.allow_input, false);
});
