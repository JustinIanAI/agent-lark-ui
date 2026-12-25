import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createInboundInbox, InboundInboxError } from '../src/inbound-inbox.mjs';
import {
  INBOX_CONSUMER_JSON_LIMIT_DEFAULT,
  INBOX_CONSUMER_PEER_LIMIT_MAX,
  INBOX_CONSUMER_CLAIM_LIMIT_MAX,
  createConfiguredInbox,
  peekInboundQueue,
  claimInboundQueue,
  ackInboundQueue,
} from '../src/inbox-consumer.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-consumer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scrubber(text) {
  return String(text).replaceAll('secret-value', '[redacted]');
}

function makeEnv(t, { start = 1_700_000_000_000, config = {}, inboxOptions = {} } = {}) {
  const dir = tempDir(t);
  let clock = start;
  const now = () => clock;
  const inbox = createConfiguredInbox(
    { inboundInboxDir: dir, inboundCoalesceMs: 0, ...config },
    { now, scrubber, ...inboxOptions },
  );
  return {
    dir,
    inbox,
    now,
    setClock: (value) => {
      clock = value;
    },
    getClock: () => clock,
  };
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

function markReady(inbox, messageId, at) {
  inbox.claimEnrichment(messageId, { at });
  return inbox.completeEnrichment(messageId, {
    text: `text ${messageId}`,
    at,
  });
}

function addReady(inbox, messageId, chatId, at) {
  inbox.enqueue(record(messageId, chatId));
  return markReady(inbox, messageId, at);
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      entries[name] = { dir: true, children: snapshotDir(file) };
    } else {
      entries[name] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        content: fs.readFileSync(file, 'utf8'),
      };
    }
  }
  return entries;
}

function base64Message(id) {
  return id;
}

test('REQ-W3-022: createConfiguredInbox requires an inbound inbox dir and tolerates ensure:false', (t) => {
  const dir = path.join(tempDir(t), 'not-created');
  assert.throws(
    () => createConfiguredInbox(null),
    /** @type {(error: any) => any} */ ((error) => error?.code === 'INBOX_NOT_CONFIGURED'),
  );
  assert.throws(
    () => createConfiguredInbox({ inboundInboxDir: '   ' }),
    /** @type {(error: any) => any} */ (
      (error) =>
        error?.code === 'INBOX_NOT_CONFIGURED' &&
        error.message === 'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.'
    ),
  );
  const inbox = createConfiguredInbox({ inboundInboxDir: dir }, { now: () => 1, scrubber, ensure: false });
  assert.equal(inbox.dir, path.resolve(dir));
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(peekInboundQueue({ inbox, limit: 1 }), {
    ok: true,
    mode: 'peek',
    batches: [],
    total_batches: 0,
    truncated: false,
  });
  assert.equal(fs.existsSync(dir), false, 'peek on a missing dir creates nothing');
});

test('REQ-W3-022: peekInboundQueue is strictly zero-side-effect on existing inbox', (t) => {
  const env = makeEnv(t, { inboxOptions: { ensure: true } });
  addReady(env.inbox, 'om_1', 'oc_1', env.getClock());
  env.inbox.enqueue(record('om_2', 'oc_1'));
  const before = snapshotDir(env.dir);
  const preview = peekInboundQueue({ inbox: env.inbox });
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, 'peek');
  assert.equal(preview.total_batches, 2);
  assert.deepEqual(snapshotDir(env.dir), before, 'peek must not write, chmod or prune');
  // scrubber still redacts stored secrets on read
  env.inbox.enqueue(record('om_3', 'oc_1', { text: 'secret-value' }));
  const withSecret = peekInboundQueue({ inbox: env.inbox, limit: 10 });
  assert.equal(JSON.stringify(withSecret).includes('secret-value'), false);
});

test('REQ-W3-022: peek preview shapes, enrichment/claimable grouping and deterministic ordering', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 60_000 } });
  const t0 = env.getClock();
  // oc_1 dispatched group G1
  addReady(env.inbox, 'om_c1a', 'oc_1', t0);
  addReady(env.inbox, 'om_c1b', 'oc_1', t0);
  const g1 = env.inbox.claimBatch('oc_1', { at: t0 });
  assert.equal(g1.length, 2);
  env.inbox.markDispatched(['om_c1a', 'om_c1b'], { batchId: g1[0].batch_id, at: t0 });
  // oc_1 in_flight group G2
  addReady(env.inbox, 'om_c1c', 'oc_1', t0);
  const g2 = env.inbox.claimBatch('oc_1', { at: t0 });
  assert.equal(g2.length, 1);
  // oc_1 fresh received group G3
  addReady(env.inbox, 'om_c1d', 'oc_1', t0);
  // oc_1 pending + claimed enrichment preview-only records
  env.inbox.enqueue(record('om_c1p', 'oc_1'));
  env.inbox.enqueue(record('om_c1q', 'oc_1'));
  env.inbox.claimEnrichment('om_c1q', { at: t0 });
  // oc_2 fresh ready + pending
  addReady(env.inbox, 'om_c2a', 'oc_2', t0);
  addReady(env.inbox, 'om_c2b', 'oc_2', t0);
  env.inbox.enqueue(record('om_c2p', 'oc_2'));
  // oc_3 acked and dead_letter excluded
  addReady(env.inbox, 'om_c3a', 'oc_3', t0);
  const g3 = env.inbox.claimBatch('oc_3', { at: t0 });
  env.inbox.markDispatched(['om_c3a'], { batchId: g3[0].batch_id, at: t0 });
  env.inbox.ack(['om_c3a'], { at: t0 });
  env.inbox.enqueue(record('om_c3d', 'oc_3'));
  env.inbox.markDeadLetter(['om_c3d'], { at: t0, error: 'dead' });

  const preview = peekInboundQueue({ inbox: env.inbox, limit: 100 });
  assert.equal(preview.ok, true);
  assert.equal(preview.mode, 'peek');
  assert.equal(preview.truncated, false);
  // main groups: oc_1 in_flight (G2), oc_1 dispatched (G1), oc_1 received fresh, oc_2 received fresh
  // preview-only groups last: oc_1 claimed, oc_1 pending, oc_2 pending
  const summary = preview.batches.map((batch) => [
    batch.chat_id,
    batch.state,
    batch.claimable,
    batch.batch_id === null,
  ]);
  assert.deepEqual(summary, [
    ['oc_1', 'in_flight', false, false],
    ['oc_1', 'dispatched', false, false],
    ['oc_1', 'received', true, false],
    ['oc_2', 'received', true, false],
    ['oc_1', 'received', false, true],
    ['oc_1', 'received', false, true],
    ['oc_2', 'received', false, true],
  ]);
  assert.equal(preview.batches[0].batch_id, g2[0].batch_id);
  assert.equal(preview.batches[1].batch_id, g1[0].batch_id);
  assert.equal(preview.batches[2].batch_id, env.inbox.batchIdFor('oc_1', ['om_c1d']));
  assert.equal(preview.batches[3].batch_id, env.inbox.batchIdFor('oc_2', ['om_c2a', 'om_c2b']));
  // pending-enrichment groups keyed by (chat_id, enrichment)
  assert.deepEqual(
    preview.batches.slice(4).map((batch) => batch.records.map((r) => [r.message_id, r.enrichment])),
    [[['om_c1q', 'claimed']], [['om_c1p', 'pending']], [['om_c2p', 'pending']]],
  );
  // Every batch has the exact key shape; every record has additive fields.
  for (const batch of preview.batches) {
    assert.deepEqual(Object.keys(batch).sort(), [
      'append_of',
      'batch_id',
      'chat_id',
      'claimable',
      'message_count',
      'message_ids',
      'records',
      'state',
    ]);
    assert.equal(batch.message_count, batch.message_ids.length);
    assert.equal(batch.records.length, batch.message_count);
    for (const rec of batch.records) {
      assert.equal(typeof rec.enrichment, 'string');
      assert.equal(Number.isInteger(rec.enrichment_attempts), true);
      assert.equal('enrichment_error' in rec, true);
      assert.equal('enrichment_lease_expires_at' in rec, true);
      assert.equal('claimable' in rec, true);
      if (rec.claimable) {
        assert.equal(rec.state, 'received');
        assert.ok(rec.enrichment === 'done' || rec.enrichment === 'failed');
      }
    }
  }
  // filter one chat
  const filtered = peekInboundQueue({ inbox: env.inbox, chatId: 'oc_2', limit: 100 });
  assert.ok(filtered.batches.every((batch) => batch.chat_id === 'oc_2'));
  assert.equal(filtered.total_batches, 2);
  // limit + truncation
  const limited = peekInboundQueue({ inbox: env.inbox, chatId: 'oc_1', limit: 2 });
  assert.equal(limited.batches.length, 2);
  assert.equal(limited.total_batches, 5);
  assert.equal(limited.truncated, true);
  assert.equal(limited.batches[0].state, 'in_flight');
  assert.equal(limited.batches[1].state, 'dispatched');
});

test('REQ-W3-022: peek fresh group orders members by (received_at, message_id)', (t) => {
  const env = makeEnv(t);
  const t0 = env.getClock();
  addReady(env.inbox, 'om_b', 'oc_x', t0);
  addReady(env.inbox, 'om_a', 'oc_x', t0);
  const preview = peekInboundQueue({ inbox: env.inbox });
  assert.equal(preview.batches.length, 1);
  assert.deepEqual(preview.batches[0].message_ids, ['om_a', 'om_b']);
  assert.deepEqual(
    preview.batches[0].records.map((rec) => rec.message_id),
    ['om_a', 'om_b'],
  );
  // pending-enrichment records do not mix into the claimable fresh group
  env.inbox.enqueue(record('om_pending', 'oc_x'));
  const after = peekInboundQueue({ inbox: env.inbox });
  assert.equal(after.total_batches, 2);
  assert.equal(after.batches[0].claimable, true);
  assert.equal(after.batches[1].claimable, false);
  assert.equal(after.batches[1].batch_id, null);
  assert.deepEqual(after.batches[1].message_ids, ['om_pending']);
});

test('REQ-W3-022: input validation rejects bad limits, chat ids, message ids and lease ids', (t) => {
  const env = makeEnv(t);
  for (const limit of [0, 501, 1.5, '10']) {
    assert.throws(() => peekInboundQueue({ inbox: env.inbox, limit: /** @type {any} */ (limit) }), {
      code: 'INBOX_INVALID_ARGUMENT',
    });
  }
  for (const chatId of ['', 'x'.repeat(129), 'oc\u0001']) {
    assert.throws(() => peekInboundQueue({ inbox: env.inbox, chatId }), {
      code: 'INBOX_INVALID_ARGUMENT',
    });
  }
  for (const limit of [0, 51, 1.5]) {
    assert.throws(() => claimInboundQueue({ inbox: env.inbox, limit }), {
      code: 'INBOX_INVALID_ARGUMENT',
    });
  }
  for (const messageIds of [[], ['om_1', ''], ['   '], ['x'.repeat(257)], ['om\u0000']]) {
    assert.throws(() => ackInboundQueue({ inbox: env.inbox, messageIds }), {
      code: 'INBOX_INVALID_ARGUMENT',
    });
  }
  for (const leaseId of ['   ', 'a\u0001b', 'x'.repeat(129)]) {
    assert.throws(() => ackInboundQueue({ inbox: env.inbox, messageIds: ['om_unknown'], leaseId }), {
      code: 'INBOX_INVALID_ARGUMENT',
    });
  }
  assert.equal(INBOX_CONSUMER_JSON_LIMIT_DEFAULT, 50);
  assert.equal(INBOX_CONSUMER_PEER_LIMIT_MAX, 500);
  assert.equal(INBOX_CONSUMER_CLAIM_LIMIT_MAX, 50);
});

test('REQ-W3-022: claimInboundQueue claims whole groups in sorted chat order with shared lease', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 5_000 } });
  const t0 = env.getClock();
  addReady(env.inbox, 'om_b', 'oc_1', t0);
  addReady(env.inbox, 'om_a', 'oc_1', t0);
  addReady(env.inbox, 'om_c', 'oc_2', t0);
  env.inbox.enqueue(record('om_pending', 'oc_2'));

  const first = claimInboundQueue({ inbox: env.inbox, limit: 1, at: t0 });
  assert.deepEqual(Object.keys(first).sort(), ['batches', 'claimed_count', 'mode', 'ok']);
  assert.equal(first.ok, true);
  assert.equal(first.mode, 'claim');
  assert.equal(first.claimed_count, 1);
  assert.equal(first.batches[0].chat_id, 'oc_1');
  const batch = first.batches[0];
  assert.deepEqual(Object.keys(batch).sort(), [
    'append_of',
    'batch_id',
    'chat_id',
    'lease_expires_at',
    'lease_id',
    'records',
  ]);
  assert.deepEqual(
    batch.records.map((rec) => rec.message_id),
    ['om_a', 'om_b'],
  );
  for (const rec of batch.records) {
    assert.equal(rec.state, 'in_flight');
    assert.equal(rec.attempts, 1);
    assert.equal(rec.lease_id, batch.lease_id);
    assert.equal(rec.lease_expires_at, batch.lease_expires_at);
    assert.equal(rec.batch_id, batch.batch_id);
  }
  assert.equal(batch.lease_expires_at, t0 + 5_000);

  const second = claimInboundQueue({ inbox: env.inbox, limit: 5, at: t0 });
  assert.equal(second.claimed_count, 1);
  assert.equal(second.batches[0].chat_id, 'oc_2');
  assert.deepEqual(
    second.batches[0].records.map((rec) => rec.message_id),
    ['om_c'],
  );
  // pending enrichment record stays untouched and never claimed
  const pending = env.inbox.recordFor('om_pending');
  assert.equal(pending.state, 'received');
  assert.equal(pending.attempts, 0);
  // nothing else claimable
  const third = claimInboundQueue({ inbox: env.inbox, limit: 5, at: t0 });
  assert.equal(third.claimed_count, 0);
  assert.deepEqual(third.batches, []);
});

test('REQ-W3-022: claimInboundQueue reclaims expired delivery/enrichment leases before claiming', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 1_000 } });
  const t0 = env.getClock();
  addReady(env.inbox, 'om_a', 'oc_1', t0);
  const claimed = claimInboundQueue({ inbox: env.inbox, limit: 1, at: t0 });
  const lease = claimed.batches[0];
  env.inbox.enqueue(record('om_b', 'oc_1'));
  // claimEnrichment uses lease window = ackTimeoutMs (1000ms)
  env.inbox.claimEnrichment('om_b', { at: t0 });
  assert.equal(env.inbox.recordFor('om_b').enrichment, 'claimed');

  // before expiry: nothing new claimed; leases intact
  const active = claimInboundQueue({ inbox: env.inbox, limit: 5, at: t0 + 500 });
  assert.equal(active.claimed_count, 0);
  assert.equal(env.inbox.recordFor('om_a').state, 'in_flight');

  // at expiry: reclaim delivery lease + enrichment lease, then re-claim whole group
  const after = claimInboundQueue({ inbox: env.inbox, limit: 5, at: t0 + 1_000 });
  assert.equal(after.claimed_count, 1);
  const again = after.batches[0];
  assert.equal(again.batch_id, lease.batch_id, 'batch identity is stable across lease-expiry retry');
  assert.notEqual(again.lease_id, lease.lease_id);
  assert.equal(again.lease_expires_at, t0 + 2_000);
  assert.equal(again.records[0].attempts, 2);
  assert.equal(env.inbox.recordFor('om_b').enrichment, 'pending');
});

test('REQ-W3-022: claimBatch all-or-nothing rolls back already-published members on member CAS loss', (t) => {
  const dir = tempDir(t);
  const t0 = 1_700_000_000_000;
  let linkCalls = 0;
  let failSecond = false;
  const inbox = createInboundInbox({
    dir,
    now: () => t0,
    scrubber,
    coalesceMs: 0,
    linkSync: (temp, target) => {
      linkCalls += 1;
      // second member publish loses CAS; rollback of member1 succeeds
      if (failSecond && linkCalls === 2) {
        const error = new Error('simulated member CAS loss');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(temp, target);
    },
  });
  addReady(inbox, 'om_b', 'oc_1', t0);
  addReady(inbox, 'om_a', 'oc_1', t0);
  linkCalls = 0;
  failSecond = true;
  const claimed = inbox.claimBatch('oc_1', { at: t0 });
  assert.deepEqual(claimed, []);
  assert.equal(linkCalls, 3, 'one forward publish each + one reverse rollback publish');
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'received');
  assert.equal(a.attempts, 0);
  assert.equal(a.batch_id, null);
  assert.equal(a.lease_id, null);
  assert.equal(a.state_version, 5, 'r1..r3 enqueue/enrichment, r4 claim, r5 rollback');
  assert.equal(b.state, 'received');
  assert.equal(b.attempts, 0);
  assert.equal(b.batch_id, null);
  assert.equal(b.state_version, 3, 'enqueue/enrichment only; claim publish lost');
});

test('REQ-W3-022: rollback CAS loss leaves member in_flight under shared lease until expiry recovery', (t) => {
  const dir = tempDir(t);
  const t0 = 1_700_000_000_000;
  let failMode = false;
  let linkCalls = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => t0,
    scrubber,
    ackTimeoutMs: 2_000,
    coalesceMs: 0,
    linkSync: (temp, target) => {
      linkCalls += 1;
      if (!failMode) return fs.linkSync(temp, target);
      // fail member2 r2 and member1 rollback r3 with EEXIST (simulated CAS losses)
      if (linkCalls === 2 || linkCalls === 3) {
        const error = new Error('simulated CAS loss');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(temp, target);
    },
  });
  addReady(inbox, 'om_b', 'oc_1', t0);
  addReady(inbox, 'om_a', 'oc_1', t0);
  linkCalls = 0;
  failMode = true;
  const claimed = inbox.claimBatch('oc_1', { at: t0 });
  assert.deepEqual(claimed, []);
  assert.equal(linkCalls, 3);
  const a = inbox.recordFor('om_a');
  const b = inbox.recordFor('om_b');
  assert.equal(a.state, 'in_flight');
  assert.equal(typeof a.lease_id, 'string');
  assert.ok(a.lease_id.length > 0);
  assert.equal(a.attempts, 1);
  assert.equal(a.lease_expires_at, t0 + 2_000);
  const expectedBatch = inbox.batchIdFor('oc_1', ['om_a', 'om_b']);
  assert.equal(a.batch_id, expectedBatch);
  assert.equal(b.state, 'received');
  assert.equal(b.attempts, 0);
  assert.equal(b.batch_id, null);
  const sharedLease = a.lease_id;
  assert.ok(sharedLease);
  // no overwrite retry happened during claim; the surviving record is still in_flight
  assert.equal(inbox.recordFor('om_a').state, 'in_flight');
  // expiry recovery returns the member to received; whole group becomes claimable again
  failMode = false;
  const recovered = inbox.reclaimExpiredLease({ at: t0 + 2_000 });
  assert.deepEqual(
    recovered.map((rec) => rec.message_id),
    ['om_a'],
  );
  assert.equal(inbox.recordFor('om_a').state, 'received');
  const reclaimed = claimInboundQueue({ inbox, limit: 5, at: t0 + 2_000 });
  assert.equal(reclaimed.ok, true);
  const claimedIds = reclaimed.batches.flatMap((batch) => batch.records.map((rec) => rec.message_id));
  assert.deepEqual(claimedIds.sort(), ['om_a', 'om_b']);
  assert.equal(inbox.recordFor('om_a').attempts, 2);
  assert.equal(inbox.recordFor('om_b').attempts, 1);
});

test('REQ-W3-022: concurrent consumers claim a whole group once; loser gets no partial subset', (t) => {
  const env = makeEnv(t);
  const t0 = env.getClock();
  addReady(env.inbox, 'om_a', 'oc_1', t0);
  addReady(env.inbox, 'om_b', 'oc_1', t0);
  const rival = createConfiguredInbox({ inboundInboxDir: env.dir }, { now: () => t0, scrubber });
  const first = env.inbox.claimBatch('oc_1', { at: t0 });
  const second = rival.claimBatch('oc_1', { at: t0 });
  assert.equal(first.length, 2);
  assert.deepEqual(second, []);
  for (const id of ['om_a', 'om_b']) {
    assert.equal(env.inbox.recordFor(id).state, 'in_flight');
    assert.equal(env.inbox.recordFor(id).lease_id, first[0].lease_id);
  }
  // loser did not reselect a subset or partially claim
  assert.equal(rival.claimBatch('oc_1', { at: t0 }).length, 0);
});

test('REQ-W3-022: ackInboundQueue fences in_flight with matching unexpired lease and reports buckets', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 60_000 } });
  const t0 = env.getClock();
  // om_claimed: in_flight under a known lease
  addReady(env.inbox, 'om_claimed', 'oc_a', t0);
  const inFlightBatch = env.inbox.claimBatch('oc_a', { at: t0 })[0];
  // om_ackclaimed: in_flight for successful completion
  addReady(env.inbox, 'om_ackclaimed', 'oc_b', t0);
  const secondBatch = env.inbox.claimBatch('oc_b', { at: t0 })[0];
  // om_dispatched: dispatched
  addReady(env.inbox, 'om_dispatched', 'oc_c', t0);
  const dispatchedBatch = env.inbox.claimBatch('oc_c', { at: t0 })[0];
  env.inbox.markDispatched(['om_dispatched'], { batchId: dispatchedBatch.batch_id, at: t0 });
  // om_acked: acked
  addReady(env.inbox, 'om_acked', 'oc_d', t0);
  const ackedBatch = env.inbox.claimBatch('oc_d', { at: t0 })[0];
  env.inbox.markDispatched(['om_acked'], { batchId: ackedBatch.batch_id, at: t0 });
  env.inbox.ack(['om_acked'], { at: t0 });
  // om_received: received (not claimed)
  env.inbox.enqueue(record('om_received', 'oc_e'));
  // om_dead: dead_letter
  env.inbox.enqueue(record('om_dead', 'oc_f'));
  env.inbox.markDeadLetter(['om_dead'], { at: t0, error: 'dead' });

  const at = t0 + 100;
  // missing lease -> refused, in_flight bucket, ok:false
  const noLease = ackInboundQueue({ inbox: env.inbox, messageIds: ['om_claimed'], at });
  assert.equal(noLease.ok, false);
  assert.equal(noLease.mode, 'ack');
  assert.deepEqual(noLease.in_flight, ['om_claimed']);
  assert.deepEqual(noLease.errors, [{ message_id: 'om_claimed', code: 'INBOX_LEASE_REQUIRED' }]);
  // blank lease -> rejected upfront before any state lookup
  assert.throws(
    () =>
      ackInboundQueue({
        inbox: env.inbox,
        messageIds: ['om_claimed'],
        leaseId: '   ',
        at,
      }),
    { code: 'INBOX_INVALID_ARGUMENT' },
  );
  // mismatch -> refused
  const mismatch = ackInboundQueue({
    inbox: env.inbox,
    messageIds: ['om_claimed'],
    leaseId: 'wrong-lease',
    at,
  });
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.in_flight, ['om_claimed']);
  assert.deepEqual(mismatch.errors, [{ message_id: 'om_claimed', code: 'INBOX_LEASE_MISMATCH' }]);
  // expired at lease_expires_at -> refused
  const expired = ackInboundQueue({
    inbox: env.inbox,
    messageIds: ['om_claimed'],
    leaseId: inFlightBatch.lease_id,
    at: inFlightBatch.lease_expires_at,
  });
  assert.equal(expired.ok, false);
  assert.deepEqual(expired.in_flight, ['om_claimed']);
  assert.deepEqual(expired.errors, [{ message_id: 'om_claimed', code: 'INBOX_LEASE_EXPIRED' }]);
  assert.equal(env.inbox.recordFor('om_claimed').state, 'in_flight');

  // matching unexpired lease completes via ackClaimed
  const completed = ackInboundQueue({
    inbox: env.inbox,
    messageIds: ['om_ackclaimed'],
    leaseId: secondBatch.lease_id,
    at,
  });
  assert.equal(completed.ok, true);
  assert.deepEqual(completed.acked, ['om_ackclaimed']);
  assert.deepEqual(completed.errors, []);
  const doneRecord = env.inbox.recordFor('om_ackclaimed');
  assert.equal(doneRecord.state, 'acked');
  assert.equal(doneRecord.acked_at, at);
  assert.equal(doneRecord.lease_id, null);
  assert.equal(doneRecord.lease_expires_at, null);
  assert.equal(doneRecord.batch_id, secondBatch.batch_id);

  // repeat is idempotent -> already_acked
  const repeat = ackInboundQueue({
    inbox: env.inbox,
    messageIds: ['om_ackclaimed'],
    leaseId: secondBatch.lease_id,
    at: at + 10,
  });
  assert.equal(repeat.ok, true);
  assert.deepEqual(repeat.already_acked, ['om_ackclaimed']);
  assert.deepEqual(repeat.acked, []);

  // complete bucket surface
  const mixed = ackInboundQueue({
    inbox: env.inbox,
    messageIds: [
      'om_acked',
      'om_dispatched',
      'om_received',
      'om_claimed',
      'om_ackclaimed',
      'om_dead',
      'om_missing',
      'om_dispatched',
    ],
    leaseId: 'other-lease',
    at,
  });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.mode, 'ack');
  assert.deepEqual(mixed.acked, ['om_dispatched']);
  assert.deepEqual(mixed.already_acked, ['om_acked', 'om_ackclaimed']);
  assert.deepEqual(mixed.received, ['om_received']);
  assert.deepEqual(mixed.in_flight, ['om_claimed']);
  assert.deepEqual(mixed.dead_letter, ['om_dead']);
  assert.deepEqual(mixed.unknown, ['om_missing']);
  assert.deepEqual(mixed.errors, [
    { message_id: 'om_received', code: 'INBOX_INVALID_TRANSITION' },
    { message_id: 'om_claimed', code: 'INBOX_LEASE_MISMATCH' },
  ]);
  assert.equal(env.inbox.recordFor('om_received').state, 'received');
  assert.equal(env.inbox.recordFor('om_dispatched').state, 'acked');
  assert.equal(env.inbox.recordFor('om_dead').state, 'dead_letter');
  assert.deepEqual(Object.keys(mixed).sort(), [
    'acked',
    'already_acked',
    'dead_letter',
    'errors',
    'in_flight',
    'mode',
    'ok',
    'recalled',
    'received',
    'unknown',
  ]);
});

test('REQ-W3-022: ackClaimed supports both call shapes and typed errors without state changes', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 10_000 } });
  const t0 = env.getClock();
  addReady(env.inbox, 'om_one', 'oc_1', t0);
  addReady(env.inbox, 'om_two', 'oc_1', t0);
  const claimed = env.inbox.claimBatch('oc_1', { at: t0 });
  const leaseId = claimed[0].lease_id;
  const at = t0 + 50;
  const done1 = env.inbox.ackClaimed('om_one', { leaseId, at });
  assert.equal(done1.state, 'acked');
  assert.equal(done1.acked_at, at);
  const done2 = env.inbox.ackClaimed({ messageId: 'om_two', leaseId, at });
  assert.equal(done2.state, 'acked');
  assert.equal(done2.acked_at, at);
  assert.equal(done2.lease_id, null);

  const expectCode = (fn, code) =>
    assert.throws(
      fn,
      /** @type {(error: any) => any} */ ((error) => error instanceof InboundInboxError && error.code === code),
    );

  expectCode(() => env.inbox.ackClaimed('om_missing', { leaseId, at }), 'INBOX_RECORD_NOT_FOUND');
  expectCode(() => env.inbox.ackClaimed('om_one', { leaseId, at }), 'INBOX_INVALID_TRANSITION');

  addReady(env.inbox, 'om_three', 'oc_2', t0);
  env.inbox.claimBatch('oc_2', { at: t0 });
  expectCode(() => env.inbox.ackClaimed('om_three', { at }), 'INBOX_LEASE_REQUIRED');
  expectCode(() => env.inbox.ackClaimed('om_three', { leaseId: 'other', at }), 'INBOX_LEASE_MISMATCH');
  const live = env.inbox.recordFor('om_three');
  expectCode(
    () => env.inbox.ackClaimed('om_three', { leaseId: live.lease_id, at: live.lease_expires_at }),
    'INBOX_LEASE_EXPIRED',
  );
  env.inbox.enqueue(record('om_received', 'oc_2'));
  expectCode(() => env.inbox.ackClaimed('om_received', { leaseId: live.lease_id, at }), 'INBOX_INVALID_TRANSITION');
  assert.equal(env.inbox.recordFor('om_three').state, 'in_flight');
});

test('REQ-W3-022: ackClaimed maps CAS loss to INBOX_CAS_CONFLICT', (t) => {
  const dir = tempDir(t);
  const t0 = 1_700_000_000_000;
  let failNext = false;
  const inbox = createInboundInbox({
    dir,
    now: () => t0,
    scrubber,
    coalesceMs: 0,
    linkSync: (temp, target) => {
      if (failNext) {
        const error = new Error('simulated cas loss');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(temp, target);
    },
  });
  addReady(inbox, 'om_1', 'oc_1', t0);
  const leaseId = inbox.claimBatch('oc_1', { at: t0 })[0].lease_id;
  failNext = true;
  assert.throws(
    () => inbox.ackClaimed('om_1', { leaseId, at: t0 + 1 }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof InboundInboxError && error.code === 'INBOX_CAS_CONFLICT'
    ),
  );
  assert.equal(inbox.recordFor('om_1').state, 'in_flight');
});

test('REQ-W3-024: representative local peek+claim+ack drain completes well under the timing ceiling', (t) => {
  const env = makeEnv(t, { config: { inboundAckTimeoutMs: 60_000 } });
  const t0 = env.getClock();
  for (let index = 0; index < 20; index += 1) {
    addReady(env.inbox, `om_drain_${String(index).padStart(2, '0')}`, 'oc_drain', t0);
  }
  const started = performance.now();
  const peeked = peekInboundQueue({ inbox: env.inbox, limit: 50 });
  const claimed = claimInboundQueue({ inbox: env.inbox, limit: 50, at: t0 });
  assert.equal(claimed.claimed_count, 1);
  const ids = claimed.batches[0].records.map((rec) => rec.message_id);
  const leaseId = claimed.batches[0].lease_id;
  const acked = ackInboundQueue({ inbox: env.inbox, messageIds: ids, leaseId, at: t0 + 1 });
  const elapsed = performance.now() - started;
  assert.equal(peeked.total_batches, 1);
  assert.equal(ids.length, 20);
  assert.equal(acked.ok, true);
  assert.equal(acked.acked.length, 20);
  // Concurrent full-suite runs add disk contention on temp inbox fsync/rename
  // operations (isolated ~280-316ms vs ~500-680ms under full-suite load);
  // 2000ms avoids load flakiness while still catching O(n^2) regressions.
  assert.ok(elapsed < 2000, `drain took ${elapsed.toFixed(2)}ms`);
  t.diagnostic(`peak local drain (20 messages peek+claim+ack): ${elapsed.toFixed(2)}ms`);
});

test('regression: claimInboundQueue reuses a single snapshot with O(1) directory scans across many chats', (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => ++clock,
    scrubber,
    coalesceMs: 0,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // Seed 25 chats with 100 retained records (95 acked, 5 received+ready across 5 chats).
  for (let i = 0; i < 100; i += 1) {
    const chatId = `oc_${String(i % 25).padStart(2, '0')}`;
    const msgId = `om_${String(i).padStart(3, '0')}`;
    inbox.enqueue(record(msgId, chatId));
    const ready = markReady(inbox, msgId, clock);
    if (i < 95) {
      const claimed = inbox.claimBatch(chatId, { at: clock, records: [ready] });
      inbox.markDispatched(
        claimed.map((r) => r.message_id),
        { batchId: claimed[0].batch_id, at: clock },
      );
      inbox.ack(
        claimed.map((r) => r.message_id),
        { at: clock },
      );
    }
  }

  let snapshotCalls = 0;
  const origSnapshot = inbox.snapshot.bind(inbox);
  const trackedInbox = {
    ...inbox,
    snapshot() {
      snapshotCalls += 1;
      return origSnapshot();
    },
  };

  readdirCount = 0;
  const res = claimInboundQueue({ inbox: trackedInbox, limit: 5, at: clock + 100 });
  assert.equal(res.ok, true);
  assert.equal(res.claimed_count, 5);
  assert.equal(snapshotCalls, 1, 'claimInboundQueue must call snapshot() exactly once');
  // 2 scans for snapshot() (active + legacy root) + 5 * 3 post-link readHighest() scans inside publish() = 17 total.
  // Independent of the 25 chats and 95 retained terminal acked records.
  assert.equal(readdirCount, 17, 'claimInboundQueue must perform O(1) directory scans independent of chat count');
});

test('regression: claimInboundQueue multi-batch single-chat preserves priority, append_of, and CAS conflict handling', (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  let readdirCount = 0;
  const inbox = createInboundInbox({
    dir,
    now: () => ++clock,
    scrubber,
    coalesceMs: 0,
    batchByRoot: true,
    appendMerge: true,
    readdirSync: (target) => {
      readdirCount += 1;
      return fs.readdirSync(target);
    },
  });

  // 1) Existing queue-only group G1 in root_a (persisted batch_id via claim + releaseClaim, rank 2).
  inbox.enqueue(record('om_g1', 'oc_multi', { root_id: 'root_a' }));
  markReady(inbox, 'om_g1', clock);
  const g1Initial = inbox.claimBatch('oc_multi', { at: clock });
  assert.equal(g1Initial.length, 1);
  inbox.releaseClaim(['om_g1'], { at: clock + 1, error: 'retry' });

  // 2) Fresh steer group in root_b (rank 1 — must be claimed before rank 2 existing group).
  inbox.enqueue(
    record('om_steer', 'oc_multi', {
      root_id: 'root_b',
      context_hint: { delivery_intent: 'steer' },
    }),
  );
  markReady(inbox, 'om_steer', clock + 2);

  // 3) Fresh queue-only group in root_a (rank 3 — must be claimed after G1 and resolve append_of -> G1).
  inbox.enqueue(record('om_followup', 'oc_multi', { root_id: 'root_a' }));
  markReady(inbox, 'om_followup', clock + 3);

  readdirCount = 0;
  const result = claimInboundQueue({ inbox, chatId: 'oc_multi', limit: 3, at: clock + 10 });
  assert.equal(result.ok, true);
  assert.equal(result.claimed_count, 3);
  assert.deepEqual(
    result.batches.map((b) => b.records.map((r) => r.message_id)),
    [['om_steer'], ['om_g1'], ['om_followup']],
    'priority ordering must claim fresh steer (rank 1), existing queue (rank 2), then fresh queue (rank 3)',
  );
  assert.equal(result.batches[0].append_of, null);
  assert.equal(result.batches[1].append_of, null);
  assert.deepEqual(result.batches[2].append_of, {
    batch_id: g1Initial[0].batch_id,
    message_ids: ['om_g1'],
    root_id: 'root_a',
  });
  // 2 scans for snapshot() (active + legacy root) + 2 resolveAppendOf() terminal/ scans (om_steer, om_followup have root_id)
  // + 3 * 3 post-link readHighest() scans inside publish() = 13 total.
  assert.equal(readdirCount, 13, 'multi-batch single-chat claim must reuse the single snapshot');

  // CAS conflict handling: a conflict on one chat stops that chat cleanly while claiming another chat.
  const casDir = tempDir(t);
  let blockCasTarget = null;
  const casInbox = createInboundInbox({
    dir: casDir,
    now: () => ++clock,
    scrubber,
    coalesceMs: 0,
    linkSync: (temp, target) => {
      if (blockCasTarget && target.includes(blockCasTarget)) {
        /** @type {Error & { code?: string }} */
        const err = new Error('simulated EEXIST');
        err.code = 'EEXIST';
        throw err;
      }
      return fs.linkSync(temp, target);
    },
  });
  addReady(casInbox, 'om_cas_a', 'oc_a', clock);
  addReady(casInbox, 'om_cas_b', 'oc_b', clock);
  // Find om_cas_a's revision filename prefix so all claim attempts on it lose CAS (EEXIST).
  const casActiveDir = path.join(casDir, 'active');
  const casFilesBefore = fs.readdirSync(casActiveDir).filter((name) => name.endsWith('.r000003.json'));
  const omCasAFile = casFilesBefore.find((name) =>
    fs.readFileSync(path.join(casActiveDir, name), 'utf8').includes('"om_cas_a"'),
  );
  blockCasTarget = omCasAFile.split('.')[0];
  const casResult = claimInboundQueue({ inbox: casInbox, limit: 2, at: clock + 10 });
  assert.equal(casResult.ok, true);
  assert.equal(casResult.claimed_count, 1);
  assert.equal(casResult.batches[0].chat_id, 'oc_b');
  assert.equal(casInbox.recordFor('om_cas_a').state, 'received');
  assert.equal(casInbox.recordFor('om_cas_b').state, 'in_flight');
});

test('regression: claimInboundQueue falls back cleanly when test double omits snapshot()', () => {
  let leaseReclaimed = 0;
  let enrichReclaimed = 0;
  let claimedCalls = 0;
  const fakeInbox = {
    reclaimExpiredLease() {
      leaseReclaimed += 1;
      return [];
    },
    reclaimExpiredEnrichment() {
      enrichReclaimed += 1;
      return [];
    },
    listChatIds() {
      return ['oc_fallback'];
    },
    claimBatch(chatId) {
      claimedCalls += 1;
      if (claimedCalls > 1) return [];
      return [
        {
          chat_id: chatId,
          batch_id: 'batch_fb',
          append_of: null,
          lease_id: 'lease_fb',
          lease_expires_at: 2_000,
          message_id: 'om_fb',
          state: 'in_flight',
        },
      ];
    },
  };
  const result = claimInboundQueue({ inbox: fakeInbox, limit: 2, at: 1_000 });
  assert.equal(result.ok, true);
  assert.equal(result.claimed_count, 1);
  assert.equal(result.batches[0].batch_id, 'batch_fb');
  assert.equal(leaseReclaimed, 1);
  assert.equal(enrichReclaimed, 1);
});
