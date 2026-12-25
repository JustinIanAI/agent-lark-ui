import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runInboxCli } from '../src/cli-inbox.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
      return true;
    },
    get text() {
      return text;
    },
  };
}

async function run(args, io = {}) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInboxCli(args, {
    stdout,
    stderr,
    env: {},
    cwd: io.cwd ?? process.cwd(),
    ...io,
    ...(io.stdout ? { stdout: io.stdout } : { stdout }),
    ...(io.stderr ? { stderr: io.stderr } : { stderr }),
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function record(messageId, chatId, extra = {}) {
  return {
    message_id: messageId,
    chat_id: chatId,
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: `text ${messageId}`,
    ...extra,
  };
}

function makeInbox(dir, now = () => 1_700_000_000_000) {
  return createInboundInbox({
    dir,
    now,
    scrubber: (text) =>
      String(text)
        .replaceAll('cli-secret-sentinel', '[redacted]')
        .replaceAll('https://open.feishu.cn/hook/sentinel', '[redacted]'),
    ackTimeoutMs: 60_000,
    coalesceMs: 0,
  });
}

function addReady(inbox, messageId, chatId, at = 1_700_000_000_000) {
  inbox.enqueue(record(messageId, chatId));
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { text: `text ${messageId}`, at });
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    out[name] = stat.isDirectory()
      ? snapshotDir(file)
      : { mtimeMs: stat.mtimeMs, content: fs.readFileSync(file, 'utf8') };
  }
  return out;
}

function writeEnv(dir, lines) {
  const envFile = path.join(dir, 'lark.env');
  fs.writeFileSync(envFile, `${lines.join('\n')}\n`);
  return envFile;
}

test('inbox CLI: help/usage exit 0 and bad invocations exit 2 with no stdout', async (t) => {
  for (const args of [['--help'], ['-h'], ['pull', '--help'], ['ack', '-h'], ['help']]) {
    const result = await run(args, { cwd: tempDir(t) });
    assert.equal(result.code, 0, args.join(' '));
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Usage: agent-lark-ui inbox <pull\|ack> \[options\]/);
    assert.match(result.stdout, /agent-lark-ui inbox pull \[--chat-id <id>\]/);
    assert.match(result.stdout, /agent-lark-ui inbox ack --message-id <id>/);
  }
  for (const args of [[], ['bogus'], ['pull', '--bogus'], ['ack', '--bogus'], ['pull', 'extra'], ['ack', 'extra']]) {
    const result = await run(args, { cwd: tempDir(t) });
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^agent-lark-ui inbox: /);
  }
});

test('inbox CLI pull: --peek/--claim conflict, --chat-id and mode-dependent --limit validation', async (t) => {
  const cwd = tempDir(t);
  const cases = /** @type {any[]} */ ([
    [['pull', '--peek', '--claim'], /mutually exclusive/],
    [['pull', '--chat-id'], /requires a value/],
    [['pull', '--chat-id='], /requires a value/],
    [['pull', '--chat-id', 'a', '--chat-id', 'b'], /duplicate --chat-id/],
    [['pull', '--chat-id', 'bad id'], /invalid --chat-id/],
    [['pull', '--chat-id', 'x'.repeat(129)], /invalid --chat-id/],
    [['pull', '--limit'], /requires a value/],
    [['pull', '--limit', 'abc'], /integer/],
    [['pull', '--limit', '1.5'], /integer/],
    [['pull', '--limit', '0'], /between 1 and 500/],
    [['pull', '--limit', '501'], /between 1 and 500/],
    [['pull', '--peek', '--limit', '501'], /between 1 and 500/],
    [['pull', '--limit', '500', '--limit', '2'], /duplicate --limit/],
    [['pull', '--claim', '--limit', '0'], /between 1 and 50/],
    [['pull', '--claim', '--limit', '51'], /between 1 and 50/],
    [['pull', '--claim', '--limit', '1.2'], /integer/],
  ]);
  for (const [args, pattern] of cases) {
    const result = await run(args, { cwd });
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern, args.join(' '));
  }
  // valid boundary limits on an empty inbox
  const peekMax = await run(['pull', '--peek', '--limit', '500', '--json'], { cwd, env: {} });
  assert.equal(peekMax.code, 2, 'zero-credential missing inbox still exits 2');
  assert.match(peekMax.stderr, /INBOX_NOT_CONFIGURED/);
});

test('inbox CLI ack: id parsing/validation exits 2 before config load or writes', async (t) => {
  const cwd = tempDir(t);
  const missingDir = path.join(cwd, 'never-created');
  const env = { AGENT_LARK_INBOUND_INBOX_DIR: missingDir };
  const tooMany = Array.from({ length: 501 }, (_, i) => `om_${i}`).join(',');
  const cases = /** @type {any[]} */ ([
    [['ack'], /at least one message id/],
    [['ack', '--message-id'], /requires a value/],
    [['ack', '--message-id='], /requires a value/],
    [['ack', '--message-id', ''], /requires a value/],
    [['ack', '--message-id', 'x'.repeat(257)], /invalid --message-id/],
    [['ack', '--message-id', 'om\u0001bad'], /invalid --message-id/],
    [['ack', '--message-id', '   '], /invalid --message-id/],
    [['ack', '--message-ids', 'om_1,,om_2'], /invalid --message-ids/],
    [['ack', '--message-ids', 'om_1,'], /invalid --message-ids/],
    [['ack', '--message-ids', ''], /requires a value/],
    [['ack', '--message-id', 'om_1', '--lease-id'], /requires a value/],
    [['ack', '--message-id', 'om_1', '--lease-id', '   '], /invalid --lease-id/],
    [['ack', '--message-id', 'om_1', '--lease-id', 'a\u0001b'], /invalid --lease-id/],
    [['ack', '--message-id', 'om_1', '--lease-id', 'x'.repeat(129)], /invalid --lease-id/],
    [['ack', '--message-id', 'om_1', '--lease-id', 'l1', '--lease-id', 'l2'], /duplicate --lease-id/],
    [['ack', '--message-ids', tooMany], /at most 500/],
    [['ack', '--message-id', 'om_1', '--json', '--json'], null],
  ]);
  for (const [args, pattern] of cases) {
    if (pattern === null) continue;
    const result = await run(args, { cwd, env });
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, pattern, args.join(' '));
    assert.equal(fs.existsSync(missingDir), false, 'invalid args must not create inbox dir');
  }
  // bad args fail before env-file resolution errors
  const badArgs = await run(['ack', '--message-ids', 'om_1,'], {
    cwd,
    env: {},
    envFile: path.join(cwd, 'missing.env'),
  });
  assert.equal(badArgs.code, 2);
  assert.match(badArgs.stderr, /invalid --message-ids/);
  assert.equal(badArgs.stderr.includes('Env file not found'), false);
});

test('inbox CLI: missing inbox config exits 2 INBOX_NOT_CONFIGURED with zero credentials', async (t) => {
  const cwd = tempDir(t);
  const envFile = writeEnv(cwd, ['# no credentials, no inbox dir']);
  for (const args of [
    ['pull', '--peek'],
    ['pull', '--claim', '--json'],
    ['ack', '--message-id', 'om_1', '--json'],
  ]) {
    const result = await run(args, { cwd, env: {}, envFile });
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set\./);
  }
  const missingEnv = await run(['pull', '--peek', '--json', '--env-file', path.join(cwd, 'nope.env')], {
    cwd,
    env: {},
  });
  assert.equal(missingEnv.code, 2);
  assert.match(missingEnv.stderr, /Env file not found/);
});

test('inbox CLI pull --json peek is read-only, shaped exactly, filters and truncates', async (t) => {
  const cwd = tempDir(t);
  const inboxDir = path.join(cwd, 'inbox');
  const inbox = makeInbox(inboxDir);
  const t0 = 1_700_000_000_000;
  addReady(inbox, 'om_b', 'oc_1', t0);
  addReady(inbox, 'om_a', 'oc_1', t0);
  inbox.enqueue(record('om_pending', 'oc_1'));
  addReady(inbox, 'om_c', 'oc_2', t0);
  inbox.enqueue(record('om_acked', 'oc_3'));
  inbox.markDeadLetter(['om_acked'], { at: t0, error: 'dead' });
  const before = snapshotDir(inboxDir);
  const env = { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir };

  const peeked = await run(['pull', '--json'], { cwd, env, now: () => t0 });
  assert.equal(peeked.code, 0, peeked.stderr);
  assert.equal(peeked.stderr, '');
  assert.equal(peeked.stdout.endsWith('\n'), true);
  assert.equal(peeked.stdout.trim().split('\n').length, 1);
  const payload = JSON.parse(peeked.stdout);
  assert.deepEqual(Object.keys(payload), ['ok', 'mode', 'batches', 'total_batches', 'truncated']);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'peek');
  assert.equal(payload.truncated, false);
  assert.equal(payload.total_batches, 3);
  const main = payload.batches.filter((batch) => batch.claimable);
  assert.equal(main.length, 2);
  assert.deepEqual(main[0].message_ids, ['om_a', 'om_b']);
  assert.deepEqual(main[1].message_ids, ['om_c']);
  const previewOnly = payload.batches.find((batch) => !batch.claimable);
  assert.equal(previewOnly.batch_id, null);
  assert.deepEqual(previewOnly.message_ids, ['om_pending']);
  assert.deepEqual(snapshotDir(inboxDir), before, 'peek left inbox files/mtimes untouched');
  assert.equal(peeked.stdout.includes(inboxDir), false);

  const filtered = await run(['pull', '--peek', '--chat-id', 'oc_2', '--json'], { cwd, env });
  const filteredPayload = JSON.parse(filtered.stdout);
  assert.equal(filteredPayload.batches.length, 1);
  assert.equal(filteredPayload.batches[0].chat_id, 'oc_2');
  assert.equal(filteredPayload.total_batches, 1);

  const truncated = await run(['pull', '--peek', '--limit', '1', '--json'], { cwd, env });
  const truncatedPayload = JSON.parse(truncated.stdout);
  assert.equal(truncatedPayload.batches.length, 1);
  assert.equal(truncatedPayload.total_batches, 3);
  assert.equal(truncatedPayload.truncated, true);

  const human = await run(['pull'], { cwd, env });
  assert.equal(human.code, 0, human.stderr);
  const lines = human.stdout.trim().split('\n');
  assert.equal(lines[0], 'peek: 3 batch(es), showing 3, truncated=false');
  assert.match(lines[1], /^- oc_1 [0-9a-f]{64} received \(2\): om_a,om_b$/);
  assert.match(lines[2], /^- oc_2 [0-9a-f]{64} received \(1\): om_c$/);
  assert.equal(lines[3], '- oc_1 null received (1): om_pending');

  // peek on a nonexistent dir creates nothing
  const absentDir = path.join(cwd, 'absent');
  const absent = await run(['pull', '--json'], {
    cwd,
    env: { AGENT_LARK_INBOUND_INBOX_DIR: absentDir },
  });
  assert.equal(absent.code, 0, absent.stderr);
  assert.deepEqual(JSON.parse(absent.stdout), {
    ok: true,
    mode: 'peek',
    batches: [],
    total_batches: 0,
    truncated: false,
  });
  assert.equal(fs.existsSync(absentDir), false);
});

test('inbox CLI pull --claim: shared lease whole group, sorted chat order, human output and scrub', async (t) => {
  const cwd = tempDir(t);
  const inboxDir = path.join(cwd, 'inbox');
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(inboxDir, () => t0);
  addReady(inbox, 'om_b', 'oc_2', t0);
  addReady(inbox, 'om_a', 'oc_2', t0);
  addReady(inbox, 'om_c', 'oc_1', t0);
  const env = {
    AGENT_LARK_INBOUND_INBOX_DIR: inboxDir,
    AGENT_LARK_INBOUND_COALESCE_MS: '0',
    LARK_APP_ID: 'cli_app_id',
    LARK_APP_SECRET: 'cli-secret-sentinel',
    AGENT_WEBHOOK_URL: 'https://open.feishu.cn/hook/sentinel',
  };

  const first = await run(['pull', '--claim', '--json'], { cwd, env, now: () => t0 });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stderr, '');
  const payload = JSON.parse(first.stdout);
  assert.deepEqual(Object.keys(payload), ['ok', 'mode', 'batches', 'claimed_count']);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'claim');
  assert.equal(payload.claimed_count, 1);
  const batch = payload.batches[0];
  assert.equal(batch.chat_id, 'oc_1');
  assert.deepEqual(
    batch.records.map((rec) => rec.message_id),
    ['om_c'],
  );
  assert.equal(batch.lease_expires_at, t0 + 60_000);
  for (const rec of batch.records) {
    assert.equal(rec.state, 'in_flight');
    assert.equal(rec.attempts, 1);
    assert.equal(rec.lease_id, batch.lease_id);
    assert.equal(rec.batch_id, batch.batch_id);
  }
  for (const hidden of ['cli-secret-sentinel', 'cli_app_id', inboxDir]) {
    assert.equal(first.stdout.includes(hidden), false, `JSON leaked ${hidden}`);
  }

  const second = await run(['pull', '--claim', '--limit', '50', '--json'], { cwd, env, now: () => t0 });
  assert.equal(second.code, 0, second.stderr);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.claimed_count, 1);
  assert.equal(secondPayload.batches[0].chat_id, 'oc_2');
  assert.deepEqual(
    secondPayload.batches[0].records.map((rec) => rec.message_id),
    ['om_a', 'om_b'],
  );
  assert.equal(secondPayload.batches[0].lease_expires_at, t0 + 60_000);
  // whole group shares one lease_id / batch_id and deterministic order
  const records = secondPayload.batches[0].records;
  assert.equal(records[0].lease_id, records[1].lease_id);
  assert.equal(records[0].batch_id, records[1].batch_id);

  const third = await run(['pull', '--claim', '--json'], { cwd, env, now: () => t0 });
  assert.equal(third.code, 0);
  assert.deepEqual(JSON.parse(third.stdout), {
    ok: true,
    mode: 'claim',
    batches: [],
    claimed_count: 0,
  });

  // human claim output on a fresh inbox
  const humanDir = path.join(cwd, 'human-inbox');
  const humanInbox = makeInbox(humanDir, () => t0);
  addReady(humanInbox, 'om_h', 'oc_h', t0);
  const human = await run(['pull', '--claim', '--limit', '2'], {
    cwd,
    env: { AGENT_LARK_INBOUND_INBOX_DIR: humanDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' },
    now: () => t0,
  });
  assert.equal(human.code, 0, human.stderr);
  const lines = human.stdout.trim().split('\n');
  assert.equal(lines[0], 'claimed: 1 batch(es)');
  assert.match(lines[1], /^- oc_h [0-9a-f]{64} lease=[0-9a-f-]+ lease_expires_at=1700000060000: om_h$/);
});

test('inbox CLI ack: lease-fenced in_flight, idempotent repeat, mixed buckets and exit codes', async (t) => {
  const cwd = tempDir(t);
  const inboxDir = path.join(cwd, 'inbox');
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(inboxDir, () => t0);
  addReady(inbox, 'om_inflight', 'oc_a', t0);
  const env = { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir, AGENT_LARK_INBOUND_COALESCE_MS: '0' };

  const claim = await run(['pull', '--claim', '--json'], { cwd, env, now: () => t0 });
  const lease = JSON.parse(claim.stdout).batches[0].lease_id;

  const missingLease = await run(['ack', '--message-id', 'om_inflight', '--json'], {
    cwd,
    env,
    now: () => t0 + 10,
  });
  assert.equal(missingLease.code, 1);
  const missingPayload = JSON.parse(missingLease.stdout);
  assert.deepEqual(Object.keys(missingPayload), [
    'ok',
    'mode',
    'acked',
    'already_acked',
    'received',
    'in_flight',
    'dead_letter',
    'recalled',
    'unknown',
    'errors',
  ]);
  assert.equal(missingPayload.ok, false);
  assert.equal(missingPayload.mode, 'ack');
  assert.deepEqual(missingPayload.in_flight, ['om_inflight']);
  assert.deepEqual(missingPayload.errors, [{ message_id: 'om_inflight', code: 'INBOX_LEASE_REQUIRED' }]);
  assert.equal(inbox.recordFor('om_inflight').state, 'in_flight');

  const wrongLease = await run(['ack', '--message-id', 'om_inflight', '--lease-id', 'wrong', '--json'], {
    cwd,
    env,
    now: () => t0 + 10,
  });
  assert.equal(wrongLease.code, 1);
  assert.match(wrongLease.stdout, /INBOX_LEASE_MISMATCH/);

  const expired = await run(['ack', '--message-id', 'om_inflight', '--lease-id', lease, '--json'], {
    cwd,
    env,
    now: () => t0 + 60_000,
  });
  assert.equal(expired.code, 1);
  assert.match(expired.stdout, /INBOX_LEASE_EXPIRED/);

  const ok = await run(['ack', '--message-id', 'om_inflight', '--lease-id', lease, '--json'], {
    cwd,
    env,
    now: () => t0 + 20,
  });
  assert.equal(ok.code, 0, ok.stderr);
  const okPayload = JSON.parse(ok.stdout);
  assert.equal(okPayload.ok, true);
  assert.deepEqual(okPayload.acked, ['om_inflight']);
  assert.deepEqual(okPayload.errors, []);
  assert.equal(inbox.recordFor('om_inflight').state, 'acked');
  assert.equal(inbox.recordFor('om_inflight').acked_at, t0 + 20);

  const repeat = await run(['ack', '--message-ids', 'om_inflight', '--lease-id', lease, '--json'], {
    cwd,
    env,
    now: () => t0 + 30,
  });
  assert.equal(repeat.code, 0, repeat.stderr);
  const repeatPayload = JSON.parse(repeat.stdout);
  assert.equal(repeatPayload.ok, true);
  assert.deepEqual(repeatPayload.already_acked, ['om_inflight']);

  // Mixed buckets: dispatched, received, dead_letter, unknown + dedupe order
  addReady(inbox, 'om_d1', 'oc_b', t0);
  addReady(inbox, 'om_d2', 'oc_c', t0);
  for (const id of ['om_d1', 'om_d2']) {
    const batch = inbox.claimBatch(inbox.recordFor(id).chat_id, { at: t0 })[0];
    inbox.markDispatched([id], { batchId: batch.batch_id, at: t0 });
  }
  inbox.enqueue(record('om_received', 'oc_d'));
  inbox.enqueue(record('om_dead', 'oc_e'));
  inbox.markDeadLetter(['om_dead'], { at: t0, error: 'dead' });

  const mixed = await run(
    [
      'ack',
      '--message-ids',
      'om_d2,om_received',
      '--message-id',
      'om_d1',
      '--message-id',
      'om_d2',
      '--message-id',
      'om_dead',
      '--message-id',
      'om_missing',
      '--json',
    ],
    { cwd, env, now: () => t0 + 50 },
  );
  assert.equal(mixed.code, 1);
  const mixedPayload = JSON.parse(mixed.stdout);
  assert.equal(mixedPayload.ok, false);
  assert.deepEqual(mixedPayload.acked, ['om_d2', 'om_d1']);
  assert.deepEqual(mixedPayload.received, ['om_received']);
  assert.deepEqual(mixedPayload.dead_letter, ['om_dead']);
  assert.deepEqual(mixedPayload.unknown, ['om_missing']);
  assert.deepEqual(mixedPayload.errors, [{ message_id: 'om_received', code: 'INBOX_INVALID_TRANSITION' }]);

  // Human output
  const humanDir = path.join(cwd, 'human-inbox');
  const humanInbox = makeInbox(humanDir, () => t0);
  addReady(humanInbox, 'om_h', 'oc_h', t0);
  const humanBatch = humanInbox.claimBatch('oc_h', { at: t0 })[0];
  humanInbox.markDispatched(['om_h'], { batchId: humanBatch.batch_id, at: t0 });
  const human = await run(['ack', '--message-id', 'om_h'], {
    cwd,
    env: { AGENT_LARK_INBOUND_INBOX_DIR: humanDir },
    now: () => t0 + 1,
  });
  assert.equal(human.code, 0, human.stderr);
  const lines = human.stdout.trim().split('\n');
  assert.equal(
    lines[0],
    'ack: ok=true acked=1 already_acked=0 received=0 in_flight=0 dead_letter=0 recalled=0 unknown=0 errors=0',
  );
  assert.equal(lines[1], '- acked: om_h');
  assert.equal(lines[6], '- recalled: ');
  assert.equal(human.stdout.includes(humanDir), false);
});

test('inbox CLI ack reports recalled message IDs in both --json and text output', async (t) => {
  const cwd = tempDir(t);
  const inboxDir = path.join(cwd, 'inbox-recalled');
  const t0 = 1_700_000_000_000;
  const inbox = makeInbox(inboxDir, () => t0);
  addReady(inbox, 'om_recalled_1', 'oc_r', t0);
  inbox.markRecalled('om_recalled_1', {
    at: t0 + 5,
    recallType: 'message_owner',
    source: 'im.message.recalled_v1',
  });
  const env = { AGENT_LARK_INBOUND_INBOX_DIR: inboxDir };

  const jsonRes = await run(['ack', '--message-id', 'om_recalled_1', '--json'], {
    cwd,
    env,
    now: () => t0 + 10,
  });
  assert.equal(jsonRes.code, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'ack');
  assert.deepEqual(payload.acked, []);
  assert.deepEqual(payload.recalled, ['om_recalled_1']);
  assert.deepEqual(payload.errors, []);

  const textRes = await run(['ack', '--message-id', 'om_recalled_1'], {
    cwd,
    env,
    now: () => t0 + 10,
  });
  assert.equal(textRes.code, 0, textRes.stderr);
  const lines = textRes.stdout.trim().split('\n');
  assert.equal(
    lines[0],
    'ack: ok=true acked=0 already_acked=0 received=0 in_flight=0 dead_letter=0 recalled=1 unknown=0 errors=0',
  );
  assert.ok(lines.includes('- recalled: om_recalled_1'), `expected recalled line in:\n${textRes.stdout}`);
});

test('inbox CLI --env-file and unified CLI routing/help forward to inbox', async (t) => {
  const cwd = tempDir(t);
  const inboxDir = path.join(cwd, 'inbox');
  const inbox = makeInbox(inboxDir);
  addReady(inbox, 'om_1', 'oc_1');
  const envFile = writeEnv(cwd, [
    `AGENT_LARK_INBOUND_INBOX_DIR=${inboxDir}`,
    '# zero credentials are allowed for inbox commands',
  ]);

  const direct = await run(['pull', '--json', '--env-file', envFile], { cwd, env: {} });
  assert.equal(direct.code, 0, direct.stderr);
  assert.equal(JSON.parse(direct.stdout).total_batches, 1);

  const unifiedLeading = async (argv) => {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runAgentLarkUi(argv, { env: {}, cwd, stdout, stderr });
    return { code, stdout: stdout.text, stderr: stderr.text };
  };
  const routed = await unifiedLeading(['--env-file', envFile, 'inbox', 'pull', '--json']);
  assert.equal(routed.code, 0, routed.stderr);
  assert.equal(JSON.parse(routed.stdout).ok, true);

  const routedTrailing = await unifiedLeading(['inbox', 'pull', '--json', '--env-file', envFile]);
  assert.equal(routedTrailing.code, 0, routedTrailing.stderr);
  assert.equal(JSON.parse(routedTrailing.stdout).ok, true);

  const help = await unifiedLeading(['help', 'inbox']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: agent-lark-ui inbox <pull\|ack> \[options\]/);

  const topHelp = await unifiedLeading(['--help']);
  assert.equal(topHelp.code, 0);
  assert.match(topHelp.stdout, /inbox\s+Pull or ACK durable inbound inbox batches/);

  const conflict = await unifiedLeading(['--env-file', envFile, 'inbox', 'pull', '--env-file', envFile]);
  assert.equal(conflict.code, 2);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /agent-lark-ui: duplicate --env-file/);

  const moduleConflict = await run(['pull', '--env-file', envFile, '--env-file', envFile], {
    cwd,
    env: {},
  });
  assert.equal(moduleConflict.code, 2);
  assert.equal(moduleConflict.stdout, '');
  assert.match(moduleConflict.stderr, /^agent-lark-ui inbox: duplicate --env-file/);
});
