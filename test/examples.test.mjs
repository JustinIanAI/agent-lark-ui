import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { renderDecisionCard } from '../src/hitl-card.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';
import {
  compileContractChangeInput,
  compileExecutionBlockedInput,
  compileInfoRequestInput,
  compileReleaseApprovalInput,
  compileResourceCoordinationInput,
  compileRiskAuthorizationInput,
  compileTechDecisionInput,
} from '../src/index.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function loadExample(name) {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'),
  );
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

test('all shipped examples validate and render a Card 2.0', () => {
  const names = [
    'approval-request.json',
    'single-choice-request.json',
    'select-dropdown-request.json',
    'action-trigger-request.json',
    'long-options-row-split.json',
  ];
  for (const name of names) {
    const request = normalizeDecisionRequest(loadExample(name));
    const card = renderDecisionCard(request);
    assert.equal(card.schema, '2.0', name);
    assert.equal(card.header.template.length > 0, true, name);
    assert.ok(Array.isArray(card.body.elements), name);
  }
});

test('examples demonstrate every Card 2.0 control variant', () => {
  const approval = renderDecisionCard(
    normalizeDecisionRequest(loadExample('approval-request.json')),
  );
  assert.equal(collectByTag(approval, 'form').length, 0);
  assert.equal(collectByTag(approval, 'input').length, 0);
  assert.equal(collectByTag(approval, 'button').length, 2);
  assert.equal(collectByTag(approval, 'column_set').length, 1);
  for (const button of collectByTag(approval, 'button')) {
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
  const approvalWithForm = renderDecisionCard(
    normalizeDecisionRequest({
      ...loadExample('approval-request.json'),
      allow_input: true,
    }),
  );
  assert.equal(collectByTag(approvalWithForm, 'input').length, 1);
  assert.equal(collectByTag(approvalWithForm, 'form').length, 1);
  for (const button of collectByTag(approvalWithForm, 'button')) {
    assert.equal(button.form_action_type, 'submit');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }

  const choice = renderDecisionCard(
    normalizeDecisionRequest(loadExample('single-choice-request.json')),
  );
  assert.equal(collectByTag(choice, 'column_set').length, 0);
  const choiceButtons = collectByTag(choice, 'button');
  assert.equal(choiceButtons.length, 3);
  for (const button of choiceButtons) {
    assert.equal(button.width, 'fill');
  }
  assert.equal(
    choice.body.elements.filter((el) => el.tag === 'button').length,
    3,
  );

  const dropdown = renderDecisionCard(
    normalizeDecisionRequest(loadExample('select-dropdown-request.json')),
  );
  assert.equal(collectByTag(dropdown, 'select_static').length, 1);
  assert.equal(collectByTag(dropdown, 'button')[0].width, 'fill');

  const action = renderDecisionCard(
    normalizeDecisionRequest(loadExample('action-trigger-request.json')),
  );
  assert.equal(action.header.template, 'red');

  const rowSplit = renderDecisionCard(
    normalizeDecisionRequest(loadExample('long-options-row-split.json')),
  );
  assert.equal(rowSplit.body.elements.some((el) => el.tag === 'button'), false);
  const rows = collectByTag(rowSplit, 'column_set');
  assert.equal(rows.length, 4);
  assert.equal(collectByTag(rowSplit, 'hr').length, 4);
  for (const row of rows) {
    assert.equal(row.flex_mode, 'none');
    assert.equal(row.columns.length, 2);
    assert.equal(row.columns[0].width, 'weighted');
    assert.equal(row.columns[0].weight, 4);
    assert.equal(row.columns[0].elements[0].tag, 'markdown');
    assert.equal(row.columns[1].width, 'auto');
    assert.equal(row.columns[1].elements[0].tag, 'button');
    assert.equal(row.columns[1].elements[0].width, 'default');
  }
  const rowButtons = collectByTag(rowSplit, 'button');
  assert.deepEqual(
    rowButtons.map((button) => button.text.content),
    ['⭐ 选 ①', '选 ②', '选 ③', '选 ④'],
  );
  for (const button of rowButtons) {
    assert.equal(button.value.protocol, 'agent_hitl_v1');
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('agent-lark-send --dry-run --json works against the long-options-row-split example', () => {
  const bin = path.join(ROOT, 'bin', 'agent-lark-send.mjs');
  const result = spawnSync(
    process.execPath,
    [
      bin,
      '--request',
      'examples/long-options-row-split.json',
      '--dry-run',
      '--json',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.request_id, 'req_example_row_split_001');
  assert.equal(parsed.card_schema, '2.0');
  assert.equal(parsed.card.schema, '2.0');
  assert.equal(parsed.card.header.template, 'blue');
  assert.equal(
    parsed.card.body.elements.some((el) => el.tag === 'button'),
    false,
  );
  const rows = collectByTag(parsed.card, 'column_set');
  assert.equal(rows.length, 4);
  assert.equal(collectByTag(parsed.card, 'hr').length, 4);
  for (const row of rows) {
    assert.equal(row.flex_mode, 'none');
    assert.equal(row.columns[0].width, 'weighted');
    assert.equal(row.columns[0].weight, 4);
    assert.equal(row.columns[0].elements[0].tag, 'markdown');
    assert.equal(row.columns[1].width, 'auto');
    assert.equal(row.columns[1].elements[0].width, 'default');
  }
  assert.deepEqual(
    collectByTag(parsed.card, 'button').map((button) => button.text.content),
    ['⭐ 选 ①', '选 ②', '选 ③', '选 ④'],
  );
});

test('agent-lark-send --dry-run --json works against the single-choice example', () => {
  const bin = path.join(ROOT, 'bin', 'agent-lark-send.mjs');
  const result = spawnSync(
    process.execPath,
    [
      bin,
      '--request',
      'examples/single-choice-request.json',
      '--dry-run',
      '--json',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.request_id, 'req_example_choice_001');
  assert.equal(parsed.card_schema, '2.0');
  assert.equal(parsed.card.schema, '2.0');
  assert.equal(parsed.card.header.template, 'blue');
  assert.equal(parsed.card.body.elements.some((el) => el.tag === 'column_set'), false);
  const choiceButtons = parsed.card.body.elements.filter(
    (el) => el.tag === 'button',
  );
  assert.equal(choiceButtons.length, 3);
  for (const button of choiceButtons) {
    assert.equal(button.width, 'fill');
  }
});

test('scene template examples compile, render and show no secrets/controls', () => {
  for (const [name, compile] of [
    ['contract-change-request.json', compileContractChangeInput],
    ['tech-decision-request.json', compileTechDecisionInput],
    ['execution-blocked-request.json', compileExecutionBlockedInput],
    ['release-approval-request.json', compileReleaseApprovalInput],
    ['resource-coordination-request.json', compileResourceCoordinationInput],
    ['risk-authorization-request.json', compileRiskAuthorizationInput],
    ['info-request-request.json', compileInfoRequestInput],
  ]) {
    const filePath = path.join(ROOT, 'examples', name);
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(raw), false, name);
    assert.equal(/Bearer\s+[A-Za-z0-9._-]{4,}|token=[A-Za-z0-9._-]{4,}/i.test(raw), false, name);
    const input = loadExample(name);
    const compiled = compile(input);
    assert.equal(compiled.ok, true, name);
    assert.equal(compiled.template, name.replace('-request.json', ''));
    assert.equal(compiled.card.schema, '2.0', name);
    assert.ok(Array.isArray(compiled.blocks), name);
    assert.ok(Array.isArray(compiled.card.body.elements), name);
  }
});

test('agent-lark-send --dry-run --json works against scene template examples', () => {
  const bin = path.join(ROOT, 'bin', 'agent-lark-send.mjs');
  for (const [template, requestId] of [
    ['contract-change', 'req_contract_change_example_001'],
    ['tech-decision', 'req_tech_decision_example_001'],
    ['execution-blocked', 'req_execution_blocked_example_001'],
    ['release-approval', 'req_release_approval_example_001'],
    ['risk-authorization', 'req_risk_authorization_example_001'],
    ['resource-coordination', 'req_resource_coordination_example_001'],
    ['info-request', 'req_info_request_example_001'],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        bin,
        '--template',
        template,
        '--request',
        `examples/${template}-request.json`,
        '--dry-run',
        '--json',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `${template}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true, template);
    assert.equal(parsed.dry_run, true, template);
    assert.equal(parsed.template, template);
    assert.equal(parsed.request_id, requestId);
    assert.equal(parsed.card_schema, '2.0');
    assert.equal(parsed.card.schema, '2.0');
    assert.ok(Array.isArray(parsed.blocks));
    assert.ok(parsed.blocks.some((block) => block.type === 'actions'));
  }
});

test('CLI entrypoints expose --help with exit code 0', () => {
  for (const name of ['agent-lark-send.mjs', 'agent-lark-reply.mjs']) {
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, 'bin', name), '--help'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.match(result.stdout, /Usage:/);
  }
});
