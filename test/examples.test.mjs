import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { renderDecisionCard } from '../src/hitl-card.mjs';
import { normalizeDecisionRequest } from '../src/hitl-protocol.mjs';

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
  assert.equal(collectByTag(approval, 'input').length, 1);
  assert.equal(collectByTag(approval, 'button').length, 2);
  assert.equal(collectByTag(approval, 'column_set').length, 1);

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
