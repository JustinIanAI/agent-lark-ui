import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { main } from '../src/decision-send.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-send-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRequest(dir, overrides = {}) {
  const request = {
    request_id: 'req_cli_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'CLI send test',
    summary: 'Send this decision card.',
    ...overrides,
  };
  const file = path.join(dir, 'request.json');
  fs.writeFileSync(file, JSON.stringify(request), 'utf8');
  return { file, request };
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

test('dry-run prints the Card 2.0 JSON without loading credentials or calling Feishu', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const io = captureIo();
  const code = await main(
    ['--request', file, '--dry-run', '--json'],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.equal(result.request_id, 'req_cli_1');
  assert.equal(result.card_schema, '2.0');
  assert.equal(result.card.schema, '2.0');
  assert.equal(result.card.header.template, 'orange');
});

test('send creates an interactive Card 2.0 message and registers the request', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const calls = [];
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.push(args);
          return { code: 0, data: { message_id: 'om_sent_1' } };
        },
      },
    },
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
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
      now: () => new Date('2026-12-15T14:00:00.000Z'),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.deepEqual(result, {
    ok: true,
    request_id: 'req_cli_1',
    message_id: 'om_sent_1',
    card_schema: '2.0',
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { receive_id_type: 'chat_id' });
  assert.equal(calls[0].data.receive_id, 'oc_test_chat');
  assert.equal(calls[0].data.msg_type, 'interactive');
  const content = JSON.parse(calls[0].data.content);
  assert.equal(content.schema, '2.0');
  assert.equal(content.header.template, 'orange');
  assert.equal(content.header.title.content, '[待决策 · router] CLI send test');

  const store = new HitlRequestStore({ filePath: storeFile });
  const record = store.get('req_cli_1');
  assert.equal(record.message_id, 'om_sent_1');
  assert.equal(record.chat_id, 'oc_test_chat');
  assert.equal(record.status, 'pending');
});

test('an invalid DecisionRequest exits 2 without calling Feishu', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir, { kind: 'vote' });
  const io = captureIo();
  const code = await main(
    ['--request', file, '--chat-id', 'oc_test_chat', '--json'],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 2);
  assert.match(io.err, /kind|INVALID/i);
});

test('Feishu API rejection exits 1 and does not register the request', async (t) => {
  const dir = tmpDir(t);
  const { file } = writeRequest(dir);
  const storeFile = path.join(dir, 'store.json');
  const io = captureIo();
  const code = await main(
    [
      '--request',
      file,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storeFile,
      '--json',
    ],
    {
      env: { FEISHU_APP_ID: 'cli_test', FEISHU_APP_SECRET: 'secret_test' },
      client: {
        im: {
          message: {
            create: async () => ({ code: 99991663, msg: 'invalid receive_id' }),
          },
        },
      },
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  assert.equal(code, 1);
  assert.match(io.err, /99991663/);
  assert.equal(new HitlRequestStore({ filePath: storeFile }).get('req_cli_1'), null);
});
