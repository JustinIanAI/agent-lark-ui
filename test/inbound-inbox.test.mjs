import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  ackInboundMessages,
  createInboundInbox,
  InboundInboxError,
  INBOUND_MAX_RECORD_BYTES,
} from '../src/inbound-inbox.mjs';

/** Deterministic clock for reproducible tests (constant unless stepped). */
function fixedNow(startMs = 1_700_000_000_000) {
  let t = startMs;
  return () => {
    const value = t;
    t += 1;
    return value;
  };
}

function scrubber(text) {
  return String(text)
    .replace(/https:\/\/agent\.example\.com\/api\/hooks\/lark\/top-secret-token/g, '[redacted]')
    .replace(/app-secret-value/g, '[redacted]')
    .replace(/cli_test/g, '[redacted]');
}

function inboxDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-inbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseRecord(overrides = {}) {
  return {
    message_id: 'om_1',
    chat_id: 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: 'hello',
    root_id: '',
    parent_id: '',
    raw_content: JSON.stringify({ text: 'hello' }),
    mentions: [],
    ...overrides,
  };
}

/**
 * @param {any} t
 * @param {{ maxRetries?: number, now?: () => number, coalesceMs?: number }} [options]
 */
function makeInbox(t, { maxRetries = 5, now, coalesceMs = 0 } = {}) {
  const dir = inboxDir(t);
  return {
    dir,
    inbox: createInboundInbox({
      dir,
      now: now ?? fixedNow(),
      scrubber,
      maxRetries,
      coalesceMs,
    }),
  };
}

function recordFiles(dir) {
  const dirs = [path.join(dir, 'active'), path.join(dir, 'terminal'), dir];
  const out = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      if (/^i-[0-9a-f]{64}\.r\d{6}\.json$/.test(name)) {
        out.push(path.relative(dir, path.join(d, name)));
      }
    }
  }
  return out.sort();
}

function hashedName(messageId, rev = 1) {
  const digest = createHash('sha256')
    .update(JSON.stringify([messageId]))
    .digest('hex');
  return `i-${digest}.r${String(rev).padStart(6, '0')}.json`;
}

function readHighest(dir, messageId) {
  const prefix = `i-${createHash('sha256')
    .update(JSON.stringify([messageId]))
    .digest('hex')}.r`;
  const dirs = [path.join(dir, 'active'), path.join(dir, 'terminal'), dir];
  const matches = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      if (name.startsWith(prefix)) {
        const rev = Number(/\.r(\d{6})\.json$/.exec(name)?.[1] ?? 0);
        matches.push({ rev, filePath: path.join(d, name) });
      }
    }
  }
  matches.sort((a, b) => a.rev - b.rev);
  const last = matches[matches.length - 1];
  return last ? JSON.parse(fs.readFileSync(last.filePath, 'utf8')) : null;
}

function markReady(inbox, messageId, text) {
  inbox.claimEnrichment(messageId);
  return inbox.completeEnrichment(messageId, { text: text ?? inbox.recordFor(messageId).text });
}

test('S1-T1: createInboundInbox without a scrubber throws INBOX_SCRUBBER_REQUIRED', (t) => {
  const dir = inboxDir(t);
  assert.throws(
    () => createInboundInbox({ dir, now: fixedNow() }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_SCRUBBER_REQUIRED',
  );
  assert.throws(
    () => createInboundInbox({ dir, now: fixedNow(), scrubber: null }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_SCRUBBER_REQUIRED',
  );
});

test('S1-T1: the inbox directory is created 0700 and records are written 0600', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());

  assert.equal(fs.statSync(inbox.dir).mode & 0o777, 0o700);
  const file = recordFiles(inbox.dir)[0];
  assert.equal(fs.statSync(path.join(inbox.dir, file)).mode & 0o777, 0o600);
});

test('S1-T1: enqueue writes one revision file and returns the received record', (t) => {
  const { inbox } = makeInbox(t);
  const record = inbox.enqueue(baseRecord());

  assert.equal(record.state, 'received');
  assert.equal(record.enrichment, 'pending');
  assert.equal(record.attempts, 0);
  assert.equal(record.max_retries, 5);
  assert.equal(record.state_version, 1);
  assert.equal(record.batch_id, null);
  assert.equal(record.received_at, 1_700_000_000_000);
  assert.equal(record.inbox_version, 1);
  assert.deepEqual(recordFiles(inbox.dir), [path.join('active', hashedName('om_1'))]);
});

test('S1-T1: enqueue is idempotent by message_id (one file, same record)', (t) => {
  const { inbox } = makeInbox(t);
  const first = inbox.enqueue(baseRecord());
  const second = inbox.enqueue(baseRecord({ text: 'changed but ignored' }));

  assert.equal(recordFiles(inbox.dir).length, 1);
  assert.equal(second.state_version, 1);
  assert.equal(second.message_id, first.message_id);
});

test('S1-T1: message_id shape validation throws INBOX_INVALID_MESSAGE_ID before any write', (t) => {
  const { inbox } = makeInbox(t);
  for (const bad of ['', '   ', 'x'.repeat(257), 'bad\nid', 'bad\u0000id', null, 42]) {
    assert.throws(
      () => inbox.enqueue(baseRecord({ message_id: bad })),
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_MESSAGE_ID',
      `message_id=${JSON.stringify(bad)}`,
    );
  }
  assert.deepEqual(recordFiles(inbox.dir), []);
  for (const name of ['watermark.json', 'watermarks', '.tmp-anything']) {
    assert.equal(fs.existsSync(path.join(inbox.dir, name)), false);
  }
});

test('S1-T1: full migration matrix — legal transitions (P1-1)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');

  const claimed = inbox.claimBatch('oc_1');
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].state, 'in_flight');
  assert.ok(claimed[0].lease_id);
  assert.ok(claimed[0].lease_expires_at > claimed[0].received_at);

  const dispatched = inbox.markDispatched(['om_1']);
  assert.equal(dispatched.state, 'dispatched');
  assert.equal(dispatched.batch_id, inbox.batchIdFor('oc_1', ['om_1']));
  assert.equal(inbox.batchKeyFor('oc_1', ['om_1']), `inbound:${inbox.batchIdFor('oc_1', ['om_1'])}`);
  assert.ok(dispatched.dispatched_at > 0);

  const acked = inbox.ack(['om_1']);
  assert.equal(acked.state, 'acked');
  assert.ok(acked.acked_at > 0);
});

test('S1-T1: illegal transitions throw INBOX_INVALID_TRANSITION', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');

  assert.throws(
    () => inbox.markDispatched(['om_1']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  assert.throws(
    () => inbox.ack(['om_1']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1']);
  inbox.ack(['om_1']);
  assert.throws(
    () => inbox.markDeadLetter(['om_1'], { error: 'late' }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
});

test('S1-T1: ack is idempotent on an already-acked record; unknown id throws', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');
  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1']);
  inbox.ack(['om_1']);
  const again = inbox.ack(['om_1']);
  assert.equal(again.state, 'acked');

  assert.throws(
    () => inbox.ack(['om_missing']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_RECORD_NOT_FOUND',
  );
});

test('S1-T1: releaseClaim and reclaimExpiredLease return in_flight to received', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');
  inbox.claimBatch('oc_1');
  const released = inbox.releaseClaim(['om_1']);
  assert.equal(released.state, 'received');
  assert.equal(released.attempts, 1);

  inbox.claimBatch('oc_1');
  const reclaimed = inbox.reclaimExpiredLease({ at: 1_700_000_600_000 });
  assert.equal(reclaimed[0].state, 'received');
});

test('S1-T1: markDeadLetter is terminal from received/in_flight/dispatched', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const dead = inbox.markDeadLetter(['om_1'], { error: 'gave up' });
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.dead_letter_at > 0, true);

  const second = makeInbox(t);
  second.inbox.enqueue(baseRecord());
  markReady(second.inbox, 'om_1');
  second.inbox.claimBatch('oc_1');
  assert.equal(second.inbox.markDeadLetter(['om_1'], { error: 'crash' }).state, 'dead_letter');

  const third = makeInbox(t);
  third.inbox.enqueue(baseRecord());
  markReady(third.inbox, 'om_1');
  third.inbox.claimBatch('oc_1');
  third.inbox.markDispatched(['om_1']);
  assert.equal(third.inbox.markDeadLetter(['om_1'], { error: 'timeout' }).state, 'dead_letter');
});

test('S1-T1: two REAL concurrent writers — exactly one revision survives (P0-1)', async (t) => {
  const dir = inboxDir(t);
  const nowA = fixedNow();
  const nowB = () => 1_700_000_000_000;
  const a = createInboundInbox({ dir, now: nowA, scrubber, maxRetries: 5 });
  let bScanCount = 0;
  const realReaddir = fs.readdirSync;
  const b = createInboundInbox({
    dir,
    now: nowB,
    scrubber,
    maxRetries: 5,
    readdirSync: (target) => {
      bScanCount += 1;
      if (bScanCount === 1) return [];
      return realReaddir(target);
    },
  });

  const results = [];
  const writeA = async () => {
    try {
      results.push({ writer: 'A', value: await a.enqueue(baseRecord({ text: 'from A' })) });
    } catch (error) {
      results.push({ writer: 'A', error });
    }
  };
  const writeB = async () => {
    try {
      results.push({ writer: 'B', value: await b.enqueue(baseRecord({ text: 'from B' })) });
    } catch (error) {
      results.push({ writer: 'B', error });
    }
  };
  await Promise.all([writeA(), writeB()]);

  const files = recordFiles(dir);
  assert.equal(files.length, 1, 'exactly one revision file survives');
  const winner = readHighest(dir, 'om_1');
  assert.ok(winner, 'the winner record is intact');
  assert.equal(winner.state, 'received');
  assert.equal(winner.text.includes('from A') || winner.text.includes('from B'), true);
  const loser = results.find((entry) => entry.error);
  assert.ok(loser, 'the loser gets a conflict');
  assert.equal(loser.error.code, 'INBOX_CAS_CONFLICT');
  assert.equal(loser.error.conflict, true);
  assert.equal(loser.error.ok, false);
  assert.equal(loser.error.record.state, 'received');
  assert.equal(typeof winner.message_id, 'string');
});

test('S1-T1: requeueUnacked re-derives the batch_id of its EXACT membership (P0-1)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_1' }));
  inbox.enqueue(baseRecord({ message_id: 'om_2' }));
  markReady(inbox, 'om_1');
  markReady(inbox, 'om_2');

  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1', 'om_2']);
  const fullKey = inbox.batchIdFor('oc_1', ['om_1', 'om_2']);

  const requeued = inbox.requeueUnacked(['om_1', 'om_2']);
  assert.deepEqual([...requeued].map((entry) => entry.message_id).sort(), ['om_1', 'om_2']);
  assert.equal(requeued[0].batch_id, fullKey);
  assert.equal(requeued[1].batch_id, fullKey);

  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1', 'om_2']);
  inbox.ack(['om_1']);
  const partial = inbox.requeueUnacked(['om_2']);
  const freshKey = inbox.batchIdFor('oc_1', ['om_2']);
  assert.equal(partial.batch_id, freshKey);
  assert.notEqual(partial.batch_id, fullKey);
  assert.equal(
    partial.batch_id,
    createHash('sha256')
      .update(JSON.stringify(['oc_1', 'om_2']))
      .digest('hex'),
  );
  assert.equal(inbox.batchKeyFor('oc_1', ['om_2']), `inbound:${partial.batch_id}`);
});

test('S1-T1: requeueUnacked throws INBOX_INVALID_TRANSITION on non-dispatched records', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');
  assert.throws(
    () => inbox.requeueUnacked(['om_1']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  inbox.claimBatch('oc_1');
  assert.throws(
    () => inbox.requeueUnacked(['om_1']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  inbox.markDispatched(['om_1']);
  inbox.ack(['om_1']);
  assert.throws(
    () => inbox.requeueUnacked(['om_1']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
});

test('S1-T1: maxRetries = 0 makes a failed first dispatch terminal dead_letter', (t) => {
  const { inbox } = makeInbox(t, { maxRetries: 0 });
  inbox.enqueue(baseRecord());
  markReady(inbox, 'om_1');
  inbox.claimBatch('oc_1');
  const dead = inbox.markDeadLetter(['om_1'], { error: 'first dispatch failed' });
  assert.equal(dead.state, 'dead_letter');
  assert.equal(dead.max_retries, 0);
  assert.equal(dead.attempts, 1);
});

test('S1-T1: the group lock keeps a requeued batch membership fixed (P1-1)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_1' }));
  inbox.enqueue(baseRecord({ message_id: 'om_2' }));
  markReady(inbox, 'om_1');
  markReady(inbox, 'om_2');

  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1', 'om_2']);
  const originalKey = inbox.batchIdFor('oc_1', ['om_1', 'om_2']);
  inbox.requeueUnacked(['om_1', 'om_2']);

  inbox.enqueue(baseRecord({ message_id: 'om_3' }));
  markReady(inbox, 'om_3');

  const claimedBatch = inbox.claimBatch('oc_1');
  assert.deepEqual(
    claimedBatch.map((entry) => entry.message_id).sort(),
    ['om_1', 'om_2'],
    'the requeued batch claims its members TOGETHER',
  );
  assert.equal(claimedBatch[0].batch_id, originalKey);
  assert.equal(claimedBatch[1].batch_id, originalKey);

  const claimedNew = inbox.claimBatch('oc_1');
  assert.deepEqual(
    claimedNew.map((entry) => entry.message_id),
    ['om_3'],
    'a new arrival forms its own new batch',
  );
  assert.equal(claimedNew[0].batch_id, inbox.batchIdFor('oc_1', ['om_3']));
  assert.notEqual(claimedNew[0].batch_id, originalKey);
});

test('S1-T1: enrichment three-step CAS API (P1-2)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(
    baseRecord({
      message_type: 'image',
      raw_content: JSON.stringify({ image_key: 'img_raw_key' }),
    }),
  );

  const claimed = inbox.claimEnrichment('om_1');
  assert.equal(claimed.enrichment, 'claimed');
  assert.ok(claimed.enrichment_lease_id);
  assert.equal(claimed.enrichment_attempts, 1);

  const completed = inbox.completeEnrichment('om_1', {
    text: '[image: /tmp/x.png]',
    attachments: [{ type: 'image', image_key: 'k' }],
  });
  assert.equal(completed.enrichment, 'done');
  assert.equal(completed.text, '[image: /tmp/x.png]');
  assert.equal(completed.attachments.length, 1);
  assert.ok(completed.enriched_at > 0);
  assert.match(completed.raw_content, /img_raw_key/);
});

test('S1-T1: a claimed enrichment whose lease expires re-claims (crash recovery)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  inbox.claimEnrichment('om_1');
  const reClaimed = inbox.reclaimExpiredEnrichment({ at: 1_700_001_000_000 });
  assert.equal(reClaimed[0].enrichment, 'pending');
  assert.equal(reClaimed[0].enrichment_attempts, 1);

  const claimed = inbox.claimEnrichment('om_1');
  assert.equal(claimed.enrichment, 'claimed');
  assert.equal(claimed.enrichment_attempts, 2);
});

test('S1-T1: enrichment transient vs terminal failure (P1-1)', (t) => {
  const { inbox } = makeInbox(t, { maxRetries: 3 });
  inbox.enqueue(baseRecord());

  inbox.claimEnrichment('om_1');
  const transient = inbox.failEnrichment('om_1', { error: 'transient boom' });
  assert.equal(transient.enrichment, 'pending', 'below the bound it re-queues');
  assert.equal(transient.enrichment_attempts, 1);
  assert.equal(transient.enrichment_error, 'transient boom');

  inbox.claimEnrichment('om_1');
  const second = inbox.failEnrichment('om_1', { error: 'transient boom 2' });
  assert.equal(second.enrichment, 'pending');
  assert.equal(second.enrichment_attempts, 2);

  inbox.claimEnrichment('om_1');
  const terminal = inbox.failEnrichment('om_1', { error: 'final boom' });
  assert.equal(terminal.enrichment, 'failed', 'at the bound it is terminal');
  assert.equal(terminal.enrichment_attempts, 3);
});

test('S1-T1: maxRetries = 0 makes the first enrichment failure terminal immediately', (t) => {
  const { inbox } = makeInbox(t, { maxRetries: 0 });
  inbox.enqueue(baseRecord());
  inbox.claimEnrichment('om_1');
  const failed = inbox.failEnrichment('om_1', { error: 'first enrichment failed' });
  assert.equal(failed.enrichment, 'failed');
});

test('S1-T1: dispatcher never claims pending or claimed enrichment records', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  assert.deepEqual(inbox.claimBatch('oc_1'), []);
  inbox.claimEnrichment('om_1');
  assert.deepEqual(inbox.claimBatch('oc_1'), []);
  inbox.completeEnrichment('om_1', { text: 'hello' });
  assert.equal(inbox.claimBatch('oc_1').length, 1);
});

test('S1-T1: oversized records throw INBOX_RECORD_TOO_LARGE before any write', (t) => {
  const { inbox } = makeInbox(t);
  assert.throws(
    () => inbox.enqueue(baseRecord({ text: 'x'.repeat(INBOUND_MAX_RECORD_BYTES) })),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_RECORD_TOO_LARGE',
  );
  assert.deepEqual(recordFiles(inbox.dir), []);
});

test('S1-T1: a corrupt record file is counted by status(), never thrown', (t) => {
  const { inbox, dir } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const file = recordFiles(dir)[0];
  fs.writeFileSync(path.join(dir, file), '{not json', 'utf8');

  const status = inbox.status();
  assert.equal(status.corrupt, 1);
  assert.equal(status.total, 1);
});

test('S1-T1: sweepCursor reads/writes the per-chat cursor', (t) => {
  const { inbox } = makeInbox(t);
  inbox.sweepCursor('oc_1', { at: 1_700_000_000_000 });
  const cursorDir = path.join(inbox.dir, 'watermarks');
  const cursorFile = fs.readdirSync(cursorDir).find((name) => name.endsWith('.json'));
  assert.ok(cursorFile);
  assert.equal(cursorFile, `${createHash('sha256').update('oc_1').digest('hex')}.json`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cursorDir, cursorFile), 'utf8')).create_time, 1_700_000_000_000);
  assert.equal(inbox.sweepCursor('oc_1'), 1_700_000_000_000);
});

test('S1-T1: gc removes old acked records, keeps dead letters longer, reclaims temps', (t) => {
  const { inbox, dir } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_ack' }));
  markReady(inbox, 'om_ack');
  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_ack']);
  inbox.ack(['om_ack']);

  inbox.enqueue(baseRecord({ message_id: 'om_dead' }));
  inbox.markDeadLetter(['om_dead'], { error: 'gone' });

  const temp = path.join(dir, '.tmp-old.json');
  fs.writeFileSync(temp, 'x', 'utf8');
  const old = new Date(1_700_000_000_000 - 20 * 60 * 1000);
  fs.utimesSync(temp, old, old);

  const { removed } = inbox.gc({ at: 1_700_086_401_000 });
  assert.equal(readHighest(dir, 'om_ack'), null, 'acked record past retention is gone');
  const dead = readHighest(dir, 'om_dead');
  assert.equal(dead.state, 'dead_letter');
  assert.equal(fs.existsSync(temp), false, 'orphan temp reclaimed');
  assert.ok(removed >= 1);
});

test('S1-T1: injected now is used for every timestamp (zero wall-clock reads)', () => {
  const dirUrl = new URL('../src/inbound-inbox/', import.meta.url);
  const files = [
    new URL('../src/inbound-inbox.mjs', import.meta.url),
    ...fs
      .readdirSync(dirUrl)
      .filter((name) => name.endsWith('.mjs'))
      .sort()
      .map((name) => new URL(name, dirUrl)),
  ];
  assert.ok(files.length > 1, 'expected split modules under src/inbound-inbox/');
  for (const fileUrl of files) {
    const src = fs.readFileSync(fileUrl, 'utf8');
    const label = path.basename(fileUrl.pathname);
    assert.equal(/Date\.now\s*\(/.test(src), false, `no Date.now() in ${label}`);
    assert.equal(/new Date\s*\(\s*\)/.test(src), false, `no bare new Date() in ${label}`);
  }
});

test('S1-T1: whole-envelope scrubbing — every string field scrubbed on disk (P1-5)', (t) => {
  const { inbox, dir } = makeInbox(t);
  const record = inbox.enqueue(
    baseRecord({
      text: `leak check: ${'https://agent.example.com/api/hooks/lark/top-secret-token'} and app-secret-value and cli_test`,
      sender_open_id: 'ou_sees app-secret-value',
    }),
  );

  const file = recordFiles(dir)[0];
  const onDisk = fs.readFileSync(path.join(dir, file), 'utf8');
  assert.equal(onDisk.includes('top-secret-token'), false);
  assert.equal(onDisk.includes('app-secret-value'), false);
  assert.equal(onDisk.includes('cli_test'), false);
  assert.equal(record.text.includes('top-secret-token'), false);
  assert.equal(record.sender_open_id, 'ou_sees [redacted]');
});

test('S1-T1: pure reads never write (mtime unchanged)', (t) => {
  const { inbox, dir } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const before = fs.statSync(dir).mtimeMs;
  inbox.listByChat('oc_1');
  inbox.status();
  inbox.sweepCursor('oc_1');
  const after = fs.statSync(dir).mtimeMs;
  assert.equal(before, after);
});

test('S1-T1: listByChat lists a chat records newest-first without writing', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_1', text: 'first' }));
  inbox.enqueue(baseRecord({ message_id: 'om_2', text: 'second' }));
  const list = inbox.listByChat('oc_1');
  assert.deepEqual(
    list.map((entry) => entry.message_id),
    ['om_2', 'om_1'],
  );
});

test('S1-T9: src/index.mjs re-exports the inbox API additively', async () => {
  const barrel = await import('../src/index.mjs');
  assert.equal(typeof barrel.createInboundInbox, 'function');
  assert.equal(typeof barrel.ackInboundMessages, 'function');
  assert.equal(typeof barrel.InboundInboxError, 'function');
  assert.equal(typeof barrel.INBOUND_MAX_RECORD_BYTES, 'number');
});

test('S1-T1: ackInboundMessages returns the full envelope (P2-3)', (t) => {
  const { inbox } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_1' }));
  inbox.enqueue(baseRecord({ message_id: 'om_2' }));
  inbox.enqueue(baseRecord({ message_id: 'om_3' }));
  markReady(inbox, 'om_1');
  markReady(inbox, 'om_2');

  inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_1', 'om_2']);
  inbox.ack(['om_1']);
  inbox.markDeadLetter(['om_3'], { error: 'dead' });

  const envelope = ackInboundMessages({
    inbox,
    messageIds: ['om_1', 'om_2', 'om_3', 'om_unknown'],
    now: 1_700_000_500_000,
  });

  assert.deepEqual(envelope.acked, ['om_2']);
  assert.deepEqual(envelope.already_acked, ['om_1']);
  assert.deepEqual(envelope.dead_letter, ['om_3']);
  assert.deepEqual(envelope.unknown, ['om_unknown']);
  assert.deepEqual(envelope.received, []);
  assert.deepEqual(envelope.errors, []);
  assert.equal(envelope.ok, true);

  inbox.enqueue(baseRecord({ message_id: 'om_4' }));
  const pending = ackInboundMessages({ inbox, messageIds: ['om_4'] });
  assert.deepEqual(pending.received, ['om_4']);
  assert.equal(pending.ok, false);
  assert.deepEqual(pending.errors, [{ message_id: 'om_4', code: 'INBOX_INVALID_TRANSITION' }]);

  const idempotent = ackInboundMessages({ inbox, messageIds: ['om_3'] });
  assert.deepEqual(idempotent.dead_letter, ['om_3']);
  assert.equal(idempotent.ok, true);
});

test('S1-T1: claimBatch rejects ENOSPC/EACCES on any member and rolls back already-published members', (t) => {
  const scenarios = [
    { code: 'ENOSPC', failCall: 1 },
    { code: 'ENOSPC', failCall: 2 },
    { code: 'EACCES', failCall: 1 },
    { code: 'EACCES', failCall: 2 },
  ];
  for (const { code, failCall } of scenarios) {
    const dir = inboxDir(t);
    const t0 = 1_700_000_000_000;
    let linkCalls = 0;
    let fail = false;
    const inbox = createInboundInbox({
      dir,
      now: () => t0,
      scrubber,
      maxRetries: 5,
      coalesceMs: 0,
      linkSync: (temp, target) => {
        linkCalls += 1;
        if (fail && linkCalls === failCall) {
          /** @type {Error & { code?: string }} */
          const error = new Error(`simulated ${code} during publish`);
          error.code = code;
          throw error;
        }
        return fs.linkSync(temp, target);
      },
    });
    inbox.enqueue(baseRecord({ message_id: 'om_b' }));
    markReady(inbox, 'om_b');
    inbox.enqueue(baseRecord({ message_id: 'om_a' }));
    markReady(inbox, 'om_a');
    const beforeA = inbox.recordFor('om_a');
    const beforeB = inbox.recordFor('om_b');
    assert.equal(beforeA.state_version, 3);
    assert.equal(beforeB.state_version, 3);

    fail = true;
    linkCalls = 0;
    assert.throws(
      () => inbox.claimBatch('oc_1', { at: t0 }),
      (/** @type {any} */ error) => {
        assert.equal(error instanceof InboundInboxError, true, `${code}/${failCall}: error type`);
        assert.equal(error.code, 'INBOX_IO_ERROR', `${code}/${failCall}: code`);
        assert.notEqual(error.code, 'INBOX_CAS_CONFLICT');
        assert.equal(error.conflict, undefined);
        assert.equal(error.cause?.code, code);
        assert.equal(error.message, 'Unable to publish inbox revision.');
        assert.match(String(error.cause?.message), new RegExp(`simulated ${code}`));
        assert.equal(error.message.includes(dir), false);
        return true;
      },
    );
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.startsWith('.tmp-')),
      [],
      `${code}/${failCall}: temp files cleaned`,
    );
    if (failCall === 1) {
      assert.equal(linkCalls, 1);
      assert.deepEqual(inbox.recordFor('om_a'), beforeA);
      assert.deepEqual(inbox.recordFor('om_b'), beforeB);
    } else {
      assert.equal(linkCalls, 3, `${code}/${failCall}: failed claim + rollback publish`);
      const first = inbox.recordFor('om_a');
      const second = inbox.recordFor('om_b');
      assert.equal(first.state, 'received');
      assert.equal(first.attempts, 0);
      assert.equal(first.batch_id, null);
      assert.equal(first.lease_id, null);
      assert.equal(first.lease_expires_at, null);
      assert.equal(first.state_version, 5, 'r1..r3 ready, r4 claim, r5 rollback');
      assert.equal(second.state, 'received');
      assert.equal(second.attempts, 0);
      assert.equal(second.batch_id, null);
      assert.equal(second.lease_id, null);
      assert.equal(second.state_version, 3, 'failed claim publish never landed');
    }

    fail = false;
    const claimed = inbox.claimBatch('oc_1', { at: t0 });
    assert.deepEqual(
      claimed.map((entry) => entry.message_id),
      ['om_a', 'om_b'],
      `${code}/${failCall}: claim works after I/O clears`,
    );
    assert.equal(claimed[0].state, 'in_flight');
    assert.equal(claimed[1].state, 'in_flight');
    assert.equal(claimed[0].lease_id, claimed[1].lease_id);
  }
});

test('regression: status() executes 1 directory scan for N records instead of N + 1 scans', (t) => {
  const dir = inboxDir(t);
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    scrubber: (text) => text,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  const N = 25;
  for (let i = 0; i < N; i += 1) {
    const id = `om_status_${i}`;
    inbox.enqueue(baseRecord({ message_id: id, chat_id: `oc_${i % 5}` }));
    if (i % 3 === 0) {
      markReady(inbox, id);
      inbox.claimBatch(`oc_${i % 5}`);
    } else if (i % 3 === 1) {
      inbox.markDeadLetter([id], { error: 'boom' });
    }
  }
  // Corrupt one extra record group.
  const corruptHash = createHash('sha256')
    .update(JSON.stringify(['om_corrupt']))
    .digest('hex');
  fs.writeFileSync(path.join(dir, `i-${corruptHash}.r000001.json`), '{corrupt', 'utf8');

  readdirCount = 0;
  const counts = inbox.status();
  assert.equal(readdirCount, 3, 'status() must scan active/, terminal/, and legacy root once each');
  assert.equal(counts.total, N + 1);
  assert.equal(counts.corrupt, 1);
  assert.equal(
    counts.received +
      counts.in_flight +
      counts.dispatched +
      counts.acked +
      counts.recalled +
      counts.dead_letter +
      counts.corrupt,
    counts.total,
  );
});

test('regression: claimBatch() + resolveAppendOf() share a single snapshot without extra directory scans', (t) => {
  const dir = inboxDir(t);
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    scrubber: (text) => text,
    coalesceMs: 0,
    appendMerge: true,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed a prior dispatched batch in root_1.
  inbox.enqueue(baseRecord({ message_id: 'om_prev', chat_id: 'oc_1', root_id: 'root_1' }));
  markReady(inbox, 'om_prev');
  const prevClaimed = inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_prev'], { batchId: prevClaimed[0].batch_id });

  // Seed a new ready message in the same root_1.
  inbox.enqueue(baseRecord({ message_id: 'om_next', chat_id: 'oc_1', root_id: 'root_1' }));
  markReady(inbox, 'om_next');

  // Reusing a pre-loaded snapshot should incur 0 active-dir rescans during reclaim + claimBatch + resolveAppendOf
  // (only 1 terminal/ check for non-empty root_1 in resolveAppendOf + 3 post-link readHighest() partition scans inside publish()).
  readdirCount = 0;
  const snap = inbox.snapshot();
  assert.equal(readdirCount, 2, 'snapshot() scans active/ and legacy root once each');

  inbox.reclaimExpiredLease({ at: 1_700_000_000_000, records: snap });
  inbox.reclaimExpiredEnrichment({ at: 1_700_000_000_000, records: snap });
  assert.equal(readdirCount, 2, 'reclaim helpers reuse snapshot without scanning');

  const claimed = inbox.claimBatch('oc_1', { at: 1_700_000_000_000, records: snap });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].append_of?.batch_id, prevClaimed[0].batch_id);
  // 2 scans for snapshot() + 1 terminal/ scan for root_1 resolveAppendOf + 3 post-link readHighest() partition scans = 6 total.
  assert.equal(readdirCount, 6, 'claimBatch + resolveAppendOf reuse snapshot without extra active rescans');
});

test('regression: enqueue performs no extra readHighest after successful publish while preserving idempotency', (t) => {
  const dir = inboxDir(t);
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    scrubber: (text) => text,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  readdirCount = 0;
  const first = inbox.enqueue(baseRecord({ message_id: 'om_enq_opt', text: 'first' }));
  assert.equal(first.already_enqueued, false);
  assert.equal(first.state_version, 1);
  assert.equal(first.text, 'first');
  // 3 partition scans for pre-write idempotency check + 3 partition scans for post-link readHighest inside publish() = 6 total.
  assert.equal(readdirCount, 6, 'enqueue must not perform a duplicate post-publish readHighest scan');

  readdirCount = 0;
  const duplicate = inbox.enqueue(baseRecord({ message_id: 'om_enq_opt', text: 'ignored' }));
  assert.equal(duplicate.already_enqueued, true);
  assert.equal(duplicate.state_version, 1);
  assert.equal(duplicate.text, 'first');
  assert.equal(
    readdirCount,
    3,
    'idempotent duplicate enqueue performs 1 readHighest (3 partition scans) and no writes',
  );
});

test('regression: peekUnacked indexes by chat_id in a single scan and preserves ordering and truncation', (t) => {
  const dir = inboxDir(t);
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    scrubber: (text) => text,
    coalesceMs: 0,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  for (let i = 0; i < 15; i += 1) {
    const chatId = `oc_${String(i).padStart(2, '0')}`;
    const msgId = `om_${String(i).padStart(2, '0')}`;
    inbox.enqueue(baseRecord({ message_id: msgId, chat_id: chatId }));
    if (i < 10) {
      markReady(inbox, msgId);
    }
    if (i < 2) {
      const claimed = inbox.claimBatch(chatId);
      inbox.markDispatched([msgId], { batchId: claimed[0].batch_id });
      inbox.ack([msgId]);
    }
  }

  readdirCount = 0;
  const limited = inbox.peekUnacked({ limit: 5 });
  assert.equal(readdirCount, 2, 'peekUnacked must scan active/ and legacy root once each (never terminal/)');
  assert.equal(limited.total_batches, 13);
  assert.equal(limited.truncated, true);
  assert.equal(limited.batches.length, 5);
  assert.deepEqual(
    limited.batches.map((b) => b.chat_id),
    ['oc_02', 'oc_03', 'oc_04', 'oc_05', 'oc_06'],
  );

  readdirCount = 0;
  const filtered = inbox.peekUnacked({ chatId: 'oc_04', limit: 10 });
  assert.equal(readdirCount, 2);
  assert.equal(filtered.total_batches, 1);
  assert.equal(filtered.truncated, false);
  assert.equal(filtered.batches[0].chat_id, 'oc_04');
  assert.equal(filtered.batches[0].claimable, true);
});

test('regression: claimBatch enforces coalesceMs for fresh queue groups while keeping steer and retry groups immediate', (t) => {
  let clock = 10_000;
  const { inbox } = makeInbox(t, { now: () => clock, coalesceMs: 1_500 });

  // 1. Fresh queue group is deferred until nowMs - oldestReceivedAt >= coalesceMs.
  inbox.enqueue(baseRecord({ message_id: 'om_q1', chat_id: 'oc_1', text: 'first' }));
  markReady(inbox, 'om_q1');
  assert.deepEqual(inbox.claimBatch('oc_1', { at: 10_000 }), []);
  assert.deepEqual(inbox.claimBatch('oc_1', { at: 11_499 }), []);

  // Second message arriving inside the window coalesces with the first based on oldestReceivedAt.
  clock = 11_200;
  inbox.enqueue(baseRecord({ message_id: 'om_q2', chat_id: 'oc_1', text: 'second' }));
  markReady(inbox, 'om_q2');
  assert.deepEqual(inbox.claimBatch('oc_1', { at: 11_499 }), []);

  const coalesced = inbox.claimBatch('oc_1', { at: 11_500 });
  assert.deepEqual(
    coalesced.map((r) => r.message_id),
    ['om_q1', 'om_q2'],
  );

  // 2. Existing batch_id retry group is immediately claimable regardless of coalesceMs.
  inbox.releaseClaim(['om_q1', 'om_q2'], {
    at: 11_550,
    error: 'transient failure',
    leaseId: coalesced[0].lease_id,
  });
  // Even at an earlier timestamp relative to coalesceMs, an existing batch_id retry group is never deferred.
  const retried = inbox.claimBatch('oc_1', { at: 10_000 });
  assert.deepEqual(
    retried.map((r) => r.message_id),
    ['om_q1', 'om_q2'],
  );
  assert.equal(retried[0].batch_id, coalesced[0].batch_id);

  // 3. Fresh steer group bypasses coalesceMs immediately.
  clock = 20_000;
  inbox.enqueue(
    baseRecord({
      message_id: 'om_s1',
      chat_id: 'oc_2',
      text: 'urgent',
      context_hint: {
        topic_id: '',
        is_reply: false,
        mentions_bot: true,
        delivery_intent: 'steer',
      },
    }),
  );
  markReady(inbox, 'om_s1');
  const steerClaimed = inbox.claimBatch('oc_2', { at: 20_000 });
  assert.deepEqual(
    steerClaimed.map((r) => r.message_id),
    ['om_s1'],
  );

  // 4. batchByRoot enforces coalesceMs independently per root.
  let topicClock = 30_000;
  const topicInbox = createInboundInbox({
    dir: inboxDir(t),
    now: () => topicClock,
    scrubber,
    coalesceMs: 1_500,
    batchByRoot: true,
  });
  topicInbox.enqueue(baseRecord({ message_id: 'om_ra', chat_id: 'oc_topic', root_id: 'root_a' }));
  markReady(topicInbox, 'om_ra');
  topicClock = 31_000;
  topicInbox.enqueue(baseRecord({ message_id: 'om_rb', chat_id: 'oc_topic', root_id: 'root_b' }));
  markReady(topicInbox, 'om_rb');
  assert.deepEqual(topicInbox.claimBatch('oc_topic', { at: 31_499 }), []);
  const claimedA = topicInbox.claimBatch('oc_topic', { at: 31_500 });
  assert.deepEqual(
    claimedA.map((r) => r.message_id),
    ['om_ra'],
  );
  assert.deepEqual(topicInbox.claimBatch('oc_topic', { at: 32_499 }), []);
  const claimedB = topicInbox.claimBatch('oc_topic', { at: 32_500 });
  assert.deepEqual(
    claimedB.map((r) => r.message_id),
    ['om_rb'],
  );

  // 5. Explicit coalesceMs: 0 claims fresh queue records immediately with zero delay.
  const { inbox: zeroInbox } = makeInbox(t, { now: () => 40_000, coalesceMs: 0 });
  zeroInbox.enqueue(baseRecord({ message_id: 'om_z1', chat_id: 'oc_zero' }));
  markReady(zeroInbox, 'om_z1');
  assert.deepEqual(
    zeroInbox.claimBatch('oc_zero', { at: 40_000 }).map((r) => r.message_id),
    ['om_z1'],
  );
});

test('partition: active-to-terminal transitions land in terminal/ with 0700 dirs and unlink superseded active/ files', (t) => {
  const { inbox, dir } = makeInbox(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');

  // 1. ack() path
  inbox.enqueue(baseRecord({ message_id: 'om_p_ack', chat_id: 'oc_1' }));
  assert.equal(fs.statSync(activeDir).mode & 0o777, 0o700);
  markReady(inbox, 'om_p_ack');
  const c1 = inbox.claimBatch('oc_1');
  inbox.markDispatched(['om_p_ack'], { batchId: c1[0].batch_id });
  inbox.ack(['om_p_ack']);
  assert.equal(fs.statSync(terminalDir).mode & 0o777, 0o700);
  assert.equal(inbox.recordFor('om_p_ack').state, 'acked');

  // 2. ackClaimed() path
  inbox.enqueue(baseRecord({ message_id: 'om_p_ack_claimed', chat_id: 'oc_2' }));
  markReady(inbox, 'om_p_ack_claimed');
  const c2 = inbox.claimBatch('oc_2');
  inbox.ackClaimed('om_p_ack_claimed', { leaseId: c2[0].lease_id });
  assert.equal(inbox.recordFor('om_p_ack_claimed').state, 'acked');

  // 3. markRecalled() from received
  inbox.enqueue(baseRecord({ message_id: 'om_p_recall', chat_id: 'oc_3' }));
  inbox.markRecalled('om_p_recall', { recallType: 'message_owner' });
  assert.equal(inbox.recordFor('om_p_recall').state, 'recalled');

  // 4. markDeadLetter()
  inbox.enqueue(baseRecord({ message_id: 'om_p_dl', chat_id: 'oc_4' }));
  inbox.markDeadLetter(['om_p_dl'], { error: 'fatal' });
  assert.equal(inbox.recordFor('om_p_dl').state, 'dead_letter');

  // 5. markDispatched({ afterDelivery: true }) with recalled-annotated member
  inbox.enqueue(baseRecord({ message_id: 'om_p_after_deliv', chat_id: 'oc_5' }));
  markReady(inbox, 'om_p_after_deliv');
  const c5 = inbox.claimBatch('oc_5');
  inbox.markRecalled('om_p_after_deliv', { recallType: 'message_owner' });
  const afterDeliv = inbox.markDispatched(['om_p_after_deliv'], {
    batchId: c5[0].batch_id,
    leaseId: c5[0].lease_id,
    afterDelivery: true,
  });
  assert.deepEqual(afterDeliv.recalled_ids, ['om_p_after_deliv']);
  assert.equal(inbox.recordFor('om_p_after_deliv').state, 'recalled');

  // 6. releaseClaim() on recalled-annotated in_flight member
  inbox.enqueue(baseRecord({ message_id: 'om_p_release', chat_id: 'oc_6' }));
  markReady(inbox, 'om_p_release');
  const c6 = inbox.claimBatch('oc_6');
  inbox.markRecalled('om_p_release', { recallType: 'message_owner' });
  inbox.releaseClaim(['om_p_release'], { leaseId: c6[0].lease_id, error: 'recalled' });
  assert.equal(inbox.recordFor('om_p_release').state, 'recalled');

  // 7. reclaimExpiredLease() on recalled-annotated in_flight member
  inbox.enqueue(baseRecord({ message_id: 'om_p_reclaim', chat_id: 'oc_7' }));
  markReady(inbox, 'om_p_reclaim');
  const c7 = inbox.claimBatch('oc_7');
  inbox.markRecalled('om_p_reclaim', { recallType: 'message_owner' });
  const reclaimed = inbox.reclaimExpiredLease({ at: c7[0].lease_expires_at + 1 });
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].state, 'recalled');

  // All 7 records must have zero files left in active/ and 1 file each in terminal/.
  assert.deepEqual(
    fs.readdirSync(activeDir).filter((name) => name.endsWith('.json')),
    [],
    'all superseded active/ revisions must be unlinked after terminal transition',
  );
  assert.equal(
    fs.readdirSync(terminalDir).filter((name) => name.endsWith('.json')).length,
    7,
    'all 7 terminal records must reside in terminal/',
  );
  assert.deepEqual(inbox.snapshot(), []);
  assert.equal(inbox.status().total, 7);
  assert.equal(inbox.listByChat('oc_1').length, 1);
  assert.equal(inbox.listByChat('oc_1')[0].state, 'acked');
});

test('partition: post-terminal markRecalled annotations (annotated_acked, annotated_dead_letter) publish into terminal/', (t) => {
  const { inbox, dir } = makeInbox(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');

  inbox.enqueue(baseRecord({ message_id: 'om_ann_ack', chat_id: 'oc_1' }));
  markReady(inbox, 'om_ann_ack');
  const c1 = inbox.claimBatch('oc_1');
  inbox.ackClaimed('om_ann_ack', { leaseId: c1[0].lease_id });

  inbox.enqueue(baseRecord({ message_id: 'om_ann_dl', chat_id: 'oc_1' }));
  inbox.markDeadLetter(['om_ann_dl'], { error: 'boom' });

  const ackAnn = inbox.markRecalled('om_ann_ack', { at: 1_700_000_005_000, recallType: 'message_owner' });
  assert.equal(ackAnn.outcome, 'annotated_acked');
  assert.equal(ackAnn.record.state, 'acked');
  assert.equal(ackAnn.record.recalled_at, 1_700_000_005_000);

  const dlAnn = inbox.markRecalled('om_ann_dl', { at: 1_700_000_006_000, recallType: 'group_owner' });
  assert.equal(dlAnn.outcome, 'annotated_dead_letter');
  assert.equal(dlAnn.record.state, 'dead_letter');
  assert.equal(dlAnn.record.recalled_at, 1_700_000_006_000);

  assert.deepEqual(
    fs.readdirSync(activeDir).filter((name) => name.endsWith('.json')),
    [],
  );
  assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_ann_ack', ackAnn.record.state_version))), true);
  assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_ann_dl', dlAnn.record.state_version))), true);
  assert.equal(inbox.recordFor('om_ann_ack').recalled_at, 1_700_000_005_000);
  assert.equal(inbox.recordFor('om_ann_dl').recalled_at, 1_700_000_006_000);
});

test('partition: crash recovery resolves higher terminal revision when both active/ and terminal/ hold revisions', (t) => {
  const { inbox, dir } = makeInbox(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');

  inbox.enqueue(baseRecord({ message_id: 'om_crash', chat_id: 'oc_1' }));
  markReady(inbox, 'om_crash');
  const c1 = inbox.claimBatch('oc_1');
  const dispatched = inbox.markDispatched(['om_crash'], { batchId: c1[0].batch_id });
  assert.equal(dispatched.state_version, 5);

  // Simulate crash after linking r6 (acked) into terminal/ and before unlinking r1..r5 from active/.
  fs.mkdirSync(terminalDir, { recursive: true, mode: 0o700 });
  const ackedEnvelope = {
    ...dispatched,
    state: 'acked',
    acked_at: 1_700_000_010_000,
    state_version: 6,
  };
  fs.writeFileSync(path.join(terminalDir, hashedName('om_crash', 6)), JSON.stringify(ackedEnvelope), { mode: 0o600 });
  assert.equal(fs.existsSync(path.join(activeDir, hashedName('om_crash', 5))), true);

  // Point lookup, idempotent enqueue, status, listByChat, and ackInboundMessages all resolve terminal r6.
  assert.equal(inbox.recordFor('om_crash').state, 'acked');
  assert.equal(inbox.recordFor('om_crash').state_version, 6);
  const dup = inbox.enqueue(baseRecord({ message_id: 'om_crash', chat_id: 'oc_1' }));
  assert.equal(dup.already_enqueued, true);
  assert.equal(dup.state, 'acked');
  assert.equal(inbox.status().acked, 1);
  assert.equal(inbox.status().dispatched, 0);
  assert.equal(inbox.listByChat('oc_1')[0].state, 'acked');
  const ackRes = ackInboundMessages({ inbox, messageIds: ['om_crash'], now: 1_700_000_011_000 });
  assert.deepEqual(ackRes.already_acked, ['om_crash']);
});

test('partition: legacy flat-dir records remain readable across hot-path, point lookups, and migrate to terminal/ on ack', (t) => {
  const { inbox, dir } = makeInbox(t);
  const terminalDir = path.join(dir, 'terminal');

  // Seed a legacy flat-dir pending record (r1, dispatched) and a legacy flat-dir acked record (r1, acked).
  const legacyPending = {
    inbox_version: 1,
    message_id: 'om_legacy_disp',
    chat_id: 'oc_legacy',
    chat_type: 'p2p',
    sender_open_id: 'ou_1',
    message_type: 'text',
    text: 'legacy dispatched',
    root_id: '',
    parent_id: '',
    received_at: 1_700_000_000_000,
    state: 'dispatched',
    attempts: 1,
    max_retries: 5,
    state_version: 1,
    batch_id: 'b_legacy',
    lease_id: null,
    lease_expires_at: null,
    dispatched_at: 1_700_000_000_100,
    acked_at: null,
    dead_letter_at: null,
    last_error: null,
    enrichment: 'done',
    enrichment_lease_id: null,
    enrichment_lease_expires_at: null,
    enrichment_attempts: 1,
    attachments: [],
    enriched_at: 1_700_000_000_050,
    enrichment_error: null,
    raw_content: null,
    mentions: [],
  };
  const legacyAcked = {
    ...legacyPending,
    message_id: 'om_legacy_done',
    text: 'legacy acked',
    state: 'acked',
    acked_at: 1_700_000_000_200,
  };
  fs.writeFileSync(path.join(dir, hashedName('om_legacy_disp', 1)), JSON.stringify(legacyPending), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, hashedName('om_legacy_done', 1)), JSON.stringify(legacyAcked), { mode: 0o600 });

  assert.equal(inbox.recordFor('om_legacy_disp').state, 'dispatched');
  assert.equal(inbox.recordFor('om_legacy_done').state, 'acked');
  assert.equal(inbox.peekUnacked({ chatId: 'oc_legacy' }).total_batches, 1);
  assert.equal(inbox.status().dispatched, 1);
  assert.equal(inbox.status().acked, 1);
  assert.equal(inbox.listByChat('oc_legacy').length, 2);

  // Acking the legacy dispatched record publishes r2 in terminal/ and unlinks the legacy root r1.
  inbox.ack(['om_legacy_disp']);
  assert.equal(fs.existsSync(path.join(dir, hashedName('om_legacy_disp', 1))), false);
  assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_legacy_disp', 2))), true);
  assert.equal(inbox.recordFor('om_legacy_disp').state, 'acked');
  assert.equal(inbox.peekUnacked({ chatId: 'oc_legacy' }).total_batches, 0);
});

test('partition: resolveAppendOf matches acked batches in terminal/ and skips terminal/ for non-threaded claims', (t) => {
  const dir = inboxDir(t);
  const terminalDir = path.join(dir, 'terminal');
  let terminalReaddirs = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber: (text) => text,
    appendMerge: true,
    readdirSync: (target) => {
      if (target === terminalDir) terminalReaddirs += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed and ack a threaded batch in root_t1 (moves into terminal/).
  inbox.enqueue(baseRecord({ message_id: 'om_t1_a', chat_id: 'oc_1', root_id: 'root_t1' }));
  markReady(inbox, 'om_t1_a');
  const firstClaim = inbox.claimBatch('oc_1');
  inbox.ackClaimed('om_t1_a', { leaseId: firstClaim[0].lease_id });
  assert.equal(inbox.recordFor('om_t1_a').state, 'acked');

  // Non-threaded claim must NOT scan terminal/.
  inbox.enqueue(baseRecord({ message_id: 'om_flat', chat_id: 'oc_2', root_id: '' }));
  markReady(inbox, 'om_flat');
  const snapFlat = inbox.snapshot();
  terminalReaddirs = 0;
  const flatClaim = inbox.claimBatch('oc_2', { records: snapFlat });
  assert.equal(flatClaim.length, 1);
  assert.equal(flatClaim[0].append_of, null);
  // Only the 1 post-link readHighest() inside publish() touches terminal/; resolveAppendOf() does 0 terminal scans.
  assert.equal(terminalReaddirs, 1);

  // Follow-up threaded claim in root_t1 resolves append_of against the acked batch in terminal/.
  inbox.enqueue(baseRecord({ message_id: 'om_t1_b', chat_id: 'oc_1', root_id: 'root_t1' }));
  markReady(inbox, 'om_t1_b');
  const followClaim = inbox.claimBatch('oc_1');
  assert.equal(followClaim.length, 1);
  assert.deepEqual(followClaim[0].append_of, {
    batch_id: firstClaim[0].batch_id,
    message_ids: ['om_t1_a'],
    root_id: 'root_t1',
  });

  // If the acked batch is later recalled (annotated_acked), a third message does NOT match it.
  inbox.markRecalled('om_t1_a', { recallType: 'message_owner' });
  inbox.markRecalled('om_t1_b', { leaseId: followClaim[0].lease_id, recallType: 'message_owner' });
  inbox.enqueue(baseRecord({ message_id: 'om_t1_c', chat_id: 'oc_1', root_id: 'root_t1' }));
  markReady(inbox, 'om_t1_c');
  const thirdClaim = inbox.claimBatch('oc_1');
  assert.equal(thirdClaim[0].append_of, null);
});

test('regression: snapshot() and peekUnacked() stay O(active) and never scan retained acked records in terminal/', (t) => {
  const dir = inboxDir(t);
  const terminalDir = path.join(dir, 'terminal');
  let clock = 1_700_000_000_000;
  let terminalReaddirs = 0;
  let fileReads = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => ++clock,
    coalesceMs: 0,
    scrubber: (text) => text,
    readdirSync: (target) => {
      if (target === terminalDir) terminalReaddirs += 1;
      return fs.readdirSync(target);
    },
    readFileSync: (file, encoding) => {
      fileReads += 1;
      return fs.readFileSync(file, encoding);
    },
  });

  // Seed 200 retained acked records in terminal/ and 2 active received records in active/.
  for (let i = 0; i < 200; i += 1) {
    const id = `om_ret_${i}`;
    const chatId = `oc_${i % 10}`;
    inbox.enqueue(baseRecord({ message_id: id, chat_id: chatId }));
    const ready = markReady(inbox, id);
    const claimed = inbox.claimBatch(chatId, { records: [ready] });
    inbox.ackClaimed(id, { leaseId: claimed[0].lease_id });
  }
  for (let i = 0; i < 2; i += 1) {
    const id = `om_act_${i}`;
    inbox.enqueue(baseRecord({ message_id: id, chat_id: `oc_active_${i}` }));
    markReady(inbox, id);
  }

  terminalReaddirs = 0;
  fileReads = 0;
  const snap = inbox.snapshot();
  assert.equal(snap.length, 2, 'snapshot() must return only the 2 active records');
  assert.equal(terminalReaddirs, 0, 'snapshot() must never scan terminal/');
  assert.equal(fileReads, 2, 'snapshot() must read only O(active) files (2), never the 200 acked records');

  terminalReaddirs = 0;
  fileReads = 0;
  const preview = inbox.peekUnacked({ limit: 50 });
  assert.equal(preview.total_batches, 2);
  assert.equal(terminalReaddirs, 0, 'peekUnacked() must never scan terminal/');
  assert.equal(fileReads, 2, 'peekUnacked() must read only O(active) files (2), never the 200 acked records');
});

test('regression: claimBatch self-heals stale active/ leftovers for terminal records and claims live peers on first call', (t) => {
  // 1. Stale terminal member ordered BEFORE live member (om_m1 < om_m2).
  {
    const { inbox, dir } = makeInbox(t);
    const activeDir = path.join(dir, 'active');
    const terminalDir = path.join(dir, 'terminal');

    inbox.enqueue(baseRecord({ message_id: 'om_m1', chat_id: 'oc_chat1' }));
    const m1Ready = markReady(inbox, 'om_m1');
    assert.equal(m1Ready.state_version, 3);
    const staleFile = path.join(activeDir, hashedName('om_m1', 3));
    const staleContent = fs.readFileSync(staleFile, 'utf8');

    // Recall om_m1 (commits terminal/r4 and unlinks active/r1..r3).
    const recall = inbox.markRecalled('om_m1', { recallType: 'message_owner' });
    assert.equal(recall.outcome, 'recalled');
    assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_m1', 4))), true);

    // Re-introduce stale active/r3 as if a crash or unlink error left it behind.
    fs.writeFileSync(staleFile, staleContent, { mode: 0o600 });
    assert.equal(fs.existsSync(staleFile), true);

    // New message arrives in the same chat.
    inbox.enqueue(baseRecord({ message_id: 'om_m2', chat_id: 'oc_chat1' }));
    markReady(inbox, 'om_m2');

    // First claimBatch call must self-heal stale active/r3 and claim om_m2 immediately.
    const claimed = inbox.claimBatch('oc_chat1');
    assert.deepEqual(
      claimed.map((r) => r.message_id),
      ['om_m2'],
    );
    assert.equal(fs.existsSync(staleFile), false, 'stale active/r3 must be unlinked');
    assert.equal(inbox.recordFor('om_m1').state, 'recalled');
    assert.equal(inbox.recordFor('om_m2').state, 'in_flight');
  }

  // 2. Live member ordered BEFORE stale terminal member (om_a < om_z): live member rolls back, refreshes, and claims.
  {
    let clock = 1_700_000_000_000;
    const { inbox, dir } = makeInbox(t, { now: () => ++clock });
    const activeDir = path.join(dir, 'active');

    inbox.enqueue(baseRecord({ message_id: 'om_a', chat_id: 'oc_chat2' }));
    markReady(inbox, 'om_a');
    inbox.enqueue(baseRecord({ message_id: 'om_z', chat_id: 'oc_chat2' }));
    markReady(inbox, 'om_z');
    const staleFile = path.join(activeDir, hashedName('om_z', 3));
    const staleContent = fs.readFileSync(staleFile, 'utf8');

    inbox.markRecalled('om_z', { recallType: 'message_owner' });
    fs.writeFileSync(staleFile, staleContent, { mode: 0o600 });

    const claimed = inbox.claimBatch('oc_chat2');
    assert.deepEqual(
      claimed.map((r) => r.message_id),
      ['om_a'],
    );
    assert.equal(fs.existsSync(staleFile), false, 'stale active/r3 must be unlinked');
    assert.equal(inbox.recordFor('om_a').state, 'in_flight');
    assert.equal(inbox.recordFor('om_z').state, 'recalled');
  }

  // 3. Bounded stale-member reconciliation retries prevent infinite loops when stale count exceeds cap.
  {
    const { inbox, dir } = makeInbox(t);
    const activeDir = path.join(dir, 'active');
    const staleFiles = [];

    for (let i = 0; i < 20; i += 1) {
      const id = `om_stale_${String(i).padStart(2, '0')}`;
      inbox.enqueue(baseRecord({ message_id: id, chat_id: 'oc_bounded' }));
      markReady(inbox, id);
      const file = path.join(activeDir, hashedName(id, 3));
      const raw = fs.readFileSync(file, 'utf8');
      inbox.markRecalled(id, { recallType: 'message_owner' });
      staleFiles.push({ file, raw });
    }
    for (const { file, raw } of staleFiles) {
      fs.writeFileSync(file, raw, { mode: 0o600 });
    }
    inbox.enqueue(baseRecord({ message_id: 'om_zz_live', chat_id: 'oc_bounded' }));
    markReady(inbox, 'om_zz_live');

    // First call hits the retry cap (heals 17 stale files) and returns [] without looping.
    const first = inbox.claimBatch('oc_bounded');
    assert.deepEqual(first, []);
    const remainingAfterFirst = staleFiles.filter(({ file }) => fs.existsSync(file)).length;
    assert.equal(remainingAfterFirst, 3);

    // Second call heals the remaining 3 stale files and claims om_zz_live.
    const second = inbox.claimBatch('oc_bounded');
    assert.deepEqual(
      second.map((r) => r.message_id),
      ['om_zz_live'],
    );
    assert.equal(staleFiles.filter(({ file }) => fs.existsSync(file)).length, 0);
  }
});

test('regression: reclaimExpiredLease and reclaimExpiredEnrichment self-heal stale active/ files on terminal conflict', (t) => {
  const dir = inboxDir(t);
  const activeDir = path.join(dir, 'active');
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    ackTimeoutMs: 1_000,
    coalesceMs: 0,
    scrubber: (text) => text,
  });

  // 1. Stale in_flight active/ file while terminal/ holds acked revision.
  inbox.enqueue(baseRecord({ message_id: 'om_lease_stale', chat_id: 'oc_1' }));
  markReady(inbox, 'om_lease_stale');
  const claimed = inbox.claimBatch('oc_1', { at: 1_700_000_000_000 });
  const staleLeaseFile = path.join(activeDir, hashedName('om_lease_stale', claimed[0].state_version));
  const staleLeaseRaw = fs.readFileSync(staleLeaseFile, 'utf8');
  inbox.ackClaimed('om_lease_stale', { leaseId: claimed[0].lease_id, at: 1_700_000_000_100 });
  fs.writeFileSync(staleLeaseFile, staleLeaseRaw, { mode: 0o600 });

  const reclaimedLeases = inbox.reclaimExpiredLease({ at: 1_700_000_010_000 });
  assert.deepEqual(reclaimedLeases, []);
  assert.equal(fs.existsSync(staleLeaseFile), false, 'reclaimExpiredLease must unlink stale active/ file');
  assert.equal(inbox.recordFor('om_lease_stale').state, 'acked');

  // 2. Stale claimed enrichment active/ file while terminal/ holds recalled revision.
  inbox.enqueue(baseRecord({ message_id: 'om_enrich_stale', chat_id: 'oc_2' }));
  const enrichClaimed = inbox.claimEnrichment('om_enrich_stale', { at: 1_700_000_000_000 });
  const staleEnrichFile = path.join(activeDir, hashedName('om_enrich_stale', enrichClaimed.state_version));
  const staleEnrichRaw = fs.readFileSync(staleEnrichFile, 'utf8');
  inbox.markRecalled('om_enrich_stale', { at: 1_700_000_000_100, recallType: 'message_owner' });
  fs.writeFileSync(staleEnrichFile, staleEnrichRaw, { mode: 0o600 });

  const reclaimedEnrichments = inbox.reclaimExpiredEnrichment({ at: 1_700_000_010_000 });
  assert.deepEqual(reclaimedEnrichments, []);
  assert.equal(fs.existsSync(staleEnrichFile), false, 'reclaimExpiredEnrichment must unlink stale active/ file');
  assert.equal(inbox.recordFor('om_enrich_stale').state, 'recalled');
});

test('regression: active-vs-terminal CAS race fenced in active/ never exposes uncommitted terminal/ revision', (t) => {
  const dir = inboxDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  let armed = false;
  /** @type {any} */
  let observedDuringRace = null;
  /** @type {any} */
  let observedStatusDuringRace = null;
  /** @type {any} */
  let observedChatDuringRace = null;
  let terminalLinksBeforeActiveFence = 0;

  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber: (text) => text,
    linkSync: (src, dest) => {
      if (armed && dest.startsWith(terminalDir)) {
        terminalLinksBeforeActiveFence += 1;
      }
      if (armed && dest === path.join(activeDir, hashedName('om_race1', 4))) {
        armed = false;
        // Simulate concurrent worker winning active/r4 as in_flight right before recall links active/r4.
        const claimed = inbox.claimBatch('oc_race');
        assert.equal(claimed.length, 1);
        assert.equal(claimed[0].state, 'in_flight');
        assert.equal(claimed[0].state_version, 4);
        /** @type {any} */
        let caught = null;
        try {
          fs.linkSync(src, dest);
        } catch (error) {
          caught = error;
        }
        assert.equal(caught?.code, 'EEXIST', 'losing terminal writer must get EEXIST on active/r4');
        // Concurrent readers must observe committed in_flight at r4, never uncommitted recalled.
        observedDuringRace = inbox.recordFor('om_race1');
        observedStatusDuringRace = inbox.status();
        observedChatDuringRace = inbox.listByChat('oc_race');
        throw caught;
      }
      return fs.linkSync(src, dest);
    },
  });

  inbox.enqueue(baseRecord({ message_id: 'om_race1', chat_id: 'oc_race' }));
  markReady(inbox, 'om_race1');

  armed = true;
  const recallRes = inbox.markRecalled('om_race1', { recallType: 'message_owner' });
  assert.equal(terminalLinksBeforeActiveFence, 0, 'losing terminal writer must never link into terminal/');
  assert.equal(observedDuringRace?.state, 'in_flight');
  assert.equal(observedDuringRace?.state_version, 4);
  assert.equal(observedStatusDuringRace?.in_flight, 1);
  assert.equal(observedStatusDuringRace?.recalled, 0);
  assert.equal(observedChatDuringRace?.[0]?.state, 'in_flight');
  assert.equal(recallRes.outcome, 'annotated_in_flight');
  assert.equal(recallRes.record.state, 'in_flight');
  assert.equal(recallRes.record.state_version, 5);
  assert.notEqual(recallRes.record.recalled_at, null);
});

test('regression: late-writer ABA linking active/rN after terminal/rN promotion fails closed without shadowing terminal/rN', (t) => {
  const dir = inboxDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  let armed = false;
  /** @type {any} */
  let observedWhileBothExist = null;
  /** @type {any} */
  let observedStatusWhileBothExist = null;

  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber: (text) => text,
    linkSync: (src, dest) => {
      if (armed && dest === path.join(activeDir, hashedName('om_aba', 4))) {
        armed = false;
        // Terminal writer wins active/r4, promotes to terminal/r4, and unlinks active/r4.
        const recalled = inbox.markRecalled('om_aba', { recallType: 'message_owner' });
        assert.equal(recalled.outcome, 'recalled');
        assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_aba', 4))), true);
        assert.equal(fs.existsSync(dest), false);
        // Late active writer now links active/r4 (succeeds because active/r4 was unlinked).
        fs.linkSync(src, dest);
        // Even while both active/r4 and terminal/r4 briefly coexist, dirPriority keeps terminal/r4 authoritative.
        observedWhileBothExist = inbox.recordFor('om_aba');
        observedStatusWhileBothExist = inbox.status();
        return;
      }
      return fs.linkSync(src, dest);
    },
  });

  inbox.enqueue(baseRecord({ message_id: 'om_aba', chat_id: 'oc_aba' }));
  markReady(inbox, 'om_aba');

  armed = true;
  const claimed = inbox.claimBatch('oc_aba');
  assert.deepEqual(claimed, [], 'late active writer must fail closed');
  assert.equal(observedWhileBothExist?.state, 'recalled');
  assert.equal(observedWhileBothExist?.state_version, 4);
  assert.equal(observedStatusWhileBothExist?.recalled, 1);
  assert.equal(observedStatusWhileBothExist?.in_flight, 0);
  assert.equal(
    fs.existsSync(path.join(activeDir, hashedName('om_aba', 4))),
    false,
    'losing late active/r4 must be unlinked',
  );
  assert.equal(fs.existsSync(path.join(terminalDir, hashedName('om_aba', 4))), true);
  assert.equal(inbox.recordFor('om_aba').state, 'recalled');
});

test('regression: terminal publish unlinks superseded active/legacy revisions before activeTarget fence', (t) => {
  const dir = inboxDir(t);
  const terminalDir = path.join(dir, 'terminal');
  let armed = false;
  /** @type {string[]} */
  const unlinkedPaths = [];
  /** @type {number[]} */
  const liveCountsAfterTerminalLink = [];

  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber,
    linkSync: (src, dest) => {
      fs.linkSync(src, dest);
      if (armed && dest.startsWith(terminalDir)) {
        // Simulate a crash right after linkSync(activeTarget, terminalTarget) and before any unlink.
        liveCountsAfterTerminalLink.push(
          inbox.snapshot().filter((entry) => entry.message_id === 'om_unlink_order').length,
        );
      }
    },
    unlinkSync: (target) => {
      if (armed && !path.basename(String(target)).startsWith('.tmp-')) {
        // Simulate a crash right before each unlink completes.
        liveCountsAfterTerminalLink.push(
          inbox.snapshot().filter((entry) => entry.message_id === 'om_unlink_order').length,
        );
        unlinkedPaths.push(path.relative(dir, String(target)));
      }
      return fs.unlinkSync(target);
    },
  });

  inbox.enqueue(baseRecord({ message_id: 'om_unlink_order', chat_id: 'oc_unlink' }));
  markReady(inbox, 'om_unlink_order');
  inbox.claimBatch('oc_unlink');
  inbox.markDispatched(['om_unlink_order']);

  const expectedFence = path.join('active', hashedName('om_unlink_order', 6));
  armed = true;
  const acked = inbox.ack(['om_unlink_order']);
  armed = false;

  assert.equal(acked.state, 'acked');
  assert.equal(acked.state_version, 6);
  assert.ok(unlinkedPaths.length >= 2, 'should unlink superseded revisions and the active fence');
  assert.equal(
    unlinkedPaths[unlinkedPaths.length - 1],
    expectedFence,
    'activeTarget terminal fence must be unlinked last after all lower revisions',
  );
  assert.ok(
    liveCountsAfterTerminalLink.length >= 2 && liveCountsAfterTerminalLink.every((count) => count === 0),
    'liveRecords() must return zero records for the terminal message at every point after terminal link',
  );
  assert.deepEqual(
    inbox.snapshot().filter((entry) => entry.message_id === 'om_unlink_order'),
    [],
  );
});

test('regression: selfHealStaleActiveFiles promotes terminal active/ file and unlinks lower revisions before it', (t) => {
  const dir = inboxDir(t);
  const activeDir = path.join(dir, 'active');
  const terminalDir = path.join(dir, 'terminal');
  let armed = false;
  /** @type {string[]} */
  const unlinkedPaths = [];

  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber,
    unlinkSync: (target) => {
      if (armed && !path.basename(String(target)).startsWith('.tmp-')) {
        unlinkedPaths.push(path.relative(dir, String(target)));
      }
      return fs.unlinkSync(target);
    },
  });

  inbox.enqueue(baseRecord({ message_id: 'om_promote_order', chat_id: 'oc_promote' }));
  markReady(inbox, 'om_promote_order');
  inbox.claimBatch('oc_promote');
  const dispatched = inbox.markDispatched(['om_promote_order']);

  // Simulate a crash after writing terminal rev 6 to active/ and before linking into terminal/.
  const promotedName = hashedName('om_promote_order', 6);
  const promotedActivePath = path.join(activeDir, promotedName);
  fs.writeFileSync(
    promotedActivePath,
    JSON.stringify({ ...dispatched, state: 'acked', acked_at: 1_700_000_000_999, state_version: 6 }),
    { mode: 0o600 },
  );

  armed = true;
  const result = inbox.requeueUnacked(['om_promote_order'], { skipTerminal: true });
  armed = false;

  assert.deepEqual(result, []);
  assert.equal(fs.existsSync(path.join(terminalDir, promotedName)), true);
  assert.equal(fs.existsSync(promotedActivePath), false);
  assert.ok(unlinkedPaths.length >= 2);
  assert.equal(
    unlinkedPaths[unlinkedPaths.length - 1],
    path.join('active', promotedName),
    'promoted active terminal file must be unlinked after all lower active revisions',
  );
  assert.deepEqual(
    inbox.snapshot().filter((entry) => entry.message_id === 'om_promote_order'),
    [],
  );
});

test('regression: requeueUnacked and markDeadLetter self-heal stale active/ files and honor skipTerminal', (t) => {
  const { dir, inbox } = makeInbox(t);
  const activeDir = path.join(dir, 'active');

  const seedStaleAcked = (messageId, chatId) => {
    inbox.enqueue(baseRecord({ message_id: messageId, chat_id: chatId }));
    markReady(inbox, messageId);
    inbox.claimBatch(chatId);
    const dispatched = inbox.markDispatched([messageId]);
    inbox.ack([messageId]);
    const stalePath = path.join(activeDir, hashedName(messageId, dispatched.state_version));
    fs.writeFileSync(stalePath, JSON.stringify(dispatched), { mode: 0o600 });
    return stalePath;
  };

  // 1. skipTerminal: true self-heals and returns [] without throwing.
  const staleReqSkip = seedStaleAcked('om_stale_req_skip', 'oc_1');
  assert.equal(fs.existsSync(staleReqSkip), true);
  assert.deepEqual(inbox.requeueUnacked(['om_stale_req_skip'], { skipTerminal: true }), []);
  assert.equal(fs.existsSync(staleReqSkip), false);

  const staleDlSkip = seedStaleAcked('om_stale_dl_skip', 'oc_2');
  assert.equal(fs.existsSync(staleDlSkip), true);
  assert.deepEqual(inbox.markDeadLetter(['om_stale_dl_skip'], { error: 'ack timeout', skipTerminal: true }), []);
  assert.equal(fs.existsSync(staleDlSkip), false);

  // 2. Default (skipTerminal: false) still throws INBOX_INVALID_TRANSITION while cleaning stale active/ files.
  const staleReqThrow = seedStaleAcked('om_stale_req_throw', 'oc_3');
  assert.throws(
    () => inbox.requeueUnacked(['om_stale_req_throw']),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  assert.equal(fs.existsSync(staleReqThrow), false);

  const staleDlThrow = seedStaleAcked('om_stale_dl_throw', 'oc_4');
  assert.throws(
    () => inbox.markDeadLetter(['om_stale_dl_throw'], { error: 'late' }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_INVALID_TRANSITION',
  );
  assert.equal(fs.existsSync(staleDlThrow), false);

  // 3. Mixed batch with skipTerminal: true skips terminal record and transitions live peer.
  const staleMixed = seedStaleAcked('om_mixed_acked', 'oc_5');
  inbox.enqueue(baseRecord({ message_id: 'om_mixed_live', chat_id: 'oc_5' }));
  markReady(inbox, 'om_mixed_live');
  inbox.claimBatch('oc_5');
  inbox.markDispatched(['om_mixed_live']);
  const requeued = inbox.requeueUnacked(['om_mixed_acked', 'om_mixed_live'], { skipTerminal: true });
  assert.equal(Array.isArray(requeued), true);
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].message_id, 'om_mixed_live');
  assert.equal(requeued[0].state, 'received');
  assert.equal(fs.existsSync(staleMixed), false);
});

test('regression: requeueUnacked and markDeadLetter skip and self-heal on CAS loss to concurrent terminal revision', (t) => {
  const dir = inboxDir(t);
  const activeDir = path.join(dir, 'active');
  let ackOnNextPublishFor = null;
  let injectedStalePath = null;

  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    coalesceMs: 0,
    scrubber,
    linkSync: (src, dest) => {
      if (ackOnNextPublishFor && dest === path.join(activeDir, hashedName(ackOnNextPublishFor.id, 6))) {
        const target = ackOnNextPublishFor;
        ackOnNextPublishFor = null;
        inbox.ack([target.id]);
        // Re-inject a stale lower active/ file to verify CAS-conflict self-healing removes it.
        injectedStalePath = path.join(activeDir, hashedName(target.id, target.dispatched.state_version));
        fs.writeFileSync(injectedStalePath, JSON.stringify(target.dispatched), { mode: 0o600 });
      }
      return fs.linkSync(src, dest);
    },
  });

  // Case A: requeueUnacked CAS loss to ack()
  inbox.enqueue(baseRecord({ message_id: 'om_cas_req', chat_id: 'oc_cas_1' }));
  markReady(inbox, 'om_cas_req');
  inbox.claimBatch('oc_cas_1');
  const dispReq = inbox.markDispatched(['om_cas_req']);
  ackOnNextPublishFor = { id: 'om_cas_req', dispatched: dispReq };
  const reqRes = inbox.requeueUnacked(['om_cas_req'], { skipTerminal: true });
  assert.deepEqual(reqRes, []);
  assert.equal(inbox.recordFor('om_cas_req').state, 'acked');
  assert.equal(fs.existsSync(injectedStalePath), false);

  // Case B: markDeadLetter CAS loss to ack()
  inbox.enqueue(baseRecord({ message_id: 'om_cas_dl', chat_id: 'oc_cas_2' }));
  markReady(inbox, 'om_cas_dl');
  inbox.claimBatch('oc_cas_2');
  const dispDl = inbox.markDispatched(['om_cas_dl']);
  ackOnNextPublishFor = { id: 'om_cas_dl', dispatched: dispDl };
  const dlRes = inbox.markDeadLetter(['om_cas_dl'], { error: 'ack timeout', skipTerminal: true });
  assert.deepEqual(dlRes, []);
  assert.equal(inbox.recordFor('om_cas_dl').state, 'acked');
  assert.equal(fs.existsSync(injectedStalePath), false);
});

test('regression: enrichment lease fencing blocks stale worker INBOX_LEASE_MISMATCH and preserves successor attachments', (t) => {
  let nowValue = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir: inboxDir(t),
    now: () => nowValue,
    coalesceMs: 0,
    ackTimeoutMs: 5_000,
    scrubber,
  });
  inbox.enqueue(
    baseRecord({
      message_id: 'om_race',
      message_type: 'image',
      raw_content: JSON.stringify({ image_key: 'img_race_key' }),
    }),
  );

  // Worker A claims enrichment at t0.
  const claimA = inbox.claimEnrichment('om_race', { at: nowValue });
  assert.equal(claimA.enrichment, 'claimed');
  assert.ok(claimA.enrichment_lease_id);

  // Lease expires; reclaim returns the record to pending and Worker B claims a fresh lease.
  nowValue += 6_000;
  const reclaimed = inbox.reclaimExpiredEnrichment({ at: nowValue });
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].enrichment, 'pending');

  const claimB = inbox.claimEnrichment('om_race', { at: nowValue });
  assert.equal(claimB.enrichment, 'claimed');
  assert.notEqual(claimB.enrichment_lease_id, claimA.enrichment_lease_id);

  // Stale Worker A's late failEnrichment and completeEnrichment must fail with INBOX_LEASE_MISMATCH.
  assert.throws(
    () =>
      inbox.failEnrichment('om_race', {
        error: 'worker A timed out',
        at: nowValue + 10,
        leaseId: claimA.enrichment_lease_id,
      }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_MISMATCH',
  );
  assert.throws(
    () =>
      inbox.completeEnrichment('om_race', {
        text: 'stale text',
        attachments: [],
        at: nowValue + 10,
        leaseId: claimA.enrichment_lease_id,
      }),
    (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_MISMATCH',
  );

  // Worker B's lease is untouched and succeeds with attachments intact.
  const beforeB = inbox.recordFor('om_race');
  assert.equal(beforeB.enrichment, 'claimed');
  assert.equal(beforeB.enrichment_lease_id, claimB.enrichment_lease_id);

  const completedB = inbox.completeEnrichment('om_race', {
    text: '[image: /tmp/race.png]',
    attachments: [{ type: 'image', image_key: 'img_race_key', path: '/tmp/race.png' }],
    at: nowValue + 20,
    leaseId: claimB.enrichment_lease_id,
  });
  assert.equal(completedB.enrichment, 'done');
  assert.equal(completedB.attachments.length, 1);
  assert.equal(completedB.attachments[0].path, '/tmp/race.png');
});

test('regression: enrichment lease fencing rejects malformed INBOX_LEASE_REQUIRED and expired INBOX_LEASE_EXPIRED', (t) => {
  const t0 = 1_700_000_000_000;
  const inbox = createInboundInbox({
    dir: inboxDir(t),
    now: () => t0,
    coalesceMs: 0,
    ackTimeoutMs: 5_000,
    scrubber,
  });
  inbox.enqueue(baseRecord({ message_id: 'om_fence_checks' }));
  const claimed = inbox.claimEnrichment('om_fence_checks', { at: t0 });
  const expiresAt = claimed.enrichment_lease_expires_at;

  for (const badLease of ['', '   ', 'bad\nlease', 123, 'x'.repeat(129)]) {
    assert.throws(
      () => inbox.completeEnrichment('om_fence_checks', { text: 'ok', at: t0 + 1, leaseId: badLease }),
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_REQUIRED',
    );
    assert.throws(
      () => inbox.failEnrichment('om_fence_checks', { error: 'boom', at: t0 + 1, leaseId: badLease }),
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_REQUIRED',
    );
  }

  for (const expiredAt of [expiresAt, expiresAt + 1]) {
    assert.throws(
      () =>
        inbox.completeEnrichment('om_fence_checks', {
          text: 'late',
          at: expiredAt,
          leaseId: claimed.enrichment_lease_id,
        }),
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_EXPIRED',
    );
    assert.throws(
      () =>
        inbox.failEnrichment('om_fence_checks', {
          error: 'late',
          at: expiredAt,
          leaseId: claimed.enrichment_lease_id,
        }),
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_LEASE_EXPIRED',
    );
  }

  // Recalled-record no-op behavior is preserved before lease validation.
  inbox.markRecalled('om_fence_checks', { at: t0 + 10 });
  const recalledComplete = inbox.completeEnrichment('om_fence_checks', {
    text: 'ignored',
    at: expiresAt + 100,
    leaseId: '',
  });
  assert.equal(recalledComplete.state, 'recalled');
  const recalledFail = inbox.failEnrichment('om_fence_checks', {
    error: 'ignored',
    at: expiresAt + 100,
    leaseId: 'stale-lease',
  });
  assert.equal(recalledFail.state, 'recalled');
});
