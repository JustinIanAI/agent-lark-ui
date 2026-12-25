import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ackInboundMessages, createInboundInbox, InboundInboxError, deriveBatchId } from '../src/inbound-inbox.mjs';

function fixedNow(startMs = 1_700_000_000_000) {
  let t = startMs;
  return () => {
    const value = t;
    t += 1;
    return value;
  };
}

function mutableNow(startMs = 1_700_000_000_000) {
  const state = { t: startMs };
  return {
    state,
    now: () => state.t,
  };
}

function scrubber(text) {
  return String(text).replace(/top-secret-token/g, '[redacted]');
}

function inboxDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-recall-'));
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

function makeInbox(t, options = {}) {
  const dir = inboxDir(t);
  return {
    dir,
    inbox: createInboundInbox({
      dir,
      now: options.now ?? fixedNow(),
      scrubber,
      coalesceMs: 0,
      ...options,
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

function markReady(inbox, messageId) {
  inbox.claimEnrichment(messageId);
  return inbox.completeEnrichment(messageId, {
    text: inbox.recordFor(messageId).text,
  });
}

function enqueueReady(inbox, overrides = {}) {
  const record = inbox.enqueue(baseRecord(overrides));
  markReady(inbox, record.message_id);
  return inbox.recordFor(record.message_id);
}

function assertCode(code) {
  return (error) => error instanceof InboundInboxError && error.code === code;
}

test('V11-T2 recall: legacy v1.0 records get additive recall defaults and recalled status counts', (t) => {
  const { dir, inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const [file] = recordFiles(dir);
  const filePath = path.join(dir, file);
  const legacy = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  delete legacy.recalled_at;
  delete legacy.recall_type;
  delete legacy.recalled_after_dispatch;
  delete legacy.recall_source;
  delete legacy.append_of;
  fs.writeFileSync(filePath, JSON.stringify(legacy));

  const read = inbox.recordFor('om_1');
  assert.equal(read.recalled_at, null);
  assert.equal(read.recall_type, null);
  assert.equal(read.recalled_after_dispatch, false);
  assert.equal(read.recall_source, null);
  assert.equal(read.append_of, null);
  assert.deepEqual(inbox.status(), {
    received: 1,
    in_flight: 0,
    dispatched: 0,
    acked: 0,
    recalled: 0,
    dead_letter: 0,
    corrupt: 0,
    total: 1,
  });

  const result = inbox.markRecalled('om_1', {
    at: 1_700_000_001_000,
    recallType: 'message_owner',
    source: 'inbound_event',
  });
  assert.equal(result.outcome, 'recalled');
  assert.equal(result.record.state, 'recalled');
  assert.equal(inbox.status().recalled, 1);
  assert.equal(inbox.status().received, 0);
});

test('V11-T2 recall: received -> recalled and repeat is already_recalled without a new revision', (t) => {
  const { dir, inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const before = recordFiles(dir).length;
  const result = inbox.markRecalled('om_1', {
    at: 1_700_000_000_500,
    recallType: 'group_owner',
    source: 'inbound_event',
  });
  assert.equal(result.outcome, 'recalled');
  assert.equal(result.record.state, 'recalled');
  assert.equal(result.record.recalled_at, 1_700_000_000_500);
  assert.equal(result.record.recall_type, 'group_owner');
  assert.equal(result.record.recall_source, 'inbound_event');
  assert.equal(result.record.recalled_after_dispatch, false);
  assert.equal(result.record.state_version, 2);
  // Transitioning received -> recalled moves the record from active/ to terminal/ and unlinks superseded active/ r1.
  assert.equal(recordFiles(dir).length, 1);

  const repeat = inbox.markRecalled('om_1', { at: 1_800_000_000_000 });
  assert.equal(repeat.outcome, 'already_recalled');
  assert.equal(repeat.record.state_version, 2);
  assert.equal(recordFiles(dir).length, 1);
  assert.equal(inbox.recordFor('om_1').state_version, 2);
});

test('V11-T2 recall: in_flight external annotation leaves state/lease unchanged and excludes dispatch', (t) => {
  const { dir, inbox } = makeInbox(t);
  enqueueReady(inbox);
  const claimed = inbox.claimBatch('oc_1', { at: 1_700_000_000_100 })[0];
  const before = recordFiles(dir).length;
  const result = inbox.markRecalled('om_1', {
    at: 1_700_000_000_200,
    recallType: 'group_manager',
    source: 'inbound_event',
  });
  assert.equal(result.outcome, 'annotated_in_flight');
  assert.equal(result.state, 'in_flight');
  const annotated = inbox.recordFor('om_1');
  assert.equal(annotated.state, 'in_flight');
  assert.equal(annotated.lease_id, claimed.lease_id);
  assert.equal(annotated.lease_expires_at, claimed.lease_expires_at);
  assert.equal(annotated.recalled_at, 1_700_000_000_200);
  assert.equal(annotated.state_version, claimed.state_version + 1);
  assert.equal(recordFiles(dir).length, before + 1);

  const repeat = inbox.markRecalled('om_1', { at: 1_900_000_000_000 });
  assert.equal(repeat.outcome, 'already_recalled');
  assert.equal(recordFiles(dir).length, before + 1);

  assert.throws(
    () => inbox.assertDispatchable(['om_1'], { leaseId: claimed.lease_id, at: 1_700_000_000_300 }),
    assertCode('INBOX_RECALLED'),
  );
  assert.throws(
    () =>
      inbox.markDispatched(['om_1'], {
        batchId: claimed.batch_id,
        leaseId: claimed.lease_id,
        at: 1_700_000_000_300,
      }),
    assertCode('INBOX_RECALLED'),
  );
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  assert.throws(() => inbox.releaseClaim(['om_1'], { at: 1_700_000_000_400 }), assertCode('INBOX_LEASE_REQUIRED'));
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  assert.equal(inbox.recordFor('om_1').lease_id, claimed.lease_id);
  assert.deepEqual(inbox.peekUnacked({ chatId: 'oc_1' }).batches, []);
  assert.equal(inbox.claimBatch('oc_1', { at: 1_700_000_000_500 }).length, 0);

  const ack = ackInboundMessages({
    inbox,
    messageIds: ['om_1'],
    now: 1_700_000_000_600,
    leaseId: claimed.lease_id,
  });
  assert.equal(ack.ok, true);
  assert.deepEqual(ack.recalled, ['om_1']);
  assert.deepEqual(ack.acked, []);
  assert.deepEqual(ack.errors, []);
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  assert.throws(
    () =>
      inbox.ackClaimed('om_1', {
        leaseId: claimed.lease_id,
        at: 1_700_000_000_700,
      }),
    assertCode('INBOX_INVALID_TRANSITION'),
  );
});

test('V11-T2 recall: in_flight owning lease -> recalled; wrong or expired lease fails closed', (t) => {
  const { state, now } = mutableNow(1_000_000);
  const { inbox } = makeInbox(t, { now, ackTimeoutMs: 1_000 });
  enqueueReady(inbox);
  const claimed = inbox.claimBatch('oc_1', { at: state.t })[0];

  assert.throws(
    () => inbox.markRecalled('om_1', { at: state.t, leaseId: 'wrong-lease' }),
    assertCode('INBOX_LEASE_MISMATCH'),
  );
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  state.t = claimed.lease_expires_at + 1;
  assert.throws(
    () => inbox.markRecalled('om_1', { at: state.t, leaseId: claimed.lease_id }),
    assertCode('INBOX_LEASE_EXPIRED'),
  );
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');

  const at = claimed.lease_expires_at - 1;
  const result = inbox.markRecalled('om_1', {
    at,
    leaseId: claimed.lease_id,
    recallType: 'message_owner',
    source: 'inbound_event',
  });
  assert.equal(result.outcome, 'recalled');
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'recalled');
  assert.equal(record.recalled_after_dispatch, false);
  assert.equal(record.lease_id, null);
  assert.equal(record.lease_expires_at, null);
});

test('V11-T2 recall: dispatched -> recalled sets recalled_after_dispatch and late ack maps to recalled bucket', (t) => {
  const { inbox } = makeInbox(t);
  enqueueReady(inbox);
  const claimed = inbox.claimBatch('oc_1', { at: 1_700_000_000_100 })[0];
  inbox.markDispatched(['om_1'], {
    batchId: claimed.batch_id,
    leaseId: claimed.lease_id,
    at: 1_700_000_000_200,
  });
  const result = inbox.markRecalled('om_1', {
    at: 1_700_000_000_300,
    recallType: 'message_owner',
    source: 'inbound_event',
  });
  assert.equal(result.outcome, 'recalled');
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'recalled');
  assert.equal(record.recalled_after_dispatch, true);
  assert.equal(record.lease_id, null);

  assert.throws(() => inbox.ack(['om_1'], { at: 1_700_000_000_400 }), assertCode('INBOX_INVALID_TRANSITION'));
  const envelope = ackInboundMessages({
    inbox,
    messageIds: ['om_1'],
    now: 1_700_000_000_400,
  });
  assert.equal(envelope.ok, true);
  assert.deepEqual(envelope.recalled, ['om_1']);
  assert.deepEqual(envelope.acked, []);
  assert.deepEqual(envelope.errors, []);
  assert.equal(inbox.recordFor('om_1').state, 'recalled');

  assert.deepEqual(inbox.requeueUnacked(['om_1'], { at: 1_700_000_000_500 }), []);
  assert.equal(inbox.recordFor('om_1').state, 'recalled');
});

test('V11-T2 recall: acked and dead_letter annotate at most once and never resurrect', (t) => {
  const { dir, inbox } = makeInbox(t);
  enqueueReady(inbox);
  const claimed = inbox.claimBatch('oc_1', { at: 1000 })[0];
  inbox.markDispatched(['om_1'], {
    batchId: claimed.batch_id,
    leaseId: claimed.lease_id,
    at: 1001,
  });
  inbox.ack(['om_1'], { at: 1002 });
  const acked = inbox.markRecalled('om_1', {
    at: 1003,
    recallType: 'group_owner',
    source: 'inbound_event',
  });
  assert.equal(acked.outcome, 'annotated_acked');
  const ackedRecord = inbox.recordFor('om_1');
  assert.equal(ackedRecord.state, 'acked');
  assert.equal(ackedRecord.acked_at, 1002);
  assert.equal(ackedRecord.recalled_at, 1003);
  const revs = recordFiles(dir).length;
  const repeatAck = inbox.markRecalled('om_1', { at: 1004 });
  assert.equal(repeatAck.outcome, 'already_recalled');
  assert.equal(recordFiles(dir).length, revs);

  inbox.enqueue(baseRecord({ message_id: 'om_dead' }));
  markReady(inbox, 'om_dead');
  inbox.markDeadLetter(['om_dead'], { error: 'failed', at: 2000 });
  const dead = inbox.markRecalled('om_dead', {
    at: 2001,
    recallType: 'enterprise_manager',
    source: 'inbound_event',
  });
  assert.equal(dead.outcome, 'annotated_dead_letter');
  assert.equal(inbox.recordFor('om_dead').state, 'dead_letter');
  assert.equal(inbox.recordFor('om_dead').recalled_at, 2001);
  assert.equal(inbox.markRecalled('om_dead', { at: 2002 }).outcome, 'already_recalled');
  assert.equal(inbox.recordFor('om_dead').state, 'dead_letter');
});

test('V11-T2 recall: chat mismatch is ignored without a write; invalid chat is not checked', (t) => {
  const { dir, inbox } = makeInbox(t);
  inbox.enqueue(baseRecord());
  const before = recordFiles(dir).length;
  const result = inbox.markRecalled('om_1', {
    chatId: 'oc_other',
    at: 1234,
    recallType: 'group_owner',
  });
  assert.equal(result.outcome, 'ignored_chat_mismatch');
  assert.equal(recordFiles(dir).length, before);
  assert.equal(inbox.recordFor('om_1').state, 'received');
  assert.equal(inbox.recordFor('om_1').recalled_at, null);
  const ok = inbox.markRecalled('om_1', { chatId: 'oc_1', at: 1235 });
  assert.equal(ok.outcome, 'recalled');
  assert.equal(inbox.recordFor('om_1').recall_source, 'inbound_event');
});

test('V11-T2 recall: CAS conflicts retry a bounded number and then report conflict', (t) => {
  const dir1 = inboxDir(t);
  let conflicts = 0;
  const inbox1 = createInboundInbox({
    dir: dir1,
    now: () => 1000,
    scrubber,
    linkSync: (existingPath, newPath) => {
      if (conflicts > 0) {
        conflicts -= 1;
        const error = new Error('exists');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(existingPath, newPath);
    },
  });
  inbox1.enqueue(baseRecord());
  conflicts = 2;
  const recovered = inbox1.markRecalled('om_1', { at: 1001 });
  assert.equal(recovered.outcome, 'recalled');
  assert.equal(conflicts, 0);
  assert.equal(inbox1.recordFor('om_1').state, 'recalled');

  const dir2 = inboxDir(t);
  let alwaysConflicts = 0;
  const inbox2 = createInboundInbox({
    dir: dir2,
    now: () => 2000,
    scrubber,
    linkSync: (existingPath, newPath) => {
      if (alwaysConflicts > 0) {
        alwaysConflicts -= 1;
        const error = new Error('exists');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(existingPath, newPath);
    },
  });
  inbox2.enqueue(baseRecord());
  const before = recordFiles(dir2).length;
  alwaysConflicts = 3;
  const conflicted = inbox2.markRecalled('om_1', { at: 2001 });
  assert.deepEqual(conflicted, { outcome: 'conflict', message_id: 'om_1' });
  assert.equal(alwaysConflicts, 0);
  assert.equal(recordFiles(dir2).length, before);
  assert.equal(inbox2.recordFor('om_1').state, 'received');
});

test('V11-T2 recall: assertDispatchable validates members read-only and never writes', (t) => {
  const { dir, inbox } = makeInbox(t);
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  const leaseId = claimed[0].lease_id;
  const filesBefore = recordFiles(dir);
  const mtimesBefore = filesBefore.map((name) => fs.statSync(path.join(dir, name)).mtimeMs);
  const checked = inbox.assertDispatchable(['om_a', 'om_b'], {
    leaseId,
    at: 1001,
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.members.length, 2);
  assert.deepEqual(
    checked.members.map((member) => member.message_id),
    ['om_a', 'om_b'],
  );

  assert.throws(() => inbox.assertDispatchable(['om_a'], { at: 1001 }), assertCode('INBOX_LEASE_REQUIRED'));
  assert.throws(
    () => inbox.assertDispatchable(['om_a'], { leaseId: 'wrong', at: 1001 }),
    assertCode('INBOX_LEASE_MISMATCH'),
  );
  assert.throws(
    () =>
      inbox.assertDispatchable(['om_a'], {
        leaseId,
        at: claimed[0].lease_expires_at,
      }),
    assertCode('INBOX_LEASE_EXPIRED'),
  );
  inbox.markRecalled('om_b', { at: 1002 });
  assert.throws(() => inbox.assertDispatchable(['om_a', 'om_b'], { leaseId, at: 1003 }), assertCode('INBOX_RECALLED'));
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').state, 'in_flight');

  const filesAfter = recordFiles(dir);
  for (const name of filesBefore) {
    assert.equal(filesAfter.includes(name), true);
  }
  filesBefore.forEach((name, index) => {
    assert.equal(fs.statSync(path.join(dir, name)).mtimeMs, mtimesBefore[index]);
  });
});

test('V11-T2 recall: markDispatched pre-checks all members and post-2xx finalizes recalled + peers', (t) => {
  const { dir, inbox } = makeInbox(t);
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  const leaseId = claimed[0].lease_id;
  const batchId = claimed[0].batch_id;
  inbox.markRecalled('om_b', { at: 1001 });
  const revA = inbox.recordFor('om_a').state_version;
  const revB = inbox.recordFor('om_b').state_version;
  assert.throws(() => inbox.markDispatched(['om_a', 'om_b'], { batchId, at: 1002 }), assertCode('INBOX_RECALLED'));
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  assert.equal(inbox.recordFor('om_a').state_version, revA);
  assert.equal(inbox.recordFor('om_b').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').state_version, revB);

  const finalized = inbox.markDispatched(['om_a', 'om_b'], {
    batchId,
    leaseId,
    at: 1003,
    afterDelivery: true,
  });
  assert.deepEqual(finalized, {
    dispatched_ids: ['om_a'],
    recalled_ids: ['om_b'],
  });
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'dispatched');
  assert.equal(a.dispatched_at, 1003);
  assert.equal(a.lease_id, null);
  assert.equal(b.state, 'recalled');
  assert.equal(b.recalled_after_dispatch, true);
  assert.equal(b.lease_id, null);
  assert.equal(b.lease_expires_at, null);
  assert.equal(inbox.status().dispatched, 1);
  assert.equal(inbox.status().recalled, 1);
});

test('V11-T2 recall: markDispatched is all-or-nothing on member publish failure', (t) => {
  const dir = inboxDir(t);
  let failNext = false;
  let publishCalls = 0;
  const inbox = createInboundInbox({
    dir,
    now: fixedNow(),
    scrubber,
    coalesceMs: 0,
    linkSync: (existingPath, newPath) => {
      publishCalls += 1;
      if (failNext && publishCalls > 1) {
        failNext = false;
        const error = new Error('exists');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(existingPath, newPath);
    },
  });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  publishCalls = 0;
  failNext = true;
  assert.throws(
    () =>
      inbox.markDispatched(['om_a', 'om_b'], {
        batchId: claimed[0].batch_id,
        at: 1001,
      }),
    assertCode('INBOX_CAS_CONFLICT'),
  );
  failNext = false;
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  assert.equal(inbox.recordFor('om_a').dispatched_at, null);
  assert.equal(inbox.recordFor('om_b').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').dispatched_at, null);
});

test('V11-T2 recall: releaseClaim lease-fenced maps recalled members to recalled and peers to received', (t) => {
  const { state, now } = mutableNow(1_000_000);
  const { inbox } = makeInbox(t, { now, ackTimeoutMs: 10_000 });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: state.t });
  const leaseId = claimed[0].lease_id;
  inbox.markRecalled('om_b', { at: state.t + 1 });

  assert.throws(
    () =>
      inbox.releaseClaim(['om_a', 'om_b'], {
        at: state.t + 2,
        error: 'pre-forward abort',
        leaseId: 'stale-lease',
      }),
    assertCode('INBOX_LEASE_MISMATCH'),
  );
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').lease_id, leaseId);

  const expiredAt = claimed[0].lease_expires_at + 1;
  assert.throws(
    () =>
      inbox.releaseClaim(['om_a', 'om_b'], {
        at: expiredAt,
        error: 'pre-forward abort',
        leaseId,
      }),
    assertCode('INBOX_LEASE_EXPIRED'),
  );
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  assert.equal(inbox.recordFor('om_b').state, 'in_flight');

  const released = inbox.releaseClaim(['om_a', 'om_b'], {
    at: state.t + 3,
    error: 'pre-forward abort',
    leaseId,
  });
  assert.equal(Array.isArray(released), true);
  assert.equal(released.length, 2);
  assert.equal(inbox.recordFor('om_a').state, 'received');
  assert.equal(inbox.recordFor('om_a').lease_id, null);
  assert.equal(inbox.recordFor('om_b').state, 'recalled');
  assert.equal(inbox.recordFor('om_b').recalled_after_dispatch, false);
  assert.equal(inbox.recordFor('om_b').lease_id, null);
});

test('V11-T2 recall: reclaimExpiredLease maps recalled-annotated in_flight to recalled', (t) => {
  const { state, now } = mutableNow(1_000_000);
  const { inbox } = makeInbox(t, { now, ackTimeoutMs: 1_000 });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: state.t });
  inbox.markRecalled('om_b', { at: state.t + 1 });
  const recovered = inbox.reclaimExpiredLease({ at: claimed[0].lease_expires_at });
  assert.equal(recovered.length, 2);
  assert.equal(inbox.recordFor('om_a').state, 'received');
  const b = inbox.recordFor('om_b');
  assert.equal(b.state, 'recalled');
  assert.equal(b.recalled_after_dispatch, false);
  assert.equal(b.lease_id, null);
  assert.equal(b.lease_expires_at, null);
});

test('V11-T2 recall: existing received group minus a recalled member re-derives batch_id', (t) => {
  const { inbox } = makeInbox(t);
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  const oldBatchId = claimed[0].batch_id;
  assert.equal(oldBatchId, deriveBatchId('oc_1', ['om_a', 'om_b']));
  assert.equal(inbox.claimBatch('oc_1', { at: 1001 }).length, 0);
  inbox.markRecalled('om_b', { at: 1002 });
  inbox.releaseClaim(['om_a', 'om_b'], {
    at: 1003,
    error: 'abort',
    leaseId: claimed[0].lease_id,
  });
  assert.equal(inbox.recordFor('om_a').state, 'received');
  assert.equal(inbox.recordFor('om_a').batch_id, oldBatchId);
  assert.equal(inbox.recordFor('om_b').state, 'recalled');
  const next = inbox.claimBatch('oc_1', { at: 1004 });
  assert.equal(next.length, 1);
  assert.equal(next[0].message_id, 'om_a');
  assert.equal(next[0].batch_id, deriveBatchId('oc_1', ['om_a']));
  assert.notEqual(next[0].batch_id, oldBatchId);
  assert.equal(next[0].append_of, null);
  assert.equal(inbox.recordFor('om_b').state, 'recalled');
  assert.equal(inbox.recordFor('om_b').batch_id, oldBatchId);
});

test('V11-T2 recall: enrichment on recalled is skipped/no-op and never reverts state', (t) => {
  const { dir, inbox } = makeInbox(t);
  inbox.enqueue(baseRecord({ message_id: 'om_1' }));
  inbox.claimEnrichment('om_1', { at: 1000 });
  inbox.markRecalled('om_1', { at: 1001 });
  const before = recordFiles(dir).length;
  const current = inbox.recordFor('om_1');
  assert.equal(current.state, 'recalled');
  assert.equal(current.enrichment, 'claimed');
  const completed = inbox.completeEnrichment('om_1', {
    text: 'late',
    at: 1002,
  });
  assert.equal(completed.state, 'recalled');
  assert.equal(completed.enrichment, 'claimed');
  assert.equal(completed.text, 'hello');
  assert.equal(completed.state_version, current.state_version);
  const failed = inbox.failEnrichment('om_1', { error: 'late', at: 1003 });
  assert.equal(failed.state, 'recalled');
  assert.equal(failed.enrichment, 'claimed');
  assert.equal(failed.state_version, current.state_version);
  assert.deepEqual(inbox.reclaimExpiredEnrichment({ at: 9_999_999_999_999 }), []);
  assert.equal(recordFiles(dir).length, before);

  inbox.enqueue(baseRecord({ message_id: 'om_2' }));
  inbox.markRecalled('om_2', { at: 2000 });
  assert.throws(() => inbox.claimEnrichment('om_2', { at: 2001 }), assertCode('INBOX_INVALID_TRANSITION'));
  assert.equal(inbox.recordFor('om_2').state, 'recalled');
});

test('V11-T2 recall: enqueue stays idempotent on recalled and GC retains like acked', (t) => {
  const { dir, inbox } = makeInbox(t, { retentionMs: 10_000 });
  inbox.enqueue(baseRecord({ message_id: 'om_old' }));
  inbox.markRecalled('om_old', { at: 5_000 });
  inbox.enqueue(baseRecord({ message_id: 'om_new' }));
  inbox.markRecalled('om_new', { at: 100_000 });
  const before = recordFiles(dir).length;
  const again = inbox.enqueue(baseRecord({ message_id: 'om_old', text: 'changed' }));
  assert.equal(again.state, 'recalled');
  assert.equal(again.recalled_at, 5_000);
  assert.equal(recordFiles(dir).length, before);

  const gcResult = inbox.gc({ at: 15_000 });
  assert.equal(gcResult.removed >= 1, true);
  assert.throws(() => inbox.recordFor('om_old'), assertCode('INBOX_RECORD_NOT_FOUND'));
  assert.equal(inbox.recordFor('om_new').state, 'recalled');
  assert.equal(inbox.status().recalled, 1);
});

test('V11-T2 recall: owner lease promotes annotated in_flight to terminal recalled', (t) => {
  const { inbox } = makeInbox(t);
  enqueueReady(inbox, { message_id: 'om_1' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  const annotated = inbox.markRecalled('om_1', {
    at: 1001,
    recallType: 'message_owner',
  });
  assert.equal(annotated.outcome, 'annotated_in_flight');
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
  assert.equal(inbox.recordFor('om_1').lease_id, claimed[0].lease_id);

  assert.throws(
    () => inbox.markRecalled('om_1', { at: 1002, leaseId: 'wrong-lease' }),
    assertCode('INBOX_LEASE_MISMATCH'),
  );
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');

  const promoted = inbox.markRecalled('om_1', {
    at: 1003,
    leaseId: claimed[0].lease_id,
  });
  assert.equal(promoted.outcome, 'recalled');
  const record = inbox.recordFor('om_1');
  assert.equal(record.state, 'recalled');
  assert.equal(record.recalled_at, 1001);
  assert.equal(record.recall_type, 'message_owner');
  assert.equal(record.recalled_after_dispatch, false);
  assert.equal(record.lease_id, null);
  assert.equal(record.lease_expires_at, null);
});

test('V11-T2 recall: post-2xx afterDelivery retries a recall CAS race without rolling back finalized peers', (t) => {
  const dir = inboxDir(t);
  let armed = false;
  let calls = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => 1_000,
    scrubber,
    coalesceMs: 0,
    linkSync: (src, dest) => {
      if (armed) {
        calls += 1;
        if (calls === 2) {
          inbox.markRecalled('om_b', { at: 1001 });
        }
      }
      return fs.linkSync(src, dest);
    },
  });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1000 });
  const batchId = claimed[0].batch_id;
  const leaseId = claimed[0].lease_id;

  armed = true;
  const finalized = inbox.markDispatched(['om_a', 'om_b'], {
    batchId,
    leaseId,
    at: 1002,
    afterDelivery: true,
  });
  armed = false;
  assert.deepEqual(finalized, {
    dispatched_ids: ['om_a'],
    recalled_ids: ['om_b'],
  });
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'dispatched');
  assert.equal(a.lease_id, null);
  assert.equal(b.state, 'recalled');
  assert.equal(b.recalled_after_dispatch, true);
  assert.equal(b.recalled_at, 1001);
  assert.equal(b.lease_id, null);
  assert.equal(inbox.status().dispatched, 1);
  assert.equal(inbox.status().recalled, 1);
});

test('V11-T2 recall: enrichment completion/failure CAS race with recall returns live no-op', (t) => {
  for (const operation of ['complete', 'fail']) {
    const dir = inboxDir(t);
    let armed = false;
    let triggered = false;
    const inbox = createInboundInbox({
      dir,
      now: () => 1_000,
      scrubber,
      linkSync: (src, dest) => {
        if (armed && !triggered) {
          triggered = true;
          inbox.markRecalled('om_1', { at: 1001 });
        }
        return fs.linkSync(src, dest);
      },
    });
    inbox.enqueue(baseRecord({ message_id: 'om_1' }));
    inbox.claimEnrichment('om_1', { at: 1000 });
    armed = true;
    const result =
      operation === 'complete'
        ? inbox.completeEnrichment('om_1', { text: 'late', at: 1002 })
        : inbox.failEnrichment('om_1', { error: 'late', at: 1002 });
    armed = false;
    assert.equal(triggered, true);
    assert.equal(result.state, 'recalled');
    assert.equal(result.enrichment, 'claimed');
    assert.equal(result.text, 'hello');
    assert.equal(result.state_version, 3);
    assert.equal(inbox.recordFor('om_1').state, 'recalled');
    assert.equal(inbox.recordFor('om_1').enrichment, 'claimed');
  }
});

test('V11-T2 recall: recall-forced batch_id re-derivation survives recalled member GC', (t) => {
  const { inbox } = makeInbox(t, { retentionMs: 10_000 });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
  const oldBatchId = claimed[0].batch_id;
  inbox.markRecalled('om_b', { at: 1_001 });
  inbox.releaseClaim(['om_a', 'om_b'], {
    at: 1_002,
    error: 'abort',
    leaseId: claimed[0].lease_id,
  });
  assert.equal(inbox.recordFor('om_a').state, 'received');
  assert.equal(inbox.recordFor('om_a').batch_id, oldBatchId);

  const removed = inbox.gc({ at: 11_003 });
  assert.equal(removed.removed >= 1, true);
  assert.throws(() => inbox.recordFor('om_b'), assertCode('INBOX_RECORD_NOT_FOUND'));
  assert.equal(inbox.recordFor('om_a').state, 'received');
  const next = inbox.claimBatch('oc_1', { at: 11_004 });
  assert.equal(next.length, 1);
  assert.equal(next[0].message_id, 'om_a');
  assert.equal(next[0].batch_id, deriveBatchId('oc_1', ['om_a']));
  assert.notEqual(next[0].batch_id, oldBatchId);
  assert.equal(next[0].append_of, null);
});

test('V11-T2 recall: claim rollback turns a concurrently annotated member into recalled, not received', (t) => {
  const dir = inboxDir(t);
  const state = { t: 1_000 };
  let armed = false;
  let calls = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => state.t,
    scrubber,
    coalesceMs: 0,
    linkSync: (src, dest) => {
      if (armed) {
        calls += 1;
        if (calls === 2) {
          inbox.markRecalled('om_a', { at: 1_001 });
          const error = new Error('exists');
          /** @type {any} */ (error).code = 'EEXIST';
          throw error;
        }
      }
      return fs.linkSync(src, dest);
    },
  });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  armed = true;
  const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
  armed = false;
  assert.deepEqual(claimed, []);
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'recalled');
  assert.equal(a.recalled_at, 1_001);
  assert.equal(a.recalled_after_dispatch, false);
  assert.equal(a.lease_id, null);
  assert.equal(b.state, 'received');
  assert.equal(inbox.status().recalled, 1);
  assert.equal(inbox.status().received, 1);
  const retry = inbox.claimBatch('oc_1', { at: 1_002 });
  assert.deepEqual(
    retry.map((record) => record.message_id),
    ['om_b'],
  );
});

test('V11-T2 recall: bulk ACK CAS race with recall maps to recalled bucket, not errors', (t) => {
  {
    const dir = inboxDir(t);
    let armed = false;
    let triggered = false;
    const inbox = createInboundInbox({
      dir,
      now: () => 1_000,
      scrubber,
      coalesceMs: 0,
      linkSync: (src, dest) => {
        if (armed && !triggered) {
          triggered = true;
          inbox.markRecalled('om_1', { at: 1_001 });
        }
        return fs.linkSync(src, dest);
      },
    });
    enqueueReady(inbox, { message_id: 'om_1' });
    const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
    armed = true;
    const envelope = ackInboundMessages({
      inbox,
      messageIds: ['om_1'],
      leaseId: claimed[0].lease_id,
      now: 1_002,
    });
    armed = false;
    assert.equal(triggered, true);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.recalled, ['om_1']);
    assert.deepEqual(envelope.acked, []);
    assert.deepEqual(envelope.in_flight, []);
    assert.deepEqual(envelope.errors, []);
    assert.equal(inbox.recordFor('om_1').recalled_at, 1_001);
  }
  {
    const dir = inboxDir(t);
    let armed = false;
    let triggered = false;
    const inbox = createInboundInbox({
      dir,
      now: () => 1_000,
      scrubber,
      coalesceMs: 0,
      linkSync: (src, dest) => {
        if (armed && !triggered) {
          triggered = true;
          inbox.markRecalled('om_1', { at: 1_002 });
        }
        return fs.linkSync(src, dest);
      },
    });
    enqueueReady(inbox, { message_id: 'om_1' });
    const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
    inbox.markDispatched(['om_1'], {
      batchId: claimed[0].batch_id,
      leaseId: claimed[0].lease_id,
      at: 1_001,
    });
    armed = true;
    const envelope = ackInboundMessages({
      inbox,
      messageIds: ['om_1'],
      now: 1_003,
    });
    armed = false;
    assert.equal(triggered, true);
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.recalled, ['om_1']);
    assert.deepEqual(envelope.acked, []);
    assert.deepEqual(envelope.errors, []);
    const record = inbox.recordFor('om_1');
    assert.equal(record.state, 'recalled');
    assert.equal(record.recalled_after_dispatch, true);
  }
});

test('V11-T2 recall: existing group batch_id is preserved across batchByRoot config change without recall', (t) => {
  const dir = inboxDir(t);
  const legacy = createInboundInbox({
    dir,
    now: () => 1_000,
    scrubber,
    coalesceMs: 0,
    batchByRoot: false,
  });
  enqueueReady(legacy, { message_id: 'om_a', root_id: 'root-r' });
  enqueueReady(legacy, { message_id: 'om_b', root_id: 'root-r' });
  const claimed = legacy.claimBatch('oc_1', { at: 1_000 });
  const storedBatchId = claimed[0].batch_id;
  assert.equal(storedBatchId, deriveBatchId('oc_1', ['om_a', 'om_b']));
  legacy.releaseClaim(['om_a', 'om_b'], {
    at: 1_001,
    error: 'abort',
    leaseId: claimed[0].lease_id,
  });

  const upgraded = createInboundInbox({
    dir,
    now: () => 2_000,
    scrubber,
    coalesceMs: 0,
    batchByRoot: true,
  });
  const candidates = upgraded.listClaimCandidates('oc_1');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].key, storedBatchId);
  assert.equal(candidates[0].kind, 'existing');
  const next = upgraded.claimBatch('oc_1', { at: 2_000 });
  assert.equal(next.length, 2);
  assert.equal(next[0].batch_id, storedBatchId);
  assert.equal(next[1].batch_id, storedBatchId);
  assert.equal(next[0].append_of, null);
});

test('V11-T2 recall: afterDelivery never rewrites terminal recalled annotations on acked or dead_letter', (t) => {
  {
    const { inbox } = makeInbox(t);
    enqueueReady(inbox, { message_id: 'om_a' });
    enqueueReady(inbox, { message_id: 'om_b' });
    const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
    const leaseId = claimed[0].lease_id;
    const batchId = claimed[0].batch_id;
    inbox.ackClaimed('om_b', { leaseId, at: 1_001 });
    inbox.markRecalled('om_b', { at: 1_002 });
    assert.equal(inbox.recordFor('om_b').state, 'acked');
    const finalized = inbox.markDispatched(['om_a', 'om_b'], {
      batchId,
      leaseId,
      at: 1_003,
      afterDelivery: true,
    });
    assert.deepEqual(finalized, {
      dispatched_ids: ['om_a'],
      recalled_ids: ['om_b'],
    });
    const a = inbox.recordFor('om_a');
    const b = inbox.recordFor('om_b');
    assert.equal(a.state, 'dispatched');
    assert.equal(b.state, 'acked');
    assert.equal(b.acked_at, 1_001);
    assert.equal(b.recalled_at, 1_002);
    assert.equal(b.recalled_after_dispatch, false);
    assert.equal(b.lease_id, null);
    assert.equal(inbox.status().recalled, 0);
  }
  {
    const { inbox } = makeInbox(t);
    enqueueReady(inbox, { message_id: 'om_a' });
    enqueueReady(inbox, { message_id: 'om_b' });
    const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
    const leaseId = claimed[0].lease_id;
    const batchId = claimed[0].batch_id;
    inbox.markDeadLetter(['om_b'], { at: 2_001, error: 'dead' });
    inbox.markRecalled('om_b', { at: 2_002 });
    assert.equal(inbox.recordFor('om_b').state, 'dead_letter');
    const finalized = inbox.markDispatched(['om_a', 'om_b'], {
      batchId,
      leaseId,
      at: 2_003,
      afterDelivery: true,
    });
    assert.deepEqual(finalized, {
      dispatched_ids: ['om_a'],
      recalled_ids: ['om_b'],
    });
    const a = inbox.recordFor('om_a');
    const b = inbox.recordFor('om_b');
    assert.equal(a.state, 'dispatched');
    assert.equal(b.state, 'dead_letter');
    assert.equal(b.dead_letter_at, 2_001);
    assert.equal(b.recalled_at, 2_002);
    assert.equal(b.lease_id, null);
    assert.equal(inbox.status().recalled, 0);
  }
});

test('V11-T2 recall: releaseClaim retries a concurrent recall CAS race into recalled + received', (t) => {
  const dir = inboxDir(t);
  let armed = false;
  let triggered = false;
  const inbox = createInboundInbox({
    dir,
    now: () => 1_000,
    scrubber,
    coalesceMs: 0,
    linkSync: (src, dest) => {
      if (armed && !triggered) {
        triggered = true;
        inbox.markRecalled('om_b', { at: 1_001 });
      }
      return fs.linkSync(src, dest);
    },
  });
  enqueueReady(inbox, { message_id: 'om_a' });
  enqueueReady(inbox, { message_id: 'om_b' });
  const claimed = inbox.claimBatch('oc_1', { at: 1_000 });
  armed = true;
  const released = inbox.releaseClaim(['om_a', 'om_b'], {
    at: 1_002,
    error: 'pre-forward abort',
    leaseId: claimed[0].lease_id,
  });
  armed = false;
  assert.equal(triggered, true);
  assert.equal(Array.isArray(released), true);
  assert.equal(released.length, 2);
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'received');
  assert.equal(a.lease_id, null);
  assert.equal(b.state, 'recalled');
  assert.equal(b.recalled_at, 1_001);
  assert.equal(b.recalled_after_dispatch, false);
  assert.equal(b.lease_id, null);
  assert.equal(b.lease_expires_at, null);
});
