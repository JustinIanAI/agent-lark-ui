import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  RECALL_USAGE,
  validateOutboundMessageId,
  recallOutboundMessage,
  parseRecallArgs,
  main as recallMain,
} from '../src/recall.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';
import { MCP_TOOLS } from '../src/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function tmpDir(t, prefix = 'agent-lark-recall-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    get text() {
      return out;
    },
  };
}

function snapshotDir(dir) {
  const entries = [];
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      entries.push(rel);
      if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
    }
  };
  walk(dir, '');
  return entries;
}

const ENV_CREDS = {
  LARK_APP_ID: 'cli_test_app',
  LARK_APP_SECRET: 'test_secret_value_1234567890',
};

async function runRecall(argv, io = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await recallMain(argv, { ...io, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

async function runUi(argv, io = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runAgentLarkUi(argv, { ...io, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/**
 * @param {(args?: any) => Promise<any>} [impl]
 */
function makeClient(impl = async () => ({ code: 0, msg: 'success' })) {
  const calls = [];
  const client = {
    im: {
      message: {
        delete: async (args) => {
          calls.push(args);
          return impl(args);
        },
        update: async () => {
          throw new Error('im.message.update must never be called');
        },
      },
    },
  };
  return { client, calls };
}

// ── Library contract ────────────────────────────────────────────────────────

test('recall: validateOutboundMessageId enforces non-empty trimmed <=256 without controls', () => {
  for (const valid of ['om_example', 'msg-1', 'a', 'x'.repeat(256), 'om_1 2']) {
    assert.equal(validateOutboundMessageId(valid), true, JSON.stringify(valid));
  }
  for (const invalid of [
    undefined,
    null,
    '',
    '   ',
    '\t\n',
    'x'.repeat(257),
    'om_x\n',
    'om_x\r',
    'om_x\u0000',
    'om_x\u007f',
    'om_x\u0080',
    123,
    {},
    ['om_x'],
  ]) {
    assert.equal(validateOutboundMessageId(invalid), false, JSON.stringify(invalid));
  }
});

test('recall: recallOutboundMessage calls im.message.delete once with path.message_id', async () => {
  const { client, calls } = makeClient();
  const result = await recallOutboundMessage({ client, messageId: 'om_example_001' });
  assert.deepEqual(result, { ok: true, message_id: 'om_example_001' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { path: { message_id: 'om_example_001' } });
});

test('recall: responses without a numeric code (or code 0) are success', async () => {
  for (const response of [{ code: 0, msg: 'ok' }, {}, undefined, { code: 'ok' }]) {
    const { client, calls } = makeClient(async () => response);
    const result = await recallOutboundMessage({ client, messageId: 'om_x' });
    assert.deepEqual(result, { ok: true, message_id: 'om_x' }, JSON.stringify(response));
    assert.equal(calls.length, 1);
  }
});

test('recall: nonzero response code returns flat sanitized FEISHU_API_ERROR', async () => {
  const { client, calls } = makeClient(async () => ({ code: 230002, msg: 'message not found' }));
  const result = await recallOutboundMessage({ client, messageId: 'om_x' });
  assert.equal(calls.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FEISHU_API_ERROR');
  assert.equal(/** @type {any} */ (result).message_id, undefined);
  assert.deepEqual(Object.keys(result).sort(), ['code', 'message', 'ok']);
  assert.match(result.message, /code=230002/);
  assert.match(result.message, /message not found/);
  assert.equal('error' in result, false);
});

test('recall: nonzero response msg scrubs secrets and Bearer before truncating', async () => {
  const secret = 'very_secret_response_value_9876543210';
  const cases = [
    {
      msg: 'auth failed Authorization: Bearer tenant_token_abc123',
      forbidden: ['tenant_token_abc123'],
    },
    {
      msg: `${'x'.repeat(185)}${secret}`,
      forbidden: [secret, secret.slice(0, 12)],
    },
    {
      msg: `app_error=${secret} rejected`,
      forbidden: [secret],
    },
  ];
  for (const { msg, forbidden } of cases) {
    const { client, calls } = makeClient(async () => ({ code: 230002, msg }));
    const result = await recallOutboundMessage({
      client,
      messageId: 'om_x',
      secrets: [secret],
    });
    assert.equal(calls.length, 1);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FEISHU_API_ERROR');
    assert.deepEqual(Object.keys(result).sort(), ['code', 'message', 'ok']);
    for (const needle of forbidden) {
      assert.equal(result.message.includes(needle), false, `response message leaked ${needle}`);
    }
    assert.equal(result.message.length <= 340, true);
    assert.match(result.message, /code=230002/);
  }
});

test('recall: thrown error is sanitized, never nests error fields or leaks secrets', async () => {
  const secret = 'very_secret_app_secret_value_987654321';
  const error = new Error(`Bearer ${secret} rejected`);
  /** @type {any} */ (error).config = { headers: { Authorization: `Bearer ${secret}` } };
  error.stack = `stack ${secret}`;
  const { client } = makeClient(async () => {
    throw error;
  });
  const result = await recallOutboundMessage({
    client,
    messageId: 'om_x',
    secrets: [secret],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FEISHU_API_ERROR');
  assert.deepEqual(Object.keys(result).sort(), ['code', 'message', 'ok']);
  assert.equal(result.message.includes(secret), false);
  assert.equal(/stack|config|Authorization/.test(result.message), false);
});

test('recall: multiple control characters are stripped on response and thrown paths', async () => {
  const esc = '\u001b';
  const controls = `${esc}[31m${esc}${esc}red\u0000\u009btext${esc}[0m`;
  const response = makeClient(async () => ({ code: 230002, msg: `bad ${controls}` }));
  const responseResult = await recallOutboundMessage({
    client: response.client,
    messageId: 'om_x',
  });
  assert.equal(responseResult.ok, false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(responseResult.message), false);
  assert.match(responseResult.message, /bad/);

  const thrown = makeClient(async () => {
    throw new Error(`boom ${controls}`);
  });
  const thrownResult = await recallOutboundMessage({
    client: thrown.client,
    messageId: 'om_x',
  });
  assert.equal(thrownResult.ok, false);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(thrownResult.message), false);
  assert.match(thrownResult.message, /boom/);
});

test('recall: missing SDK API and invalid ids fail closed without throwing', async () => {
  for (const client of [null, undefined, 42, {}, { im: {} }, { im: { message: {} } }]) {
    const result = await recallOutboundMessage({ client, messageId: 'om_x' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FEISHU_API_ERROR');
    assert.deepEqual(Object.keys(result).sort(), ['code', 'message', 'ok']);
  }
  const { client, calls } = makeClient();
  for (const bad of ['', '   ', 'om_x\n', 'x'.repeat(257), 7]) {
    const result = await recallOutboundMessage({ client, messageId: /** @type {any} */ (bad) });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_MESSAGE_ID');
  }
  assert.equal(calls.length, 0);
});

// ── Argument parsing / help ────────────────────────────────────────────────

test('recall: parseRecallArgs accepts flags, inline values and help', () => {
  assert.deepEqual(parseRecallArgs(['--message-id', 'om_x', '--json']).options, {
    messageId: 'om_x',
    json: true,
    envFile: undefined,
    help: false,
  });
  assert.deepEqual(parseRecallArgs(['--message-id=om_x', '--env-file=/tmp/a.env']).options, {
    messageId: 'om_x',
    json: false,
    envFile: '/tmp/a.env',
    help: false,
  });
  assert.equal(parseRecallArgs(['--help']).options.help, true);
  assert.equal(parseRecallArgs(['-h']).options.help, true);

  for (const argv of [
    [],
    ['--json'],
    ['--message-id'],
    ['--message-id='],
    ['--message-id', '--json'],
    ['--message-id', 'om_a', '--message-id', 'om_b'],
    ['--message-id', 'om_a', '--env-file', 'a', '--env-file', 'b'],
    ['--message-id', 'om_a', '--bogus'],
    ['--message-id', 'om_a', 'extra'],
    ['--message-id', 'om_a', '--dry-run'],
  ]) {
    const parsed = parseRecallArgs(argv);
    assert.ok(parsed.error, `expected error for ${JSON.stringify(argv)}`);
  }
});

test('recall: --help/-h prints usage and exits 0 without config or network', async () => {
  for (const flag of ['--help', '-h']) {
    const result = await runRecall([flag], { env: {}, cwd: path.join(ROOT, 'does-not-exist') });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    assert.ok(result.stdout.includes('agent-lark-ui recall'));
    for (const token of ['--message-id', '--json', '--env-file', '--help', 'im.message.delete']) {
      assert.ok(result.stdout.includes(token), token);
    }
    assert.equal(result.stdout, `${RECALL_USAGE}\n`);
  }
});

test('recall: agent-lark-ui help recall routes to the recall usage', async () => {
  const result = await runUi(['help', 'recall'], { env: {}, cwd: ROOT });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /agent-lark-ui recall --message-id/);
  const dispatched = await runUi(['recall', '--help'], { env: {}, cwd: ROOT });
  assert.equal(dispatched.code, 0);
  assert.equal(dispatched.stdout, `${RECALL_USAGE}\n`);
  const top = await runUi(['--help'], { env: {}, cwd: ROOT });
  assert.match(top.stdout, /\brecall\b/);
});

// ── CLI validation / config errors (exit 2, zero network/writes) ─────────────

test('recall: usage and invalid id errors exit 2 before any client/config work', async (t) => {
  const dir = tmpDir(t);
  let called = 0;
  const client = {
    im: {
      message: {
        delete: async () => {
          called += 1;
          return { code: 0 };
        },
      },
    },
  };
  const before = snapshotDir(dir);
  const cases = [
    [],
    ['--json'],
    ['--message-id'],
    ['--message-id='],
    ['--message-id', '   '],
    ['--message-id', 'om_x\n'],
    ['--message-id', 'om_x\u0000'],
    ['--message-id', 'x'.repeat(257)],
    ['--message-id', 'om_a', '--message-id', 'om_b'],
    ['--message-id', 'om_a', '--env-file', '/tmp/a', '--env-file', '/tmp/b'],
    ['--message-id', 'om_a', '--dry-run'],
    ['--message-id', 'om_a', '--bogus'],
    ['--message-id', 'om_a', 'extra'],
  ];
  for (const argv of cases) {
    const result = await runRecall(argv, {
      env: ENV_CREDS,
      cwd: dir,
      packageRoot: dir,
      client,
    });
    assert.equal(result.code, 2, JSON.stringify(argv));
    assert.equal(result.stdout, '', JSON.stringify(argv));
    assert.ok(result.stderr.length > 0, JSON.stringify(argv));
    assert.equal(result.stderr.includes(ENV_CREDS.LARK_APP_SECRET), false);
  }
  assert.equal(called, 0);
  assert.deepEqual(snapshotDir(dir), before);
});

test('recall: missing env file and missing credentials exit 2 before any client call', async (t) => {
  const dir = tmpDir(t);
  let called = 0;
  const client = {
    im: {
      message: {
        delete: async () => {
          called += 1;
          return { code: 0 };
        },
      },
    },
  };

  const missingFile = await runRecall(['--message-id', 'om_x', '--env-file', path.join(dir, 'missing.env')], {
    env: {},
    cwd: dir,
    packageRoot: dir,
    client,
  });
  assert.equal(missingFile.code, 2);
  assert.equal(missingFile.stdout, '');
  assert.match(missingFile.stderr, /Env file not found/);
  assert.equal(missingFile.stderr.trim().split('\n').length, 1);

  const missingCreds = await runRecall(['--message-id', 'om_x', '--json'], {
    env: {},
    cwd: dir,
    packageRoot: dir,
    client,
  });
  assert.equal(missingCreds.code, 2);
  assert.equal(missingCreds.stdout, '');
  assert.match(missingCreds.stderr, /Missing required environment variable: LARK_APP_ID/);
  assert.equal(missingCreds.stderr.trim().split('\n').length, 1);

  assert.equal(called, 0);
  assert.deepEqual(snapshotDir(dir), []);
});

// ── Live behavior with mock client ──────────────────────────────────────────

test('recall: live success prints {ok:true,message_id} JSON and exits 0 without touching store', async (t) => {
  const dir = tmpDir(t);
  const storeFile = path.join(dir, 'hitl-requests.json');
  fs.writeFileSync(storeFile, '{"sentinel":true}\n');
  const before = snapshotDir(dir);
  const { client, calls } = makeClient();

  const result = await runRecall(['--message-id', 'om_example_001', '--json'], {
    env: { ...ENV_CREDS, AGENT_HITL_STORE: storeFile },
    cwd: dir,
    packageRoot: dir,
    client,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, message_id: 'om_example_001' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { path: { message_id: 'om_example_001' } });
  assert.deepEqual(snapshotDir(dir), before);
  assert.equal(fs.readFileSync(storeFile, 'utf8'), '{"sentinel":true}\n');
});

test('recall: live success non-JSON prints one line to stdout and exits 0', async () => {
  const { client } = makeClient();
  const result = await runRecall(['--message-id', 'om_example_002'], {
    env: ENV_CREDS,
    cwd: ROOT,
    client,
  });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, 'recalled: om_example_002\n');
});

test('recall: Feishu rejection exits 1 with flat JSON (--json) or one sanitized stderr line', async () => {
  const { client } = makeClient(async () => ({ code: 230001, msg: 'recall window closed' }));

  const jsonResult = await runRecall(['--message-id', 'om_rej', '--json'], {
    env: ENV_CREDS,
    cwd: ROOT,
    client,
  });
  assert.equal(jsonResult.code, 1);
  assert.equal(jsonResult.stderr, '');
  const payload = JSON.parse(jsonResult.stdout);
  assert.deepEqual(Object.keys(payload).sort(), ['code', 'message', 'message_id', 'ok']);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'FEISHU_API_ERROR');
  assert.equal(payload.message_id, 'om_rej');
  assert.match(payload.message, /code=230001/);

  const textResult = await runRecall(['--message-id', 'om_rej'], {
    env: ENV_CREDS,
    cwd: ROOT,
    client,
  });
  assert.equal(textResult.code, 1);
  assert.equal(textResult.stdout, '');
  assert.equal(textResult.stderr.trim().split('\n').length, 1);
  assert.match(textResult.stderr, /agent-lark-ui recall: FEISHU_API_ERROR:/);
});

test('recall: thrown error and missing API never echo secrets or raw error fields', async () => {
  const secret = 'live_secret_value_should_never_echo_123';
  const error = new Error(`request failed with Authorization: Bearer ${secret}`);
  /** @type {any} */ (error).headers = { Authorization: `Bearer ${secret}` };
  /** @type {any} */ (error).response = { data: { app_secret: secret } };
  const { client } = makeClient(async () => {
    throw error;
  });

  const result = await runRecall(['--message-id', 'om_secret', '--json'], {
    env: { LARK_APP_ID: 'cli_secret_test', LARK_APP_SECRET: secret },
    cwd: ROOT,
    client,
  });
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.includes(secret), false);
  assert.equal(result.stderr.includes(secret), false);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), ['code', 'message', 'message_id', 'ok']);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'FEISHU_API_ERROR');

  const missingApi = await runRecall(['--message-id', 'om_missing_api', '--json'], {
    env: ENV_CREDS,
    cwd: ROOT,
    client: {},
  });
  assert.equal(missingApi.code, 1);
  assert.equal(JSON.parse(missingApi.stdout).ok, false);
  assert.equal(JSON.parse(missingApi.stdout).code, 'FEISHU_API_ERROR');
});

test('recall: explicit env file credentials work and secret never appears in output', async (t) => {
  const dir = tmpDir(t);
  const secret = 'file_secret_value_0987654321';
  const envFile = path.join(dir, 'test.env');
  fs.writeFileSync(envFile, `LARK_APP_ID=cli_file_app\nLARK_APP_SECRET=${secret}\n`);
  const { client, calls } = makeClient();

  const result = await runRecall(['--message-id', 'om_file', '--env-file', envFile, '--json'], {
    env: {},
    cwd: dir,
    packageRoot: dir,
    client,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.includes(secret), false);
  assert.equal(result.stderr.includes(secret), false);
  assert.equal(calls.length, 1);
});

test('recall: unified CLI forwards global --env-file to the recall subcommand', async (t) => {
  const dir = tmpDir(t);
  const envFile = path.join(dir, 'unified.env');
  fs.writeFileSync(envFile, 'LARK_APP_ID=cli_unified_app\nLARK_APP_SECRET=unified_secret_value_123\n');
  const { client, calls } = makeClient();

  const result = await runUi(['--env-file', envFile, 'recall', '--message-id', 'om_unified', '--json'], {
    env: {},
    cwd: dir,
    packageRoot: dir,
    client,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, message_id: 'om_unified' });
  assert.equal(calls.length, 1);

  const duplicate = await runUi(
    ['--env-file', envFile, 'recall', '--message-id', 'om_unified', '--env-file', envFile],
    { env: {}, cwd: dir, packageRoot: dir, client },
  );
  assert.equal(duplicate.code, 2);
  assert.equal(duplicate.stdout, '');
  assert.match(duplicate.stderr, /duplicate --env-file/);
});

test('recall: real agent-lark-ui bin runs recall --help without credentials or network', () => {
  const stdout = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'agent-lark-ui.mjs'), 'recall', '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  assert.equal(stdout, `${RECALL_USAGE}\n`);
});

test('recall: frozen surfaces stay unchanged (7 bins, 14 MCP tools, no new dependency)', () => {
  assert.equal(Object.keys(PKG.bin).length, 7);
  assert.equal('agent-lark-recall' in PKG.bin, false);
  assert.equal(MCP_TOOLS.length, 14);
  assert.deepEqual(PKG.dependencies, { '@larksuiteoapi/node-sdk': '^1.46.0' });
});

// ── Documentation & scope contract ──────────────────────────────────────────

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('docs: recall CLI, event, envs, one-step ACK and additive fields are documented', () => {
  const quickstart = readRepo('docs/QUICKSTART.md');
  const integrations = readRepo('docs/INTEGRATIONS.md');
  const onboarding = readRepo('docs/AGENT-ONBOARDING.md');
  const protocol = readRepo('docs/protocol.md');
  const envExample = readRepo('.env.example');
  const skill = readRepo('skills/agent-lark-ui/SKILL.md');

  for (const token of [
    'im.message.recalled_v1',
    'agent-lark-ui recall',
    '--ack-message-id',
    '--ack-lease-id',
    '--no-reaction',
    'AGENT_LARK_INBOUND_EARLY_FLUSH',
    'AGENT_LARK_INBOUND_APPEND_MERGE',
    'append_of',
    'delivery_intent',
    'recalled',
    'registerApp',
  ]) {
    assert.ok(quickstart.includes(token), `QUICKSTART.md missing ${token}`);
  }
  assert.match(quickstart, /one-way|downgrade/i);

  for (const token of [
    'im.message.recalled_v1',
    'agent-lark-ui recall',
    '--ack-message-id',
    'delivery_intent',
    'append_of',
    'recalled',
  ]) {
    assert.ok(integrations.includes(token), `INTEGRATIONS.md missing ${token}`);
  }

  for (const token of ['registerApp', 'addons', 'recalled', 'agent-lark-ui recall']) {
    assert.ok(onboarding.includes(token), `AGENT-ONBOARDING.md missing ${token}`);
  }
  assert.equal(/message id/i.test(onboarding), false, 'AGENT-ONBOARDING must avoid the bare phrase message id');
  assert.equal(/agent-lark-send --dry-run\b/.test(onboarding), false);

  for (const token of [
    'im.message.recalled_v1',
    'agent-lark-ui recall',
    'recalled',
    'append_of',
    'delivery_intent',
    'ack_message_id',
    'ack_lease_id',
    'INBOUND_ACK_FAILED',
  ]) {
    assert.ok(protocol.includes(token), `protocol.md missing ${token}`);
  }

  for (const token of ['AGENT_LARK_INBOUND_EARLY_FLUSH', 'AGENT_LARK_INBOUND_APPEND_MERGE']) {
    assert.ok(envExample.includes(token), `.env.example missing ${token}`);
  }

  for (const token of ['agent-lark-ui recall', 'recalled', 'delivery_intent', 'append_of', '--ack-message-id']) {
    assert.ok(skill.includes(token), `SKILL.md missing ${token}`);
  }
});

test('docs/scope: onboarding implementation stays excluded under research-only D2', () => {
  for (const rel of ['src/cli-onboard.mjs', 'src/qr.mjs', 'test/onboard.test.mjs', 'test/qr.test.mjs']) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must not exist`);
  }
  for (const rel of [
    'README.md',
    'docs/QUICKSTART.md',
    'docs/INTEGRATIONS.md',
    'docs/AGENT-ONBOARDING.md',
    'docs/protocol.md',
    'skills/agent-lark-ui/SKILL.md',
  ]) {
    const text = readRepo(rel);
    assert.equal(/agent-lark-ui\s+onboard\b/.test(text), false, `${rel} must not advertise onboard`);
    assert.equal(/--profile\s+(?:full|minimal)/.test(text), false, `${rel} must not advertise onboard profiles`);
  }
});

test('scope: no undocumented edit-event subscription or message update usage in src', () => {
  const srcFiles = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort()) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.name.endsWith('.mjs')) srcFiles.push(rel);
    }
  };
  walk(path.join(ROOT, 'src'));
  for (const rel of srcFiles) {
    const text = fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8');
    assert.equal(/im\.message\.updated_v1/.test(text), false, `${rel} must not subscribe to updated_v1`);
    assert.equal(/im\.message\.update\b/.test(text), false, `${rel} must not call im.message.update`);
  }
});
