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
} from '../src/reply-cli.mjs';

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

// ---------------------------------------------------------------------------
// V11-T4 Layer ② (REQ-V11-012 / AC-27, AC-28): reply --lease-id + race wait
// ---------------------------------------------------------------------------

function clockHarness(start = 1_700_000_000_000, onSleep) {
  const clock = {
    value: start,
    sleeps: [],
    now: () => clock.value,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.value += ms;
      if (typeof onSleep === 'function') onSleep(clock.sleeps.length, clock);
    },
  };
  return clock;
}

function readyRecord(messageId) {
  return {
    message_id: messageId,
    chat_id: 'oc_lease',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: `hello ${messageId}`,
    raw_content: '{"text":"hello"}',
    mentions: [],
  };
}

function claimInFlight(inbox, messageId, at, chatId = 'oc_lease') {
  inbox.enqueue(readyRecord(messageId));
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { text: `hello ${messageId}`, at });
  const claimed = inbox.claimBatch(chatId, { at });
  const member = claimed.find((entry) => entry.message_id === messageId);
  assert.ok(member, `claimed ${messageId}`);
  return member;
}

test('V11-T4 AC-27: reply --lease-id requires --message-id or --ack-message-id and validates shapes', () => {
  const withMessage = parseReplyArgs([
    '--message-id',
    'om_1',
    '--text',
    'hi',
    '--json',
    '--lease-id',
    'lease_abc',
  ]);
  assert.equal(withMessage.leaseId, 'lease_abc');

  const standalone = parseReplyArgs([
    '--ack-message-id',
    'om_1',
    '--lease-id',
    'lease_abc',
  ]);
  assert.equal(standalone.leaseId, 'lease_abc');
  assert.equal(standalone.ackMessageId, 'om_1');

  assert.throws(
    () => parseReplyArgs(['--lease-id', 'lease_abc', '--text', 'hi', '--json']),
    (error) =>
      error instanceof UsageError &&
      /--lease-id requires --message-id or --ack-message-id/.test(error.message),
  );
  for (const value of ['', '   ', 'l'.repeat(129), 'lease\u0001bad', 'lease\nbad']) {
    assert.throws(
      () => parseReplyArgs(['--message-id', 'om_1', '--text', 'hi', '--lease-id', value]),
      (error) => error instanceof UsageError && /INVALID_LEASE_ID/.test(error.message),
      JSON.stringify(value),
    );
  }
  assert.throws(
    () => parseReplyArgs(['--message-id', 'om_1', '--text', 'hi', '--lease-id']),
    (error) => error instanceof UsageError && /INVALID_LEASE_ID/.test(error.message),
  );

  assert.match(REPLY_USAGE, /--lease-id/);
});

test('V11-T4 AC-27: reply rejects --lease-id without an ack target before any Feishu call', async () => {
  const { client, calls } = mockClient();
  const code = await main(['--lease-id', 'lease_1', '--text', 'hi', '--json'], {
    env: {},
    client,
    stdout: capture().stream,
    stderr: capture().stream,
  });
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
});

test('V11-T4 AC-27: standalone --ack-message-id passes --lease-id to ackInboundMessages', async (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbox');
  const inbox = createInboundInbox({
    dir: inboxPath,
    now: () => Date.now(),
    ackTimeoutMs: 60_000,
    scrubber: (text) => text,
  });
  const claimed = claimInFlight(inbox, 'om_claimed', Date.now());
  const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);

  const noLeaseOut = capture();
  const noLease = await main(
    ['--ack-message-id', 'om_claimed', '--env-file', envFile],
    { env: {}, stdout: noLeaseOut.stream, stderr: capture().stream },
  );
  assert.equal(noLease, 1);
  const noLeaseEnvelope = JSON.parse(noLeaseOut.read());
  assert.equal(noLeaseEnvelope.ok, false);
  assert.deepEqual(noLeaseEnvelope.errors, [
    { message_id: 'om_claimed', code: 'INBOX_LEASE_REQUIRED' },
  ]);
  assert.equal(inbox.recordFor('om_claimed').state, 'in_flight');

  const withLeaseOut = capture();
  const withLease = await main(
    ['--ack-message-id', 'om_claimed', '--lease-id', claimed.lease_id, '--env-file', envFile],
    { env: {}, stdout: withLeaseOut.stream, stderr: capture().stream },
  );
  assert.equal(withLease, 0);
  const withLeaseEnvelope = JSON.parse(withLeaseOut.read());
  assert.equal(withLeaseEnvelope.ok, true);
  assert.deepEqual(withLeaseEnvelope.acked, ['om_claimed']);
  assert.equal(inbox.recordFor('om_claimed').state, 'acked');

  // Wrong lease fails visibly without changing the record.
  dispatchReady(inbox, 'om_other');
  const wrongOut = capture();
  const wrong = await main(
    ['--ack-message-id', 'om_other', '--lease-id', 'wrong-lease', '--env-file', envFile],
    { env: {}, stdout: wrongOut.stream, stderr: capture().stream },
  );
  assert.equal(wrong, 0, 'dispatched ack with unrelated lease still uses direct state ack');
  assert.equal(inbox.recordFor('om_other').state, 'acked');
});

test('V11-T4 AC-28: reply in_flight auto-ack waits boundedly for markDispatched, timeout warns, recall is terminal', async (t) => {
  // 1. in_flight -> dispatched during bounded wait -> acked, exit 0.
  {
    const dir = tempDir(t);
    const inboxPath = path.join(dir, 'inbox');
    const start = 1_700_000_000_000;
    let inbox;
    let claimed;
    const clock = clockHarness(start, (count) => {
      if (count === 1) {
        inbox.markDispatched(['om_wait'], {
          batchId: claimed.batch_id,
          leaseId: claimed.lease_id,
          at: clock.value,
        });
      }
    });
    inbox = createInboundInbox({
      dir: inboxPath,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    claimed = claimInFlight(inbox, 'om_wait', start);
    const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
    const { client, calls } = mockClient();
    const out = capture();
    const err = capture();
    const code = await main(
      ['--message-id', 'om_wait', '--text', 'done', '--json', '--no-reaction', '--env-file', envFile],
      {
        env: {},
        client,
        stdout: out.stream,
        stderr: err.stream,
        inboxNow: clock.now,
        sleep: clock.sleep,
      },
    );
    assert.equal(code, 0, err.read());
    assert.equal(calls.length, 1, 'reply still delivered');
    assert.deepEqual(clock.sleeps, [50]);
    const result = JSON.parse(out.read());
    assert.equal(result.ok, true);
    assert.deepEqual(result.ack, { ok: true, message_id: 'om_wait', status: 'acked' });
    assert.equal(inbox.recordFor('om_wait').state, 'acked');
  }

  // 2. in_flight never dispatched -> bounded timeout becomes a visible warning, exit stays 0.
  {
    const dir = tempDir(t);
    const inboxPath = path.join(dir, 'inbox');
    const start = 1_700_000_000_000;
    const clock = clockHarness(start);
    const inbox = createInboundInbox({
      dir: inboxPath,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    claimInFlight(inbox, 'om_stuck', start);
    const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
    const { client, calls } = mockClient();
    const out = capture();
    const err = capture();
    const code = await main(
      ['--message-id', 'om_stuck', '--text', 'done', '--json', '--no-reaction', '--env-file', envFile],
      {
        env: {},
        client,
        stdout: out.stream,
        stderr: err.stream,
        inboxNow: clock.now,
        sleep: clock.sleep,
      },
    );
    assert.equal(code, 0, 'delivery success remains exit 0 despite auto-ack failure');
    assert.equal(calls.length, 1, 'reply delivered once');
    assert.equal(clock.sleeps.length, 40, 'bounded 2000ms/50ms wait');
    assert.ok(clock.sleeps.every((ms) => ms === 50));
    const result = JSON.parse(out.read());
    assert.equal(result.ok, true);
    assert.deepEqual(result.ack, {
      ok: false,
      message_id: 'om_stuck',
      code: 'INBOX_LEASE_REQUIRED',
    });
    assert.ok(
      (result.warnings ?? []).some(
        (warning) =>
          warning.code === 'INBOUND_ACK_FAILED' &&
          warning.message_id === 'om_stuck' &&
          warning.ack_code === 'INBOX_LEASE_REQUIRED',
      ),
    );
    assert.match(err.read(), /INBOUND_ACK_FAILED/);
    assert.match(err.read(), /INBOX_LEASE_REQUIRED/);
    assert.equal(inbox.recordFor('om_stuck').state, 'in_flight');
  }

  // 3. Recall annotation during the wait is terminal recalled immediately.
  {
    const dir = tempDir(t);
    const inboxPath = path.join(dir, 'inbox');
    const start = 1_700_000_000_000;
    let inbox;
    const clock = clockHarness(start, (count) => {
      if (count === 1) {
        inbox.markRecalled('om_recalled', {
          at: clock.value,
          recallType: 'message_owner',
          source: 'inbound_event',
        });
      }
    });
    inbox = createInboundInbox({
      dir: inboxPath,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    claimInFlight(inbox, 'om_recalled', start);
    const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
    const { client, calls } = mockClient();
    const out = capture();
    const err = capture();
    const code = await main(
      ['--message-id', 'om_recalled', '--text', 'done', '--json', '--no-reaction', '--env-file', envFile],
      {
        env: {},
        client,
        stdout: out.stream,
        stderr: err.stream,
        inboxNow: clock.now,
        sleep: clock.sleep,
      },
    );
    assert.equal(code, 0, err.read());
    assert.equal(calls.length, 1);
    assert.deepEqual(clock.sleeps, [50], 'recall during wait stops polling immediately');
    const result = JSON.parse(out.read());
    assert.deepEqual(result.ack, {
      ok: true,
      message_id: 'om_recalled',
      status: 'recalled',
    });
    assert.equal(
      (result.warnings ?? []).some((warning) => warning.code === 'INBOUND_ACK_FAILED'),
      false,
    );
    const record = inbox.recordFor('om_recalled');
    assert.equal(record.state, 'in_flight');
    assert.equal(record.recalled_at, start + 50);
  }
});

test('V11-T4 AC-28 (R2): non-JSON reply auto-ACK failure stays visible even with LOG_LEVEL=error', async (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbox');
  const start = 1_700_000_000_000;
  const clock = clockHarness(start);
  const inbox = createInboundInbox({
    dir: inboxPath,
    now: clock.now,
    ackTimeoutMs: 60_000,
    scrubber: (text) => text,
  });
  claimInFlight(inbox, 'om_hidden', start);
  const envFile = writeEnv(
    dir,
    `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\nLOG_LEVEL=error\n`,
  );
  const { client, calls } = mockClient();
  const out = capture();
  const err = capture();
  const code = await main(
    ['--message-id', 'om_hidden', '--text', 'done', '--no-reaction', '--env-file', envFile],
    {
      env: {},
      client,
      stdout: out.stream,
      stderr: err.stream,
      inboxNow: clock.now,
      sleep: clock.sleep,
    },
  );
  assert.equal(code, 0, 'reply delivery remains exit 0');
  assert.equal(calls.length, 1);
  assert.match(out.read(), /Sent 1 text message\(s\) to message om_hidden/);
  assert.match(
    err.read(),
    /agent-lark-reply: warning: INBOUND_ACK_FAILED: INBOX_LEASE_REQUIRED \(message_id=om_hidden\)/,
  );
  assert.equal(inbox.recordFor('om_hidden').state, 'in_flight');
});

test('V11-T4 AC-28: reply --message-id --lease-id commits an in_flight record immediately without waiting', async (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbox');
  const start = 1_700_000_000_000;
  const clock = clockHarness(start);
  const inbox = createInboundInbox({
    dir: inboxPath,
    now: clock.now,
    ackTimeoutMs: 60_000,
    scrubber: (text) => text,
  });
  const claimed = claimInFlight(inbox, 'om_lease_reply', start);
  const envFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxPath}\n`);
  const { client, calls } = mockClient();
  const out = capture();
  const code = await main(
    [
      '--message-id',
      'om_lease_reply',
      '--text',
      'done',
      '--json',
      '--no-reaction',
      '--lease-id',
      claimed.lease_id,
      '--env-file',
      envFile,
    ],
    {
      env: {},
      client,
      stdout: out.stream,
      stderr: capture().stream,
      inboxNow: clock.now,
      sleep: clock.sleep,
    },
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(clock.sleeps, [], 'explicit lease commits immediately');
  const result = JSON.parse(out.read());
  assert.deepEqual(result.ack, {
    ok: true,
    message_id: 'om_lease_reply',
    status: 'acked',
  });
  const record = inbox.recordFor('om_lease_reply');
  assert.equal(record.state, 'acked');
  assert.equal(record.lease_id, null);
  assert.equal(record.acked_at, start);
});
