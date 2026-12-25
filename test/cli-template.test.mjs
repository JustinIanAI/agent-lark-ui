import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from '../src/decision-send-cli.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { compilePrReviewInput } from '../src/templates/pr-review.mjs';
import { registerComposerAdapter } from '../src/ui-composer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    available_templates: [
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  });
});

test('--blocks-schema prints the 7-block catalog schema with no credentials', () => {
  const result = runCli(['--blocks-schema']);
  assert.equal(result.status, 0, result.stderr);
  const schema = JSON.parse(result.stdout);
  assert.equal(schema.type, 'array');
  assert.equal(schema.$defs.block.oneOf.length, 12);
  for (const type of [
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
    assert.deepEqual(button.behaviors, [{ type: 'callback', value: button.value }]);
  }
});

test('missing evidence prints MISSING_REQUIRED_EVIDENCE JSON and exits non-zero', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'incomplete.json');
  fs.writeFileSync(file, JSON.stringify({ request_id: 'req_partial', verdict_summary: 'LGTM' }), 'utf8');
  for (const extraArgs of [['--dry-run', '--json'], ['--dry-run']]) {
    const result = runCli(['--template', 'pr-review', '--request', file, ...extraArgs]);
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
    assert.deepEqual(button.behaviors, [{ type: 'callback', value: button.value }]);
  }

  const store = new HitlRequestStore({ filePath: storeFile });
  const record = store.get('req_pr_review_example_001');
  assert.ok(record);
  assert.equal(record.message_id, 'om_pr_1');
  assert.equal(record.status, 'pending');
});

test('--list-templates prints pretty sorted builtin descriptors without credentials', () => {
  for (const args of [['--list-templates'], ['--list-templates', '--json']]) {
    const result = runCli(args, {
      env: { LARK_APP_SECRET: 'list-secret-value', AGENT_WEBHOOK_URL: 'https://hook.test/secret' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes('list-secret-value'), false);
    assert.equal(result.stdout.includes('hook.test'), false);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(payload), ['ok', 'templates']);
    assert.equal(payload.ok, true);
    assert.deepEqual(
      payload.templates.map((entry) => entry.name),
      [
        'contract-change',
        'execution-blocked',
        'info-request',
        'pr-review',
        'release-approval',
        'resource-coordination',
        'risk-authorization',
        'tech-decision',
      ],
    );
    assert.deepEqual(
      payload.templates.map((entry) => entry.source),
      ['builtin', 'builtin', 'builtin', 'builtin', 'builtin', 'builtin', 'builtin', 'builtin'],
    );
    for (const entry of payload.templates) {
      assert.deepEqual(Object.keys(entry).sort(), ['description', 'name', 'source', 'version']);
      assert.equal(entry.version, '1.0');
      assert.equal(typeof entry.description, 'string');
    }
    assert.equal(result.stdout, `${JSON.stringify(payload, null, 2)}\n`);
  }
});

test('CLI rejects invalid --list-templates and --schema combinations', () => {
  const conflicts = [
    ['--list-templates', '--request', 'examples/pr-review-request.json'],
    ['--list-templates', '--template', 'pr-review'],
    ['--list-templates', '--schema'],
    ['--list-templates', '--blocks-schema'],
    ['--list-templates', '--invalidate', 'req_1'],
    ['--list-templates', '--cancel', 'req_1'],
    ['--list-templates', '--apply', 'req_1'],
    ['--list-templates', '--fail', 'req_1'],
    ['--list-templates', '--status', 'req_1'],
    ['--schema', '--blocks-schema', '--template', 'pr-review'],
    ['--template', 'pr-review', '--schema', '--request', 'examples/pr-review-request.json'],
  ];
  for (const args of conflicts) {
    const result = runCli(args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /agent-lark-send:/, args.join(' '));
  }
});

test('--template contract-change/tech-decision --schema matches runtime schema and scrub', () => {
  const secret = 'cli-schema-secret';
  for (const [name, getSchema] of /** @type {any[]} */ ([
    ['contract-change', () => JSON.parse(JSON.stringify(exampleSchema('contract-change')))],
    ['tech-decision', () => JSON.parse(JSON.stringify(exampleSchema('tech-decision')))],
  ])) {
    const result = runCli(['--template', name, '--schema'], {
      env: { LARK_APP_SECRET: secret, FEISHU_APP_SECRET: secret },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes(secret), false);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed, getSchema());
    assert.equal(parsed.template, name);
    assert.equal(parsed.schema_version, '1.0');
    assert.equal(result.stdout, `${JSON.stringify(parsed, null, 2)}\n`);
  }

  const unknown = runCli(['--template', 'ghost', '--schema'], {
    env: { LARK_APP_SECRET: 'schema-secret-token' },
  });
  assert.equal(unknown.status, 2);
  assert.deepEqual(JSON.parse(unknown.stdout), {
    ok: false,
    code: 'UNKNOWN_TEMPLATE',
    template: 'ghost',
    available_templates: [
      'contract-change',
      'execution-blocked',
      'info-request',
      'pr-review',
      'release-approval',
      'resource-coordination',
      'risk-authorization',
      'tech-decision',
    ],
  });
});

function exampleSchema(name) {
  // Deferred import keeps this helper synchronous inside test closures.
  const schemaPath = path.join(ROOT, 'skills', 'agent-lark-ui', 'references', `${name}.json`);
  return JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
}

test('--dry-run works for contract-change and tech-decision examples', () => {
  const expectations = /** @type {any[]} */ ([
    ['contract-change', 'req_contract_change_example_001', 'approve_contract'],
    ['tech-decision', 'req_tech_decision_example_001', 'approve_decision'],
  ]);
  for (const [name, requestId, firstOption] of expectations) {
    const result = runCli(['--template', name, '--request', `examples/${name}-request.json`, '--dry-run', '--json'], {
      env: { LARK_APP_SECRET: 'dryrun-secret-value' },
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.equal(result.stdout.includes('dryrun-secret-value'), false);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.template, name);
    assert.equal(parsed.request_id, requestId);
    assert.equal(parsed.card_schema, '2.0');
    assert.equal(parsed.card.schema, '2.0');
    assert.ok(parsed.blocks.some((b) => b.type === 'actions'));
    assert.equal(parsed.blocks[parsed.blocks.length - 1].type, 'actions');
    const request = parsed.blocks[parsed.blocks.length - 1].request;
    assert.equal(request.allow_input, false);
    assert.equal(request.options[0].id, firstOption);
  }
});

test('CLI new templates print MISSING_REQUIRED_EVIDENCE and exit non-zero', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'partial.json');
  fs.writeFileSync(file, JSON.stringify({ request_id: 'req_partial_scene' }), 'utf8');
  for (const name of ['contract-change', 'tech-decision']) {
    const result = runCli(['--template', name, '--request', file, '--dry-run', '--json']);
    assert.equal(result.status, 2, name);
    assert.match(result.stderr, /validation failed \(MISSING_REQUIRED_EVIDENCE\)/);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'MISSING_REQUIRED_EVIDENCE');
    assert.equal(parsed.template, name);
    assert.ok(parsed.missing.length > 0);
    for (const entry of parsed.missing) {
      assert.ok(entry.field);
      assert.ok(entry.why);
      assert.ok(entry.hint);
    }
  }

  const unknown = runCli(['--template', 'ghost', '--request', file, '--dry-run'], {
    env: { LARK_APP_SECRET: 'ghost-secret-value' },
  });
  assert.equal(unknown.status, 2);
  const payload = JSON.parse(unknown.stdout);
  assert.equal(payload.code, 'UNKNOWN_TEMPLATE');
  assert.deepEqual(payload.available_templates, [
    'contract-change',
    'execution-blocked',
    'info-request',
    'pr-review',
    'release-approval',
    'resource-coordination',
    'risk-authorization',
    'tech-decision',
  ]);
});

test('CLI template stdout/stderr sanitize active env secrets and controls', (t) => {
  const dir = tmpDir(t);
  const secret = 'cli-secret-value-123';
  const input = loadJsonFile('examples/contract-change-request.json');
  input.contract.title = `Contract ${secret} token=inline-token Bearer bearer-secret`;
  input.contract.url = 'https://user:pass@example.test/contract?token=abc#part';
  input.locked_decisions = `Accept ${secret} Bearer auth-token token=query-token`;
  input.evidence_markdown = `Evidence ${secret}\r\nline2`;
  const file = path.join(dir, 'secret.json');
  fs.writeFileSync(file, JSON.stringify(input), 'utf8');
  const result = runCli(['--template', 'contract-change', '--request', file, '--dry-run', '--json'], {
    env: {
      LARK_APP_SECRET: secret,
      AGENT_WEBHOOK_URL: 'https://open.feishu.cn/hook/secret-hook',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const text = `${result.stdout}\n${result.stderr}`;
  for (const forbidden of [
    secret,
    'inline-token',
    'bearer-secret',
    'auth-token',
    'query-token',
    'user:pass',
    'token=abc',
    'secret-hook',
  ]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
  assert.match(result.stdout, /\[REDACTED\]/);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);

  const unknownName = `ghost-${secret}`;
  const unknown = runCli(['--template', unknownName, '--schema'], {
    env: { LARK_APP_SECRET: secret },
  });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout.includes(secret), false);
  assert.equal(unknown.stderr.includes(secret), false);
  const unknownPayload = JSON.parse(unknown.stdout);
  assert.equal(unknownPayload.code, 'UNKNOWN_TEMPLATE');
  assert.match(unknownPayload.template, /REDACTED/);
});

function loadJsonFile(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), 'utf8'));
}

test('live template send sanitizes outbound card/request with config secret', async (t) => {
  const dir = tmpDir(t);
  const storeFile = path.join(dir, 'store.json');
  const input = loadJsonFile('examples/tech-decision-request.json');
  const secret = 'live-template-secret-777';
  input.decision.title = `Decision ${secret}`;
  input.problem_statement = `Problem Bearer bearer-secret token=abc ${secret}`;
  input.recommendation_rationale = `Why ${secret}`;
  const file = path.join(dir, 'input.json');
  fs.writeFileSync(file, JSON.stringify(input), 'utf8');

  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return { code: 0, data: { message_id: 'om_tech_1' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    ['--template', 'tech-decision', '--request', file, '--chat-id', 'oc_test_chat', '--store', storeFile, '--json'],
    {
      env: {
        LARK_APP_ID: 'cli_test',
        LARK_APP_SECRET: secret,
      },
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      now: () => new Date('2026-12-16T10:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const outward = `${io.out}\n${io.err}`;
  assert.equal(outward.includes(secret), false);
  assert.equal(outward.includes('bearer-secret'), false);
  assert.equal(outward.includes('token=abc'), false);
  assert.equal(calls.length, 1);
  const callText = JSON.stringify(calls[0]);
  assert.equal(callText.includes(secret), false);
  assert.equal(callText.includes('bearer-secret'), false);
  assert.equal(callText.includes('token=abc'), false);
  const content = JSON.parse(calls[0].data.content);
  assert.equal(content.schema, '2.0');
  assert.ok(content.header.title.content.includes('[REDACTED]'));
  const stored = JSON.stringify(new HitlRequestStore({ filePath: storeFile }).get('req_tech_decision_example_001'));
  assert.equal(stored.includes(secret), false);
  assert.equal(stored.includes('bearer-secret'), false);
  const parsed = JSON.parse(io.out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message_id, 'om_tech_1');
});

// ── Slice 2 (REQ-CU-011): composer CLI flags ──

test('CLI --layout-hint compact/executive/detailed thread into the compile context', () => {
  const expectations = {
    compact: ['summary', 'actions'],
    executive: ['summary', 'callout', 'collapsible', 'actions'],
    detailed: ['summary', 'callout', 'callout', 'table', 'callout', 'collapsible', 'actions'],
  };
  for (const [hint, types] of Object.entries(expectations)) {
    const result = runCli([
      '--template',
      'pr-review',
      '--request',
      'examples/pr-review-request.json',
      '--dry-run',
      '--json',
      '--layout-hint',
      hint,
    ]);
    assert.equal(result.status, 0, `${hint}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true, hint);
    assert.deepEqual(
      parsed.blocks.map((block) => block.type),
      types,
      `${hint} block sequence`,
    );
  }
});

test('CLI rejects an invalid --layout-hint fail-closed before Feishu', () => {
  const result = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
    '--layout-hint',
    'ultra',
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--layout-hint must be one of/);
});

test('CLI --capability-profile default is feishu_card_v2 and unknown fails closed', () => {
  const def = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
  ]);
  assert.equal(def.status, 0, def.stderr);

  const known = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
    '--capability-profile',
    'feishu_card_v2',
  ]);
  assert.equal(known.status, 0, known.stderr);
  assert.equal(JSON.parse(known.stdout).ok, true);

  const unknown = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
    '--capability-profile',
    'wechat_card_v1',
  ]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /--capability-profile "wechat_card_v1" is not a known profile/);
});

test('CLI --composer-timeout validates the budget and threads through dry-run', () => {
  const ok = runCli([
    '--template',
    'pr-review',
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
    '--composer-timeout',
    '500',
  ]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  for (const bad of ['abc', '-5', '1.5']) {
    const result = runCli([
      '--template',
      'pr-review',
      '--request',
      'examples/pr-review-request.json',
      '--dry-run',
      '--json',
      '--composer-timeout',
      bad,
    ]);
    assert.equal(result.status, 2, `--composer-timeout ${bad}`);
    assert.match(result.stderr, /--composer-timeout/);
  }
});

test('CLI composer flags require --template (no silent ignore)', () => {
  const result = runCli([
    '--request',
    'examples/pr-review-request.json',
    '--dry-run',
    '--json',
    '--layout-hint',
    'compact',
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--layout-hint requires --template/);
});

test('CLI public flag set is exactly the three composer flags (P1-2 lock)', () => {
  const usage = runCli(['--help']);
  assert.equal(usage.status, 0);
  assert.match(usage.stdout, /--layout-hint/);
  assert.match(usage.stdout, /--capability-profile/);
  assert.match(usage.stdout, /--composer-timeout/);
  assert.equal(usage.stdout.includes('--composer-adapter'), false, 'no adapter flag on the CLI');
});

test('P1-2 (R3): main() invokes a programmatically registered ComposerAdapter through the CLI async path', async () => {
  registerComposerAdapter({
    name: 'probe-r3-cli-adapter',
    compose: () => [{ type: 'summary', markdown: 'CLI-ADAPTER-MARKER' }],
  });
  const io = captureIo();
  const code = await main(
    [
      '--template',
      'pr-review',
      '--request',
      'examples/pr-review-request.json',
      '--dry-run',
      '--json',
      '--composer-timeout',
      '500',
    ],
    io,
  );
  assert.equal(code, 0, io.err);
  const parsed = JSON.parse(io.out);
  assert.equal(parsed.ok, true);
  assert.ok(
    JSON.stringify(parsed.card).includes('CLI-ADAPTER-MARKER'),
    'a programmatically registered adapter must run through the CLI/main async path',
  );
  assert.deepEqual(
    parsed.blocks.map((block) => block.type),
    ['summary'],
    'the adapter output replaces the core blocks on the CLI path',
  );
  assert.deepEqual(parsed.warnings ?? [], [], 'a valid adapter emits zero warnings');
});

test('P1-2 (R3): main() falls back to core with a warning when the registered adapter throws', async () => {
  // Runs in a fresh child process so the throw adapter is the FIRST (and only)
  // registration in that host — getHostRegisteredComposerAdapter resolves the
  // first registration deterministically, which is the documented host
  // contract (a host registers one adapter at startup).
  const script = `
    import { registerComposerAdapter } from './src/ui-composer.mjs';
    import { main } from './src/decision-send-cli.mjs';
    registerComposerAdapter({
      name: 'probe-r3-cli-throw',
      compose: () => { throw new Error('boom'); },
    });
    await main([
      '--template', 'pr-review',
      '--request', 'examples/pr-review-request.json',
      '--dry-run', '--json',
    ]);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  // main() writes exactly one JSON line on stdout — the LAST line is the
  // result object (the child has no other stdout traffic in this path).
  const lines = result.stdout.trim().split('\n');
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.ok, true);
  assert.deepEqual(
    payload.warnings ?? [],
    [{ code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'error', adapter: 'probe-r3-cli-throw' }],
    'the CLI path surfaces the adapter fallback warning',
  );
  assert.equal(
    JSON.stringify(payload.card).includes('CLI-ADAPTER-MARKER'),
    false,
    'the throwing adapter output never reaches the card',
  );
  assert.ok(
    payload.blocks.some((block) => block.type === 'actions'),
    'the core actions decision block survives the fallback',
  );
});
