import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from '../src/decision-send.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { compilePrReviewInput } from '../src/templates/pr-review.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BIN = path.join(ROOT, 'bin', 'agent-lark-send.mjs');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: options.env ?? {},
  });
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

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => (out += chunk) },
    stderr: { write: (chunk) => (err += chunk) },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-cli-template-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('--template pr-review --schema prints self-describing JSON with no credentials', () => {
  const result = runCli(['--template', 'pr-review', '--schema']);
  assert.equal(result.status, 0, result.stderr);
  const schema = JSON.parse(result.stdout);
  assert.equal(schema.template, 'pr-review');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(schema.json_schema.type, 'object');
  assert.ok(schema.minimal_example);
  const compiled = compilePrReviewInput(schema.minimal_example);
  assert.equal(compiled.ok, true);
});

test('--schema requires --template and unknown templates fail cleanly', () => {
  const missing = runCli(['--schema']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--schema requires --template/);

  const unknown = runCli(['--template', 'nope', '--schema']);
  assert.notEqual(unknown.status, 0);
  assert.deepEqual(JSON.parse(unknown.stdout), {
    ok: false,
    code: 'UNKNOWN_TEMPLATE',
    template: 'nope',
    available_templates: ['pr-review'],
  });
});

test('--blocks-schema prints the 7-block catalog schema with no credentials', () => {
  const result = runCli(['--blocks-schema']);
  assert.equal(result.status, 0, result.stderr);
  const schema = JSON.parse(result.stdout);
  assert.equal(schema.type, 'array');
  assert.equal(schema.$defs.block.oneOf.length, 7);
  for (const type of [
    'summary',
    'table',
    'callout',
    'collapsible',
    'image',
    'divider',
    'actions',
  ]) {
    assert.equal(schema.$defs[type].properties.type.const, type);
  }
});

test('--template pr-review --dry-run renders a Card 2.0 with blocks and no credentials', () => {
  const result = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
  ]);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.template, 'pr-review');
  assert.equal(parsed.request_id, 'req_pr_review_example_001');
  assert.equal(parsed.card_schema, '2.0');
  assert.ok(Array.isArray(parsed.blocks));
  assert.equal(parsed.card.schema, '2.0');
  assert.equal(parsed.card.header.template, 'green');
  assert.equal(collectByTag(parsed.card, 'form').length, 0);
  const buttons = collectByTag(parsed.card, 'button');
  assert.equal(buttons.length, 2);
  assert.deepEqual(
    buttons.map((button) => button.behaviors[0].value.choice_id),
    ['approve_merge', 'hold'],
  );
  for (const button of buttons) {
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }
});

test('missing evidence prints MISSING_REQUIRED_EVIDENCE JSON and exits non-zero', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'incomplete.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ request_id: 'req_partial', verdict_summary: 'LGTM' }),
    'utf8',
  );
  for (const extraArgs of [['--dry-run', '--json'], ['--dry-run']]) {
    const result = runCli([
      '--template',
      'pr-review',
      '--request',
      file,
      ...extraArgs,
    ]);
    assert.notEqual(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'MISSING_REQUIRED_EVIDENCE');
    assert.equal(parsed.template, 'pr-review');
    assert.ok(parsed.missing.length > 0);
    for (const entry of parsed.missing) {
      assert.ok(entry.field);
      assert.ok(entry.why);
      assert.ok(entry.hint);
    }
    const fields = parsed.missing.map((entry) => entry.field);
    assert.ok(fields.includes('source_bot'));
    assert.ok(fields.includes('pr'));
    assert.ok(fields.includes('ci_status'));
  }
});

test('live --template pr-review send uses the compiled card and registers the request', async (t) => {
  const dir = tmpDir(t);
  const storeFile = path.join(dir, 'store.json');
  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return { code: 0, data: { message_id: 'om_pr_1' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--template',
      'pr-review',
      '--request',
      'examples/pr-review-request.json',
      '--chat-id',
      'oc_test_chat',
      '--store',
      storeFile,
      '--json',
    ],
    {
      env: {
        FEISHU_APP_ID: 'cli_test',
        FEISHU_APP_SECRET: 'secret_test',
      },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => new Date('2026-12-16T10:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.request_id, 'req_pr_review_example_001');
  assert.equal(result.message_id, 'om_pr_1');

  assert.equal(calls.length, 1);
  const content = JSON.parse(calls[0].data.content);
  assert.equal(content.schema, '2.0');
  assert.equal(content.header.template, 'green');
  assert.equal(collectByTag(content, 'button').length, 2);
  for (const button of collectByTag(content, 'button')) {
    assert.deepEqual(button.behaviors, [
      { type: 'callback', value: button.value },
    ]);
  }

  const store = new HitlRequestStore({ filePath: storeFile });
  const record = store.get('req_pr_review_example_001');
  assert.ok(record);
  assert.equal(record.message_id, 'om_pr_1');
  assert.equal(record.status, 'pending');
});
