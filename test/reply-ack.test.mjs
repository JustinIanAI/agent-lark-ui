import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ackInboundMessages,
  createInboundInbox,
} from '../src/inbound-inbox.mjs';
import {
  REPLY_USAGE,
  UsageError,
  main,
  parseReplyArgs,
} from '../src/reply.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-reply-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture() {
  let text = '';
  return {
    stream: { write(chunk) { text += chunk; } },
    read() { return text; },
  };
}

function mockClient() {
  const calls = [];
  const client = {
    im: {
      message: {
        reply: async (params) => {
          calls.push({ kind: 'reply', params });
          return { code: 0, msg: 'ok', data: { message_id: `om_reply_${calls.length}` } };
        },
        create: async (params) => {
          calls.push({ kind: 'create', params });
          return { code: 0, msg: 'ok', data: { message_id: `om_create_${calls.length}` } };
        },
      },
    },
  };
  return { client, calls };
}

function writeEnv(dir, extra = '') {
  const file = path.join(dir, '.env');
  fs.writeFileSync(
    file,
    `LARK_APP_ID=cli_x\nLARK_APP_SECRET=secret\n${extra}`,
    'utf8',
  );
  return file;
}

function makeInbox(dir) {
  return createInboundInbox({
    dir,
    now: () => 1_700_000_000_000,
    scrubber: (text) => text,
  });
}

function dispatchReady(inbox, messageId = 'om_1') {
  inbox.enqueue({
    message_id: messageId,
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
    raw_content: '{"text":"hello"}',
    mentions: [],
  });
  inbox.claimEnrichment(messageId);
  inbox.completeEnrichment(messageId, { text: 'hello' });
  inbox.claimBatch('oc_1');
  inbox.markDispatched([messageId]);
}

test('S1-T6: ackInboundMessages returns the full envelope', (t) => {
  const dir = tempDir(t);
  const inbox = makeInbox(path.join(dir, 'inbox'));
  dispatchReady(inbox, 'om_1');
  dispatchReady(inbox, 'om_2');
  inbox.ack(['om_1']);
  inbox.enqueue({
    message_id: 'om_3',
    chat_id: 'oc_1',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'x',
  });
  inbox.markDeadLetter(['om_3'], { error: 'dead' });

  const envelope = ackInboundMessages({
    inbox,
    messageIds: ['om_1', 'om_2', 'om_3', 'om_unknown'],
  });
  assert.deepEqual(envelope.already_acked, ['om_1']);
  assert.deepEqual(envelope.acked, ['om_2']);
  assert.deepEqual(envelope.dead_letter, ['om_3']);
  assert.deepEqual(envelope.unknown, ['om_unknown']);
  assert.equal(envelope.ok, true);

  const pending = ackInboundMessages({ inbox, messageIds: ['om_4'] });
  inbox.enqueue({
    message_id: 'om_4',
    chat_id: 'oc_1',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'y',
  });
  const received = ackInboundMessages({ inbox, messageIds: ['om_4'] });
  assert.deepEqual(pending.unknown, ['om_4']);
  assert.deepEqual(received.received, ['om_4']);
  assert.equal(received.ok, false);
  assert.deepEqual(received.errors, [
    { message_id: 'om_4', code: 'INBOX_INVALID_TRANSITION' },
  ]);

  const idempotent = ackInboundMessages({ inbox, messageIds: ['om_1', 'om_3'] });
  assert.equal(idempotent.ok, true);
  assert.deepEqual(idempotent.already_acked, ['om_1']);
  assert.deepEqual(idempotent.dead_letter, ['om_3']);
});

test('S1-T6: --ack-message-id with inbox configured acks and prints the envelope', async (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbox');
  const inbox = makeInbox(inboxPath);
  dispatchReady(inbox, 'om_target');
  const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    ['--ack-message-id', 'om_target', '--env-file', envFile, '--json'],
    { env: {}, stdout: stdout.stream, stderr: stderr.stream },
  );
  assert.equal(code, 0);
  const envelope = JSON.parse(stdout.read());
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.acked, ['om_target']);
  assert.equal(inbox.recordFor('om_target').state, 'acked');
});

test('S1-T6: --ack-message-id without the inbox configured exits 2 INBOX_NOT_CONFIGURED', async (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir);
  const stderr = capture();
  const { client } = mockClient();
  const code = await main(
    ['--ack-message-id', 'om_target', '--env-file', envFile],
    { env: {}, client, stdout: capture().stream, stderr: stderr.stream },
  );
  assert.equal(code, 2);
  assert.match(stderr.read(), /INBOX_NOT_CONFIGURED/);
});

test('S1-T6: CLI conflict rules exit 2 USAGE before any Feishu call', async () => {
  const conflicts = [
    ['--ack-message-id', 'om_x', '--message-id', 'om_y'],
    ['--ack-message-id', 'om_x', '--chat-id', 'oc_y'],
    ['--ack-message-id', 'om_x', '--text', 'hi'],
    ['--ack-message-id', 'om_x', '--text-file', 'f.md'],
    ['--ack-message-id', 'om_x', '--dry-run'],
  ];
  for (const argv of conflicts) {
    assert.throws(
      () => parseReplyArgs(argv),
      (error) => error instanceof UsageError && /cannot be combined/.test(error.message),
      argv.join(' '),
    );
    const stderr = capture();
    const { client, calls } = mockClient();
    const code = await main(argv, {
      env: {},
      client,
      stdout: capture().stream,
      stderr: stderr.stream,
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(calls.length, 0, argv.join(' '));
  }
});

test('S1-T6: --message-id + inbox + successful delivery auto-acks; --dry-run never acks', async (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbox');
  const inbox = makeInbox(inboxPath);
  dispatchReady(inbox, 'om_target');
  const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
  const { client } = mockClient();
  const code = await main(
    ['--message-id', 'om_target', '--text', 'done', '--json', '--env-file', envFile, '--no-reaction'],
    { env: {}, client, stdout: capture().stream, stderr: capture().stream },
  );
  assert.equal(code, 0);
  assert.equal(inbox.recordFor('om_target').state, 'acked');
  assert.ok(inbox.recordFor('om_target').acked_at > 0);

  const inbox2Path = path.join(dir, 'inbox2');
  const inbox2 = makeInbox(inbox2Path);
  dispatchReady(inbox2, 'om_target');
  const dry = await main(
    ['--message-id', 'om_target', '--text', 'done', '--dry-run', '--json'],
    { env: { AGENT_LARK_INBOUND_INBOX_DIR: inbox2Path }, stdout: capture().stream, stderr: capture().stream },
  );
  assert.equal(dry, 0);
  assert.equal(inbox2.recordFor('om_target').state, 'dispatched');
});

test('S1-T6: usage text documents --ack-message-id', () => {
  assert.match(REPLY_USAGE, /--ack-message-id/);
});
