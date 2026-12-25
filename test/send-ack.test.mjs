import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DECISION_SEND_USAGE, UsageError, main, parseDecisionSendArgs } from '../src/decision-send-cli.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { MCP_TOOLS, createMcpServer } from '../src/mcp-server.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-send-ack-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRequest(dir, overrides = {}) {
  const request = {
    request_id: 'req_ack_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'ACK send test',
    summary: 'Send this decision card and ACK the inbound message.',
    ...overrides,
  };
  const file = path.join(dir, `request-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(request), 'utf8');
  return file;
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

function makeClock(start = 1_700_000_000_000, onSleep) {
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

function ackEnv(inboxDir, extra = {}) {
  return {
    FEISHU_APP_ID: 'cli_test_app',
    FEISHU_APP_SECRET: 'cli_test_secret_value',
    ...(inboxDir !== undefined ? { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir } : {}),
    ...extra,
  };
}

function sampleRecord(messageId, chatId) {
  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: 'p2p',
    sender_open_id: 'ou_user_1',
    message_type: 'text',
    text: `text ${messageId}`,
    raw_content: JSON.stringify({ text: `text ${messageId}` }),
    mentions: [],
  };
}

function readyInbox(inbox, messageId, chatId, at) {
  inbox.enqueue(sampleRecord(messageId, chatId));
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { text: `text ${messageId}`, at });
}

function claimReady(inbox, messageId, chatId, at) {
  readyInbox(inbox, messageId, chatId, at);
  const claimed = inbox.claimBatch(chatId, { at, bypassCoalesce: true });
  const member = claimed.find((entry) => entry.message_id === messageId);
  assert.ok(member, `claimed batch must include ${messageId}`);
  return member;
}

function dispatchReady(inbox, messageId, chatId, at) {
  const member = claimReady(inbox, messageId, chatId, at);
  inbox.markDispatched([messageId], {
    batchId: member.batch_id,
    leaseId: member.lease_id,
    at,
  });
  return inbox.recordFor(messageId);
}

function makeClient({
  onCreate = undefined,
  createResult = undefined,
  createError = undefined,
  reaction = true,
  reactionError = undefined,
} = {}) {
  const calls = {
    create: [],
    patch: [],
    lists: [],
    adds: [],
    deletes: [],
  };
  const client = {
    im: {
      message: {
        create: async (args) => {
          calls.create.push(args);
          if (typeof onCreate === 'function') await onCreate(args, calls);
          if (createError) throw createError;
          if (typeof createResult === 'function') return createResult(args, calls);
          return { code: 0, data: { message_id: `om_sent_${calls.create.length}` } };
        },
        patch: async (args) => {
          calls.patch.push(args);
          return { code: 0 };
        },
      },
    },
  };
  if (reaction) {
    client.im.messageReaction = {
      list: async (params) => {
        calls.lists.push(params);
        if (reactionError) throw reactionError;
        return {
          code: 0,
          data: {
            items: [
              { reaction_id: 'app_reaction_1', operator: { operator_type: 'app' } },
              { reaction_id: 'user_reaction_1', operator: { operator_type: 'user' } },
            ],
          },
        };
      },
      create: async (params) => {
        calls.adds.push(params);
        return { code: 0, data: { reaction_id: 'done_1' } };
      },
      delete: async (params) => {
        calls.deletes.push(params);
        return { code: 0 };
      },
    };
  }
  return { client, calls };
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out[entry.name] = snapshotDir(full);
    else out[entry.name] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

test('V11-T4 AC-20: CLI validates ack flags and rejects no-send modes before fs or network', async (t) => {
  assert.ok(DECISION_SEND_USAGE.includes('--ack-message-id'));
  assert.ok(DECISION_SEND_USAGE.includes('--ack-lease-id'));
  assert.ok(DECISION_SEND_USAGE.includes('--no-reaction'));

  const base = ['--request', 'request.json', '--chat-id', 'oc_chat_1'];
  const valid = parseDecisionSendArgs([
    ...base,
    '--ack-message-id',
    '  om_raw_padded  ',
    '--ack-lease-id',
    ' lease_raw ',
    '--no-reaction',
  ]);
  assert.equal(valid.ackMessageId, '  om_raw_padded  ');
  assert.equal(valid.ackLeaseId, ' lease_raw ');
  assert.equal(valid.noReaction, true);

  for (const value of ['', '   ', 'x'.repeat(257), 'om_1\u0001', 'om_1\n']) {
    assert.throws(
      () => parseDecisionSendArgs([...base, '--ack-message-id', value]),
      (error) => error instanceof UsageError && /INVALID_MESSAGE_ID/.test(error.message),
      JSON.stringify(value),
    );
  }
  assert.throws(
    () => parseDecisionSendArgs([...base, '--ack-message-id']),
    (error) => error instanceof UsageError && /INVALID_MESSAGE_ID/.test(error.message),
  );

  for (const value of ['', '   ', 'l'.repeat(129), 'lease\u0007']) {
    assert.throws(
      () => parseDecisionSendArgs([...base, '--ack-message-id', 'om_1', '--ack-lease-id', value]),
      (error) => error instanceof UsageError && /INVALID_LEASE_ID/.test(error.message),
      JSON.stringify(value),
    );
  }
  assert.throws(
    () => parseDecisionSendArgs([...base, '--ack-lease-id', 'lease_1']),
    (error) => error instanceof UsageError && /--ack-lease-id requires --ack-message-id/.test(error.message),
  );
  assert.throws(
    () => parseDecisionSendArgs([...base, '--no-reaction']),
    (error) => error instanceof UsageError && /--no-reaction requires --ack-message-id/.test(error.message),
  );

  for (const extra of [
    ['--dry-run'],
    ['--schema', '--template', 'pr-review'],
    ['--list-templates'],
    ['--blocks-schema'],
    ['--metrics'],
    ['--status', 'req_1'],
    ['--invalidate', 'req_1'],
    ['--outbox-status'],
  ]) {
    assert.throws(
      () => parseDecisionSendArgs([...base, '--ack-message-id', 'om_1', ...extra]),
      (error) => error instanceof UsageError,
      extra.join(' '),
    );
  }
  assert.throws(
    () => parseDecisionSendArgs(['--chat-id', 'oc_chat_1', '--ack-message-id', 'om_1']),
    (error) => error instanceof UsageError,
  );

  // Invalid flag combinations exit 2 before touching fs or Feishu.
  const dir = tmpDir(t);
  const requestFile = writeRequest(dir);
  const storePath = path.join(dir, 'store-must-not-exist.json');
  const inboxDir = path.join(dir, 'inbox-must-not-exist');
  const { client, calls } = makeClient();
  const io = captureIo();
  const code = await main(
    ['--request', requestFile, '--chat-id', 'oc_chat_1', '--store', storePath, '--json', '--ack-message-id', '   '],
    { env: ackEnv(inboxDir), client, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 2);
  assert.equal(io.out, '');
  assert.match(io.err, /INVALID_MESSAGE_ID/);
  assert.equal(calls.create.length, 0);
  assert.equal(fs.existsSync(storePath), false);
  assert.equal(fs.existsSync(inboxDir), false);
});

test('V11-T4 AC-21: CLI preflight failure matrix exits 2 with one sanitized stderr line and zero writes', async (t) => {
  const baseTime = 1_700_000_000_000;
  const scenarios = [
    {
      name: 'not configured',
      expected: 'INBOX_NOT_CONFIGURED',
      configure: () => ({}),
    },
    {
      name: 'absent inbox directory (no mkdir)',
      expected: 'INBOX_ACK_TARGET_UNKNOWN',
      configure: (dir) => ({ inboxDir: path.join(dir, 'absent-inbox'), absent: true }),
    },
    {
      name: 'unknown id',
      expected: 'INBOX_ACK_TARGET_UNKNOWN',
      configure: () => ({}),
      prepare: () => {},
      messageId: 'om_unknown',
    },
    {
      name: 'received',
      expected: 'INBOX_INVALID_TRANSITION',
      configure: () => ({}),
      prepare: (inbox) => inbox.enqueue(sampleRecord('om_state', 'oc_state_received')),
      messageId: 'om_state',
    },
    {
      name: 'recalled',
      expected: 'INBOX_RECALLED',
      configure: () => ({}),
      prepare: (inbox, clock) => {
        readyInbox(inbox, 'om_state', 'oc_state_recalled', clock.value);
        inbox.markRecalled('om_state', {
          at: clock.value,
          recallType: 'message_owner',
          source: 'inbound_event',
        });
      },
      messageId: 'om_state',
    },
    {
      name: 'dead_letter',
      expected: 'INBOX_TARGET_DEAD_LETTER',
      configure: () => ({}),
      prepare: (inbox, clock) => {
        readyInbox(inbox, 'om_state', 'oc_state_dead', clock.value);
        inbox.markDeadLetter(['om_state'], { at: clock.value, error: 'dead' });
      },
      messageId: 'om_state',
    },
    {
      name: 'in_flight without lease bounded timeout',
      expected: 'INBOX_LEASE_REQUIRED',
      configure: () => ({}),
      prepare: (inbox, clock) => claimReady(inbox, 'om_state', 'oc_state_inflight', clock.value),
      messageId: 'om_state',
      expectSleeps: 40,
    },
    {
      name: 'in_flight lease mismatch',
      expected: 'INBOX_LEASE_MISMATCH',
      configure: () => ({}),
      prepare: (inbox, clock) => claimReady(inbox, 'om_state', 'oc_state_mismatch', clock.value),
      messageId: 'om_state',
      extraArgs: ['--ack-lease-id', 'wrong-lease'],
      expectSleeps: 0,
    },
    {
      name: 'in_flight lease expired on epoch-ms clock',
      expected: 'INBOX_LEASE_EXPIRED',
      configure: () => ({}),
      inboxOptions: { ackTimeoutMs: 100 },
      prepare: (inbox, clock) => {
        const member = claimReady(inbox, 'om_state', 'oc_state_expired', clock.value);
        clock.value = member.lease_expires_at;
        return member;
      },
      messageId: 'om_state',
      leaseFromPrepare: true,
      expectSleeps: 0,
    },
  ];

  for (const scenario of scenarios) {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock(baseTime);
    const env = ackEnv();
    let inboxDir;
    let inbox = null;
    let prepared = null;
    if (scenario.name !== 'not configured') {
      const configured = scenario.configure(dir);
      inboxDir = configured.inboxDir ?? path.join(dir, 'inbox');
      env.AGENT_LARK_INBOUND_INBOX_DIR = inboxDir;
      const createOptions = scenario.inboxOptions ?? {};
      if (!configured.absent) {
        inbox = createInboundInbox({
          dir: inboxDir,
          now: clock.now,
          scrubber: (text) => text,
          ...createOptions,
        });
        if (scenario.prepare) prepared = scenario.prepare(inbox, clock);
      }
    }
    const before = inboxDir && fs.existsSync(inboxDir) ? snapshotDir(inboxDir) : null;
    const { client, calls } = makeClient();
    const io = captureIo();
    const argv = [
      '--request',
      requestFile,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storePath,
      '--json',
      '--ack-message-id',
      scenario.messageId ?? 'om_1',
      ...(scenario.leaseFromPrepare ? ['--ack-lease-id', prepared.lease_id] : []),
      ...(scenario.extraArgs ?? []),
    ];
    const code = await main(argv, {
      env,
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      inboxNow: clock.now,
      sleep: clock.sleep,
      now: () => new Date(clock.value).toISOString(),
    });
    assert.equal(code, 2, scenario.name);
    assert.equal(io.out, '', `${scenario.name} must not print stdout JSON`);
    const errLines = io.err.trim().split('\n');
    assert.equal(errLines.length, 1, `${scenario.name}: ${io.err}`);
    assert.ok(errLines[0].startsWith(`agent-lark-send: ${scenario.expected}: `), `${scenario.name}: ${errLines[0]}`);
    assert.equal(calls.create.length, 0, `${scenario.name}: zero Feishu send`);
    assert.equal(calls.lists.length, 0, `${scenario.name}: zero reaction`);
    assert.equal(calls.adds.length, 0, `${scenario.name}: zero reaction`);
    assert.equal(fs.existsSync(storePath), false, `${scenario.name}: zero store write`);
    if (scenario.expectSleeps !== undefined) {
      assert.equal(clock.sleeps.length, scenario.expectSleeps, scenario.name);
      assert.ok(
        clock.sleeps.every((ms) => ms === 50),
        scenario.name,
      );
      if (scenario.expectSleeps === 40) {
        assert.equal(clock.value - baseTime, 2000, scenario.name);
      }
    }
    if (scenario.name === 'absent inbox directory (no mkdir)') {
      assert.equal(fs.existsSync(inboxDir), false, 'must not mkdir inbox dir');
    } else if (before !== null) {
      assert.deepEqual(snapshotDir(inboxDir), before, `${scenario.name}: inbox untouched`);
    }
  }
});

test('V11-T4 AC-21: in_flight preflight wait absorbs markDispatched and recall during bounded polling', async (t) => {
  const start = 1_700_000_000_000;
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const storePath = path.join(dir, 'store.json');
    const inboxDir = path.join(dir, 'inbox');
    let inbox;
    let claimed;
    const clock = makeClock(start, (count) => {
      if (count === 1) {
        inbox.markDispatched(['om_wait'], {
          batchId: claimed.batch_id,
          leaseId: claimed.lease_id,
          at: clock.value,
        });
      }
    });
    inbox = createInboundInbox({
      dir: inboxDir,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    claimed = claimReady(inbox, 'om_wait', 'oc_wait', start);
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_wait',
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
        sleep: clock.sleep,
        now: () => new Date(clock.value).toISOString(),
      },
    );
    assert.equal(code, 0, io.err);
    assert.deepEqual(clock.sleeps, [50]);
    const result = JSON.parse(io.out);
    assert.equal(result.ok, true);
    assert.deepEqual(result.ack, { ok: true, message_id: 'om_wait', status: 'acked' });
    assert.equal(result.reaction, undefined);
    assert.equal(calls.create.length, 1);
    assert.equal(inbox.recordFor('om_wait').state, 'acked');
    assert.equal(inbox.recordFor('om_wait').acked_at, start + 50);
  }
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const storePath = path.join(dir, 'store.json');
    const inboxDir = path.join(dir, 'inbox');
    let inbox;
    const clock = makeClock(start, (count) => {
      if (count === 1) {
        inbox.markRecalled('om_recall_wait', {
          at: clock.value,
          recallType: 'message_owner',
          source: 'inbound_event',
        });
      }
    });
    inbox = createInboundInbox({
      dir: inboxDir,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    claimReady(inbox, 'om_recall_wait', 'oc_recall_wait', start);
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_recall_wait',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
        sleep: clock.sleep,
        now: () => new Date(clock.value).toISOString(),
      },
    );
    assert.equal(code, 2);
    assert.equal(io.out, '');
    assert.deepEqual(clock.sleeps, [50]);
    assert.match(io.err.trim(), /^agent-lark-send: INBOX_RECALLED: /);
    assert.equal(calls.create.length, 0);
    const record = inbox.recordFor('om_recall_wait');
    assert.equal(record.state, 'in_flight');
    assert.equal(record.recalled_at, start + 50);
  }
});

test('V11-T4 AC-22: already-acked CLI target short-circuits idempotently with zero send/store/reaction', async (t) => {
  const dir = tmpDir(t);
  const requestFile = writeRequest(dir);
  const inboxDir = path.join(dir, 'inbox');
  const clock = makeClock();
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_done', 'oc_done', clock.value);
  inbox.ack(['om_done'], { at: clock.value + 7 });

  {
    const storePath = path.join(dir, 'store-json.json');
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_done',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 0, io.err);
    assert.deepEqual(JSON.parse(io.out), {
      ok: true,
      idempotent: true,
      skipped: true,
      reason: 'already_acked',
      ack: { ok: true, message_id: 'om_done', status: 'already_acked' },
    });
    assert.equal(calls.create.length, 0);
    assert.equal(calls.lists.length, 0);
    assert.equal(calls.adds.length, 0);
    assert.equal(calls.deletes.length, 0);
    assert.equal(fs.existsSync(storePath), false);
  }
  {
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        path.join(dir, 'store-text.json'),
        '--ack-message-id',
        'om_done',
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'Already acked: om_done\n');
    assert.equal(calls.create.length, 0);
    assert.equal(calls.lists.length, 0);
    assert.equal(inbox.recordFor('om_done').acked_at, clock.value + 7);
  }
});

test('V11-T4 AC-22/AC-23: success commits ACK after send/persist/readback and then completes reaction', async (t) => {
  const dir = tmpDir(t);
  const requestFile = writeRequest(dir);
  const inboxDir = path.join(dir, 'inbox');
  const storePath = path.join(dir, 'store.json');
  const clock = makeClock();
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_target', 'oc_target', clock.value);
  let storeExistedAtSend = false;
  let stateAtSend = null;
  let stateAtReactionList = null;
  const { client, calls } = makeClient({
    onCreate: () => {
      stateAtSend = inbox.recordFor('om_target').state;
      storeExistedAtSend = fs.existsSync(storePath);
    },
  });
  const originalList = client.im.messageReaction.list;
  client.im.messageReaction.list = async (params) => {
    stateAtReactionList = inbox.recordFor('om_target').state;
    return originalList(params);
  };
  const io = captureIo();
  const code = await main(
    [
      '--request',
      requestFile,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storePath,
      '--json',
      '--ack-message-id',
      'om_target',
    ],
    {
      env: ackEnv(inboxDir),
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      inboxNow: clock.now,
      now: () => new Date(clock.value).toISOString(),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.message_id, 'om_sent_1');
  assert.deepEqual(result.ack, { ok: true, message_id: 'om_target', status: 'acked' });
  assert.deepEqual(result.reaction, { ok: true, removed: 1, added: 1, errors: [] });

  // Ordering: pre-send state is dispatched; ACK lands after the send/persist;
  // reaction runs only after the commit and targets the inbound message id.
  assert.equal(stateAtSend, 'dispatched');
  assert.equal(stateAtReactionList, 'acked');
  assert.equal(storeExistedAtSend, false);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.lists.length, 1);
  assert.equal(calls.lists[0].path.message_id, 'om_target');
  assert.equal(calls.lists[0].params.reaction_type, 'OnIt');
  assert.deepEqual(
    calls.deletes.map((call) => call.path),
    [{ message_id: 'om_target', reaction_id: 'app_reaction_1' }],
  );
  assert.equal(calls.adds.length, 1);
  assert.equal(calls.adds[0].path.message_id, 'om_target');
  assert.equal(calls.adds[0].data.reaction_type.emoji_type, 'DONE');
  const record = inbox.recordFor('om_target');
  assert.equal(record.state, 'acked');
  assert.equal(record.acked_at, clock.value);
  const storedRecord = new HitlRequestStore({ filePath: storePath }).get('req_ack_1');
  assert.equal(storedRecord?.message_id, 'om_sent_1');
});

test('V11-T4: --no-reaction omits reaction and in_flight lease commits via ackClaimed', async (t) => {
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const clock = makeClock();
    const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
    dispatchReady(inbox, 'om_target', 'oc_target', clock.value);
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        path.join(dir, 'store.json'),
        '--json',
        '--ack-message-id',
        'om_target',
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 0, io.err);
    const result = JSON.parse(io.out);
    assert.equal(result.ack.ok, true);
    assert.equal(result.reaction, undefined);
    assert.equal(calls.lists.length, 0);
    assert.equal(calls.adds.length, 0);
    assert.equal(calls.deletes.length, 0);
  }
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({
      dir: inboxDir,
      now: clock.now,
      ackTimeoutMs: 60_000,
      scrubber: (text) => text,
    });
    const claimed = claimReady(inbox, 'om_claimed', 'oc_claimed', clock.value);
    const { client, calls } = makeClient();
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_claimed',
        '--ack-lease-id',
        claimed.lease_id,
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
        now: () => new Date(clock.value).toISOString(),
      },
    );
    assert.equal(code, 0, io.err);
    assert.deepEqual(clock.sleeps, []);
    assert.equal(calls.create.length, 1);
    const result = JSON.parse(io.out);
    assert.deepEqual(result.ack, { ok: true, message_id: 'om_claimed', status: 'acked' });
    const record = inbox.recordFor('om_claimed');
    assert.equal(record.state, 'acked');
    assert.equal(record.lease_id, null);
    assert.equal(record.acked_at, clock.value);
  }
});

test('V11-T4 AC-23: failed send or orphan persist never ACKs, never reacts, and reports skip', async (t) => {
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
    dispatchReady(inbox, 'om_fail', 'oc_fail', clock.value);
    const { client, calls } = makeClient({
      createResult: () => ({ code: 99991663, msg: 'invalid receive_id' }),
    });
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_fail',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 1);
    assert.equal(io.out, '');
    assert.equal(calls.lists.length, 0);
    assert.equal(calls.adds.length, 0);
    assert.equal(calls.deletes.length, 0);
    assert.equal(inbox.recordFor('om_fail').state, 'dispatched');
    assert.equal(fs.existsSync(storePath), false);
  }
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const blocker = path.join(dir, 'blocker-file');
    fs.writeFileSync(blocker, 'not a directory', 'utf8');
    const storePath = path.join(blocker, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
    dispatchReady(inbox, 'om_orphan', 'oc_orphan', clock.value);
    const { client, calls } = makeClient({
      createResult: () => ({ code: 0, data: { message_id: 'om_orphan_sent' } }),
    });
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_orphan',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 1);
    const result = JSON.parse(io.out);
    assert.equal(result.ok, false);
    assert.equal(result.delivery, 'orphan');
    assert.deepEqual(result.ack, { ok: false, skipped: true, reason: 'send_failed' });
    assert.equal(calls.patch.length, 1);
    assert.equal(calls.lists.length, 0);
    assert.equal(calls.adds.length, 0);
    assert.equal(inbox.recordFor('om_orphan').state, 'dispatched');
  }
});

test('V11-T4 AC-24: feed-suppressed send skips ACK/reaction and omitting the flag keeps legacy shape', async (t) => {
  const dir = tmpDir(t);
  const requestFile = writeRequest(dir, {
    kind: 'single_choice',
    request_id: 'req_feed_ack',
    options: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
  });
  const inboxDir = path.join(dir, 'inbox');
  const storePath = path.join(dir, 'store.json');
  const feedPath = path.join(dir, 'feed.json');
  const fixedIso = '2026-12-20T00:00:00.000Z';
  const clock = makeClock();
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_feed_1', 'oc_feed_1', clock.value);
  dispatchReady(inbox, 'om_feed_2', 'oc_feed_2', clock.value);
  const { client, calls } = makeClient();
  const baseArgv = [
    '--request',
    requestFile,
    '--chat-id',
    'oc_test_chat',
    '--store',
    storePath,
    '--json',
    '--feed-dedup-path',
    feedPath,
  ];
  const io1 = captureIo();
  const first = await main([...baseArgv, '--ack-message-id', 'om_feed_1'], {
    env: ackEnv(inboxDir),
    client,
    stdout: io1.stdout,
    stderr: io1.stderr,
    now: () => fixedIso,
    inboxNow: clock.now,
  });
  assert.equal(first, 0, io1.err);
  const firstResult = JSON.parse(io1.out);
  assert.deepEqual(firstResult.ack, { ok: true, message_id: 'om_feed_1', status: 'acked' });
  assert.equal(inbox.recordFor('om_feed_1').state, 'acked');
  assert.equal(calls.create.length, 1);
  assert.equal(calls.lists.length, 1);

  const io2 = captureIo();
  const second = await main([...baseArgv, '--ack-message-id', 'om_feed_2'], {
    env: ackEnv(inboxDir),
    client,
    stdout: io2.stdout,
    stderr: io2.stderr,
    now: () => fixedIso,
    inboxNow: clock.now,
  });
  assert.equal(second, 0, io2.err);
  const secondResult = JSON.parse(io2.out);
  assert.equal(secondResult.ok, true);
  assert.ok((secondResult.warnings ?? []).some((warning) => warning.code === 'FEED_SUPPRESSED'));
  assert.deepEqual(secondResult.ack, {
    ok: false,
    skipped: true,
    reason: 'feed_suppressed',
  });
  assert.equal(inbox.recordFor('om_feed_2').state, 'dispatched');
  assert.equal(calls.create.length, 1);
  assert.equal(calls.lists.length, 1);
  assert.equal(calls.adds.length, 1);

  // Flag omitted: legacy exact shape is unchanged (no ack/reaction keys).
  const legacyIo = captureIo();
  const legacy = await main(
    ['--request', requestFile, '--chat-id', 'oc_test_chat', '--store', path.join(dir, 'legacy.json'), '--json'],
    {
      env: ackEnv(inboxDir),
      client,
      stdout: legacyIo.stdout,
      stderr: legacyIo.stderr,
      now: () => fixedIso,
    },
  );
  assert.equal(legacy, 0, legacyIo.err);
  const legacyResult = JSON.parse(legacyIo.out);
  assert.equal('ack' in legacyResult, false);
  assert.equal('reaction' in legacyResult, false);
});

test('V11-T4 AC-25: post-send ACK lease failure stays delivered exit 0 and terminal races remap', async (t) => {
  // Post-send ACK failure: lease expires between preflight and commit.
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({
      dir: inboxDir,
      now: clock.now,
      ackTimeoutMs: 100,
      scrubber: (text) => text,
    });
    const claimed = claimReady(inbox, 'om_race_fail', 'oc_race_fail', clock.value);
    const { client, calls } = makeClient({
      onCreate: () => {
        clock.value = claimed.lease_expires_at + 1;
      },
      createResult: () => ({ code: 0, data: { message_id: 'om_delivered_1' } }),
    });
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_race_fail',
        '--ack-lease-id',
        claimed.lease_id,
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
        now: () => new Date(clock.value).toISOString(),
      },
    );
    assert.equal(code, 0, io.err);
    const result = JSON.parse(io.out);
    assert.equal(result.ok, true);
    assert.equal(result.message_id, 'om_delivered_1');
    assert.deepEqual(result.ack, {
      ok: false,
      message_id: 'om_race_fail',
      code: 'INBOX_LEASE_EXPIRED',
    });
    assert.ok(
      (result.warnings ?? []).some(
        (warning) =>
          warning.code === 'INBOUND_ACK_FAILED' &&
          warning.message_id === 'om_race_fail' &&
          warning.ack_code === 'INBOX_LEASE_EXPIRED',
      ),
    );
    assert.equal(calls.create.length, 1, 'no duplicate card retry');
    assert.equal(inbox.recordFor('om_race_fail').state, 'in_flight');
  }
  // Terminal race: target is recalled after preflight success, before commit.
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
    dispatchReady(inbox, 'om_race_recall', 'oc_race_recall', clock.value);
    const { client, calls } = makeClient({
      onCreate: () => {
        inbox.markRecalled('om_race_recall', {
          at: clock.value,
          recallType: 'message_owner',
          source: 'inbound_event',
        });
      },
      createResult: () => ({ code: 0, data: { message_id: 'om_delivered_2' } }),
    });
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_race_recall',
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
        now: () => new Date(clock.value).toISOString(),
      },
    );
    assert.equal(code, 0, io.err);
    const result = JSON.parse(io.out);
    assert.deepEqual(result.ack, {
      ok: true,
      message_id: 'om_race_recall',
      status: 'recalled',
    });
    assert.equal(calls.create.length, 1);
    assert.equal(inbox.recordFor('om_race_recall').state, 'recalled');
  }
  // Terminal race: concurrent actor ACKs between preflight and commit.
  {
    const dir = tmpDir(t);
    const requestFile = writeRequest(dir);
    const inboxDir = path.join(dir, 'inbox');
    const storePath = path.join(dir, 'store.json');
    const clock = makeClock();
    const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
    dispatchReady(inbox, 'om_race_acked', 'oc_race_acked', clock.value);
    const { client, calls } = makeClient({
      onCreate: () => {
        inbox.ack(['om_race_acked'], { at: clock.value + 1 });
      },
      createResult: () => ({ code: 0, data: { message_id: 'om_delivered_3' } }),
    });
    const io = captureIo();
    const code = await main(
      [
        '--request',
        requestFile,
        '--chat-id',
        'oc_test_chat',
        '--store',
        storePath,
        '--json',
        '--ack-message-id',
        'om_race_acked',
        '--no-reaction',
      ],
      {
        env: ackEnv(inboxDir),
        client,
        stdout: io.stdout,
        stderr: io.stderr,
        inboxNow: clock.now,
      },
    );
    assert.equal(code, 0, io.err);
    const result = JSON.parse(io.out);
    assert.deepEqual(result.ack, {
      ok: true,
      message_id: 'om_race_acked',
      status: 'already_acked',
    });
    assert.equal(calls.create.length, 1);
    assert.equal(inbox.recordFor('om_race_acked').state, 'acked');
  }
});

// ---------------------------------------------------------------------------
// MCP send_decision_card closed schema + one-step ACK closure (AC-26)
// ---------------------------------------------------------------------------

function baseInput(overrides = {}) {
  return {
    request_id: 'req_mcp_ack_1',
    source_bot: 'pr-reviewer',
    pr: {
      repo: 'acme/service',
      number: 7,
      title: 'Fix race condition',
      url: 'https://github.com/acme/service/pull/7',
      head_sha: 'abcdef1234567890',
    },
    verdict_summary: '建议合并：测试通过。',
    ci_status: { state: 'passed', summary: 'All checks passed.' },
    ...overrides,
  };
}

function parseToolResponse(response) {
  assert.ok(response && !response.error, JSON.stringify(response));
  const result = response.result;
  assert.ok(result && Array.isArray(result.content), JSON.stringify(response));
  const text = result.content[0]?.text;
  const payload = result.structuredContent ?? JSON.parse(text);
  return { result, payload, raw: JSON.stringify(response) };
}

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return parseToolResponse(response);
}

test('V11-T4 AC-26: MCP schema stays closed with additive ack fields and 14 tools', () => {
  const names = MCP_TOOLS.map((tool) => tool.name);
  assert.equal(names.length, 14);
  assert.equal(new Set(names).size, 14);
  const sendTool = MCP_TOOLS.find((tool) => tool.name === 'send_decision_card');
  const schema = sendTool.inputSchema;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  const props = schema.properties;
  assert.equal(props.ack_message_id.type, 'string');
  assert.equal(props.ack_message_id.minLength, 1);
  assert.equal(props.ack_message_id.maxLength, 256);
  assert.equal(props.ack_message_id.pattern, undefined);
  assert.equal(props.ack_lease_id.type, 'string');
  assert.equal(props.ack_lease_id.minLength, 1);
  assert.equal(props.ack_lease_id.maxLength, 128);
  assert.equal(props.ack_lease_id.pattern, undefined);
  assert.match(sendTool.description, /ack_message_id/);
});

test('V11-T4 AC-26: MCP rejects invalid/extra ack arguments before fs/network', async (t) => {
  const dir = tmpDir(t);
  const inboxDir = path.join(dir, 'absent-inbox');
  const { client, calls } = makeClient();
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'cli_mcp_app',
      LARK_APP_SECRET: 'mcp_secret_value',
      AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
    },
    client,
    cwd: dir,
    storePath: path.join(dir, 'store.json'),
  });
  const invalidCases = [
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: 'om_1', extra_unknown: true },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_lease_id: 'lease_1' },
    { template: 'pr-review', input: baseInput(), dry_run: true, ack_message_id: 'om_1' },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: '' },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: '   ' },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: 'om\u0001x' },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: 'x'.repeat(257) },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: 'om_1', ack_lease_id: '' },
    { template: 'pr-review', input: baseInput(), chat_id: 'oc_chat_1', ack_message_id: 'om_1', ack_lease_id: '   ' },
    {
      template: 'pr-review',
      input: baseInput(),
      chat_id: 'oc_chat_1',
      ack_message_id: 'om_1',
      ack_lease_id: 'lease\u0007',
    },
    {
      template: 'pr-review',
      input: baseInput(),
      chat_id: 'oc_chat_1',
      ack_message_id: 'om_1',
      ack_lease_id: 'l'.repeat(129),
    },
  ];
  for (const args of invalidCases) {
    const parsed = await callTool(server, 1, 'send_decision_card', args);
    assert.equal(parsed.result.isError, true, JSON.stringify(args));
    assert.equal(parsed.payload.ok, false, JSON.stringify(args));
    assert.equal(parsed.payload.code, 'INVALID_TOOL_ARGUMENTS', JSON.stringify(args));
    assert.equal(parsed.payload.tool, 'send_decision_card');
    assert.ok(Array.isArray(parsed.payload.errors));
  }
  assert.equal(calls.create.length, 0);
  assert.equal(fs.existsSync(inboxDir), false, 'validation must not mkdir inbox dir');
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), false);
});

test('V11-T4 AC-26: MCP preflight failures fail closed with zero channel call and no dir creation', async (t) => {
  const start = 1_700_000_000_000;
  const scenarios = [
    {
      name: 'not configured',
      expected: 'INBOX_NOT_CONFIGURED',
      env: { LARK_APP_ID: 'cli_mcp_app', LARK_APP_SECRET: 'mcp_secret_value' },
    },
    {
      name: 'absent inbox directory',
      expected: 'INBOX_ACK_TARGET_UNKNOWN',
      absent: true,
    },
    {
      name: 'unknown id',
      expected: 'INBOX_ACK_TARGET_UNKNOWN',
    },
    {
      name: 'received',
      expected: 'INBOX_INVALID_TRANSITION',
      prepare: (inbox) => inbox.enqueue(sampleRecord('om_target', 'oc_received')),
    },
    {
      name: 'recalled',
      expected: 'INBOX_RECALLED',
      prepare: (inbox, clock) => {
        readyInbox(inbox, 'om_target', 'oc_recalled', clock.value);
        inbox.markRecalled('om_target', {
          at: clock.value,
          recallType: 'message_owner',
          source: 'inbound_event',
        });
      },
    },
    {
      name: 'dead_letter',
      expected: 'INBOX_TARGET_DEAD_LETTER',
      prepare: (inbox, clock) => {
        readyInbox(inbox, 'om_target', 'oc_dead', clock.value);
        inbox.markDeadLetter(['om_target'], { at: clock.value, error: 'dead' });
      },
    },
    {
      name: 'in_flight missing lease bounded timeout',
      expected: 'INBOX_LEASE_REQUIRED',
      prepare: (inbox, clock) => claimReady(inbox, 'om_target', 'oc_inflight', clock.value),
      timeout: true,
    },
    {
      name: 'in_flight mismatch lease',
      expected: 'INBOX_LEASE_MISMATCH',
      prepare: (inbox, clock) => claimReady(inbox, 'om_target', 'oc_mismatch', clock.value),
      lease: 'wrong-lease',
    },
  ];

  for (const scenario of scenarios) {
    const dir = tmpDir(t);
    const clock = makeClock(start);
    let inboxDir = path.join(dir, 'inbox');
    if (scenario.absent) inboxDir = path.join(dir, 'absent-inbox');
    const env = scenario.env
      ? { ...scenario.env }
      : {
          LARK_APP_ID: 'cli_mcp_app',
          LARK_APP_SECRET: 'mcp_secret_value',
          AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
        };
    if (!scenario.absent && !scenario.env) {
      const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
      if (scenario.prepare) scenario.prepare(inbox, clock);
    }
    const { client, calls } = makeClient();
    const sleeps = [];
    const server = createMcpServer({
      env,
      client,
      cwd: dir,
      inboxNow: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      storePath: path.join(dir, 'store.json'),
    });
    const parsed = await callTool(server, 1, 'send_decision_card', {
      template: 'pr-review',
      input: baseInput(),
      chat_id: 'oc_test_chat',
      ack_message_id: 'om_target',
      ...(scenario.lease ? { ack_lease_id: scenario.lease } : {}),
    });
    assert.equal(parsed.result.isError, true, scenario.name);
    assert.equal(parsed.payload.ok, false, scenario.name);
    assert.equal(parsed.payload.code, scenario.expected, scenario.name);
    assert.equal(parsed.payload.tool, 'send_decision_card', scenario.name);
    assert.equal(typeof parsed.payload.message, 'string', scenario.name);
    assert.equal(parsed.payload.message.includes('mcp_secret_value'), false, scenario.name);
    assert.equal(calls.create.length, 0, scenario.name);
    assert.equal(calls.lists.length, 0, scenario.name);
    assert.equal(fs.existsSync(path.join(dir, 'store.json')), false, scenario.name);
    if (scenario.absent) assert.equal(fs.existsSync(inboxDir), false, scenario.name);
    if (scenario.timeout) {
      assert.equal(sleeps.length, 40, 'default 2000ms/50ms bounded wait');
      assert.ok(sleeps.every((ms) => ms === 50));
    } else {
      assert.equal(sleeps.length, 0, scenario.name);
    }
  }
});

test('V11-T4 AC-26: MCP already-acked short-circuits and live success adds ack then reaction', async (t) => {
  const dir = tmpDir(t);
  const start = 1_700_000_000_000;
  const clock = makeClock(start);
  const inboxDir = path.join(dir, 'inbox');
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_already', 'oc_already', clock.value);
  inbox.ack(['om_already'], { at: clock.value });
  dispatchReady(inbox, 'om_live', 'oc_live', clock.value);
  const env = {
    LARK_APP_ID: 'cli_mcp_app',
    LARK_APP_SECRET: 'mcp_secret_value',
    AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
  };
  {
    const { client, calls } = makeClient();
    const server = createMcpServer({
      env,
      client,
      cwd: dir,
      inboxNow: clock.now,
      storePath: path.join(dir, 'store-short.json'),
    });
    const parsed = await callTool(server, 1, 'send_decision_card', {
      template: 'pr-review',
      input: baseInput(),
      chat_id: 'oc_test_chat',
      ack_message_id: 'om_already',
    });
    assert.equal(parsed.result.isError, false, parsed.raw);
    assert.deepEqual(parsed.payload, {
      ok: true,
      idempotent: true,
      skipped: true,
      reason: 'already_acked',
      tool: 'send_decision_card',
      ack: { ok: true, message_id: 'om_already', status: 'already_acked' },
    });
    assert.equal(calls.create.length, 0);
    assert.equal(calls.lists.length, 0);
    assert.equal(calls.adds.length, 0);
    assert.equal(fs.existsSync(path.join(dir, 'store-short.json')), false);
  }
  {
    let stateAtSend = null;
    let stateAtReaction = null;
    const { client, calls } = makeClient({
      onCreate: () => {
        stateAtSend = inbox.recordFor('om_live').state;
      },
    });
    const originalList = client.im.messageReaction.list;
    client.im.messageReaction.list = async (params) => {
      stateAtReaction = inbox.recordFor('om_live').state;
      return originalList(params);
    };
    const server = createMcpServer({
      env,
      client,
      cwd: dir,
      inboxNow: clock.now,
      now: () => new Date(clock.value).toISOString(),
      storePath: path.join(dir, 'store-live.json'),
    });
    const parsed = await callTool(server, 1, 'send_decision_card', {
      template: 'pr-review',
      input: baseInput(),
      chat_id: 'oc_test_chat',
      ack_message_id: 'om_live',
    });
    assert.equal(parsed.result.isError, false, parsed.raw);
    assert.equal(parsed.payload.ok, true);
    assert.equal(parsed.payload.tool, undefined);
    assert.equal(parsed.payload.message_id, 'om_sent_1');
    assert.deepEqual(parsed.payload.ack, {
      ok: true,
      message_id: 'om_live',
      status: 'acked',
    });
    assert.deepEqual(parsed.payload.reaction, { ok: true, removed: 1, added: 1, errors: [] });
    assert.equal(stateAtSend, 'dispatched');
    assert.equal(stateAtReaction, 'acked');
    assert.equal(calls.create.length, 1);
    assert.equal(calls.lists.length, 1);
    assert.equal(calls.adds.length, 1);
    assert.equal(calls.deletes.length, 1);
    assert.equal(inbox.recordFor('om_live').state, 'acked');
    assert.equal(parsed.raw.includes('mcp_secret_value'), false);
  }
});

test('V11-T4 AC-25/AC-26: MCP post-send ACK failure is visible, non-fatal, and reactions scrub secrets', async (t) => {
  const dir = tmpDir(t);
  const start = 1_700_000_000_000;
  const clock = makeClock(start);
  const inboxDir = path.join(dir, 'inbox');
  const inbox = createInboundInbox({
    dir: inboxDir,
    now: clock.now,
    ackTimeoutMs: 100,
    scrubber: (text) => text,
  });
  const claimed = claimReady(inbox, 'om_mcp_race', 'oc_mcp_race', clock.value);
  const secret = 'mcp-secret-sentinel-999';
  const { client, calls } = makeClient({
    onCreate: () => {
      clock.value = claimed.lease_expires_at + 1;
    },
    createResult: () => ({ code: 0, data: { message_id: 'om_mcp_sent' } }),
    reactionError: new Error(`reaction failed with ${secret}`),
  });
  class CapturingLogger {
    constructor() {
      this.calls = [];
    }

    warn(message, meta) {
      this.calls.push({ message, meta });
    }
  }
  const capturingLogger = new CapturingLogger();
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'cli_mcp_app',
      LARK_APP_SECRET: secret,
      AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
    },
    client,
    cwd: dir,
    inboxNow: clock.now,
    now: () => new Date(clock.value).toISOString(),
    logger: capturingLogger,
    storePath: path.join(dir, 'store-race.json'),
  });
  const parsed = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    chat_id: 'oc_test_chat',
    ack_message_id: 'om_mcp_race',
    ack_lease_id: claimed.lease_id,
  });
  assert.equal(parsed.result.isError, false, parsed.raw);
  assert.equal(parsed.payload.ok, true);
  assert.equal(parsed.payload.message_id, 'om_mcp_sent');
  assert.deepEqual(parsed.payload.ack, {
    ok: false,
    message_id: 'om_mcp_race',
    code: 'INBOX_LEASE_EXPIRED',
  });
  assert.ok(
    (parsed.payload.warnings ?? []).some(
      (warning) =>
        warning.code === 'INBOUND_ACK_FAILED' &&
        warning.message_id === 'om_mcp_race' &&
        warning.ack_code === 'INBOX_LEASE_EXPIRED',
    ),
  );
  assert.equal(parsed.payload.reaction.ok, false);
  assert.equal(parsed.payload.reaction.added, 1);
  assert.equal(parsed.raw.includes(secret), false, 'secret must be scrubbed from reaction errors');
  assert.ok(capturingLogger.calls.length > 0, 'reaction warning still reaches a non-plain duck-typed logger');
  assert.equal(
    JSON.stringify(capturingLogger.calls).includes(secret),
    false,
    'secret must be scrubbed before reaching a caller-supplied logger',
  );
  assert.equal(calls.create.length, 1, 'no duplicate card send');
  assert.equal(inbox.recordFor('om_mcp_race').state, 'in_flight');
});

test('V11-T4: template-mode live ACK preserves ack/reaction sanitization and non-JSON output lines', async (t) => {
  const dir = tmpDir(t);
  const inputFile = path.join(dir, 'pr-review-input.json');
  fs.writeFileSync(inputFile, JSON.stringify(baseInput({ request_id: 'req_tpl_ack_1' })), 'utf8');
  const inboxDir = path.join(dir, 'inbox');
  const clock = makeClock();
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_tpl', 'oc_tpl', clock.value);
  const storePath = path.join(dir, 'store.json');
  const { client, calls } = makeClient({
    createResult: () => ({ code: 0, data: { message_id: 'om_tpl_sent' } }),
  });
  const io = captureIo();
  const code = await main(
    [
      '--template',
      'pr-review',
      '--request',
      inputFile,
      '--chat-id',
      'oc_test_chat',
      '--store',
      storePath,
      '--json',
      '--ack-message-id',
      'om_tpl',
    ],
    {
      env: ackEnv(inboxDir),
      client,
      stdout: io.stdout,
      stderr: io.stderr,
      inboxNow: clock.now,
      now: () => new Date(clock.value).toISOString(),
    },
  );
  assert.equal(code, 0, io.err);
  const result = JSON.parse(io.out);
  assert.equal(result.ok, true);
  assert.equal(result.message_id, 'om_tpl_sent');
  assert.deepEqual(result.ack, { ok: true, message_id: 'om_tpl', status: 'acked' });
  assert.deepEqual(result.reaction, { ok: true, removed: 1, added: 1, errors: [] });
  assert.equal(inbox.recordFor('om_tpl').state, 'acked');
  assert.equal(calls.create.length, 1);
  assert.equal(calls.lists.length, 1);

  // Non-JSON output prints the baseline line plus the additive ACK line.
  dispatchReady(inbox, 'om_tpl_text', 'oc_tpl_text', clock.value);
  const textIo = captureIo();
  const textCode = await main(
    [
      '--request',
      writeRequest(dir),
      '--chat-id',
      'oc_test_chat',
      '--store',
      path.join(dir, 'store-text.json'),
      '--ack-message-id',
      'om_tpl_text',
      '--no-reaction',
    ],
    {
      env: ackEnv(inboxDir),
      client,
      stdout: textIo.stdout,
      stderr: textIo.stderr,
      inboxNow: clock.now,
      now: () => new Date(clock.value).toISOString(),
    },
  );
  assert.equal(textCode, 0, textIo.err);
  assert.match(textIo.out, /Sent decision card req_ack_1/);
  assert.match(textIo.out, /Inbound ACK: acked/);
  assert.equal(inbox.recordFor('om_tpl_text').state, 'acked');
});

test('V11-T4 (R1): invalid ack flags exit 2 before default chat resolution or any fs access', async (t) => {
  const dir = tmpDir(t);
  const requestFile = writeRequest(dir);
  for (const argv of [
    ['--request', requestFile, '--ack-message-id', '   '],
    ['--request', requestFile, '--ack-lease-id', 'lease_1'],
    ['--request', requestFile, '--ack-message-id', 'om_1', '--ack-lease-id', 'l'.repeat(129)],
  ]) {
    let fsCalls = 0;
    const io = captureIo();
    const code = await main(argv, {
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      existsSync: () => {
        fsCalls += 1;
        return false;
      },
      readFileSync: () => {
        fsCalls += 1;
        return '';
      },
    });
    assert.equal(code, 2, argv.join(' '));
    assert.equal(fsCalls, 0, `no default chat fs read for ${argv.join(' ')}`);
    assert.match(io.err, /INVALID_MESSAGE_ID|INVALID_LEASE_ID|--ack-lease-id requires --ack-message-id/);
  }
  // Lazy default chat resolution still works for valid sends.
  const parsed = parseDecisionSendArgs(['--request', 'request.json'], {
    resolveDefaultChatId: () => 'oc_default_chat',
  });
  assert.equal(parsed.chatId, 'oc_default_chat');
});

test('V11-T4 (R1): MCP channel init failure after preflight reports skipped ack and leaves inbox untouched', async (t) => {
  const dir = tmpDir(t);
  const start = 1_700_000_000_000;
  const clock = makeClock(start);
  const inboxDir = path.join(dir, 'inbox');
  const inbox = createInboundInbox({ dir: inboxDir, now: clock.now, scrubber: (text) => text });
  dispatchReady(inbox, 'om_channel_fail', 'oc_channel_fail', clock.value);
  const server = createMcpServer({
    env: {
      LARK_APP_ID: 'cli_mcp_app',
      LARK_APP_SECRET: 'mcp_secret_value',
      AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
    },
    cwd: dir,
    inboxNow: clock.now,
    sdk: {
      Client: class {
        constructor() {
          throw new Error('sdk init failed');
        }
      },
    },
    storePath: path.join(dir, 'store.json'),
  });
  const parsed = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: baseInput(),
    chat_id: 'oc_test_chat',
    ack_message_id: 'om_channel_fail',
  });
  assert.equal(parsed.result.isError ?? parsed.payload.ok === false, true);
  assert.equal(parsed.payload.ok, false);
  assert.equal(parsed.payload.code, 'CHANNEL_INIT_ERROR');
  assert.deepEqual(parsed.payload.ack, { ok: false, skipped: true, reason: 'send_failed' });
  assert.equal(inbox.recordFor('om_channel_fail').state, 'dispatched');
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), false);
});
