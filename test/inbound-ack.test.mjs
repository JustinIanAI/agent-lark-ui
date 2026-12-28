import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_ACK_DISPATCH_WAIT_MS,
  ACK_DISPATCH_POLL_MS,
  preflightInboundAck,
  commitInboundAck,
  waitForAckablePreflight,
  waitForDispatchedAck,
} from '../src/inbound-ack.mjs';
import * as publicApi from '../src/index.mjs';
import { createInboundInbox } from '../src/inbound-inbox.mjs';

function makeRecord(overrides = {}) {
  return {
    message_id: 'om_1',
    chat_id: 'oc_1',
    state: 'dispatched',
    recalled_at: null,
    recall_type: null,
    lease_id: null,
    lease_expires_at: null,
    ...overrides,
  };
}

function makeStub(initialRecords = {}, hooks = {}) {
  const records = new Map(Object.entries(initialRecords));
  const calls = { recordFor: [], ack: [], ackClaimed: [] };
  return {
    records,
    calls,
    recordFor(messageId) {
      calls.recordFor.push(messageId);
      if (typeof hooks.recordFor === 'function') {
        return hooks.recordFor(messageId, records, calls);
      }
      if (!records.has(messageId)) {
        const error = new Error(`No inbox record for message_id ${messageId}`);
        /** @type {any} */ (error).code = 'INBOX_RECORD_NOT_FOUND';
        throw error;
      }
      return { ...records.get(messageId) };
    },
    ack(messageIds, options = {}) {
      calls.ack.push({ messageIds: [...messageIds], options: { ...options } });
      if (typeof hooks.ack === 'function') {
        return hooks.ack(messageIds, options, records, calls);
      }
      const results = messageIds.map((id) => {
        const next = {
          ...(records.get(id) ?? { message_id: id }),
          state: 'acked',
          acked_at: options.at ?? null,
          lease_id: null,
          lease_expires_at: null,
        };
        records.set(id, next);
        return { ...next };
      });
      return messageIds.length === 1 ? results[0] : results;
    },
    ackClaimed(messageId, options = {}) {
      calls.ackClaimed.push({ messageId, options: { ...options } });
      if (typeof hooks.ackClaimed === 'function') {
        return hooks.ackClaimed(messageId, options, records, calls);
      }
      const current = records.get(messageId);
      if (!current) {
        const error = new Error('missing');
        /** @type {any} */ (error).code = 'INBOX_RECORD_NOT_FOUND';
        throw error;
      }
      if (current.state !== 'in_flight') {
        const error = new Error('invalid state');
        /** @type {any} */ (error).code = 'INBOX_INVALID_TRANSITION';
        throw error;
      }
      if (options.leaseId === undefined || options.leaseId === null) {
        const error = new Error('lease required');
        /** @type {any} */ (error).code = 'INBOX_LEASE_REQUIRED';
        throw error;
      }
      if (current.lease_id !== options.leaseId) {
        const error = new Error('lease mismatch');
        /** @type {any} */ (error).code = 'INBOX_LEASE_MISMATCH';
        throw error;
      }
      if (
        !(
          typeof current.lease_expires_at === 'number' &&
          Number.isFinite(current.lease_expires_at) &&
          current.lease_expires_at > options.at
        )
      ) {
        const error = new Error('lease expired');
        /** @type {any} */ (error).code = 'INBOX_LEASE_EXPIRED';
        throw error;
      }
      const next = {
        ...current,
        state: 'acked',
        acked_at: options.at ?? null,
        lease_id: null,
        lease_expires_at: null,
      };
      records.set(messageId, next);
      return { ...next };
    },
  };
}

function makeClock(start = 100_000) {
  let value = start;
  const sleeps = [];
  return {
    sleeps,
    now: () => value,
    sleep: async (ms) => {
      sleeps.push(ms);
      value += ms;
    },
    get value() {
      return value;
    },
    advance(ms) {
      value += ms;
    },
  };
}

function makeTempDir(t, prefix = 'inbound-ack-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRealInbox(t, options = {}) {
  const dir = options.dir ?? makeTempDir(t);
  return createInboundInbox({
    dir,
    now: options.now ?? (() => 1_000),
    scrubber: options.scrubber ?? ((value) => value),
    coalesceMs: 0,
    ensureDir: options.ensureDir ?? true,
    ...(options.inboxOptions ?? {}),
  });
}

function enqueueAndClaim(inbox, messageId, { chatId = 'oc_1', at = 1_000 } = {}) {
  inbox.enqueue({
    message_id: messageId,
    chat_id: chatId,
    chat_type: 'group',
    sender_open_id: 'ou_test_user',
    message_type: 'text',
    text: 'hello',
    raw_content: JSON.stringify({ text: 'hello' }),
    mentions: [],
  });
  inbox.claimEnrichment(messageId, { at });
  inbox.completeEnrichment(messageId, { at, text: 'hello' });
  const claimed = inbox.claimBatch(chatId, { at });
  return claimed.find((entry) => entry.message_id === messageId) ?? claimed[0];
}

test('inbound-ack: constants, defaults, and additive barrel exports (REQ-V11-011)', () => {
  assert.equal(DEFAULT_ACK_DISPATCH_WAIT_MS, 2000);
  assert.equal(ACK_DISPATCH_POLL_MS, 50);
  assert.equal(typeof preflightInboundAck, 'function');
  assert.equal(typeof commitInboundAck, 'function');
  assert.equal(typeof waitForAckablePreflight, 'function');
  assert.equal(typeof waitForDispatchedAck, 'function');
  assert.equal(publicApi.preflightInboundAck, preflightInboundAck);
  assert.equal(publicApi.commitInboundAck, commitInboundAck);
  assert.equal(publicApi.waitForAckablePreflight, waitForAckablePreflight);
  assert.equal(publicApi.waitForDispatchedAck, waitForDispatchedAck);
  assert.equal(publicApi.DEFAULT_ACK_DISPATCH_WAIT_MS, 2000);
  assert.equal(publicApi.ACK_DISPATCH_POLL_MS, 50);
  assert.equal(typeof publicApi.normalizeDeliveryIntent, 'function');
  assert.ok(Array.isArray(publicApi.DELIVERY_INTENTS));
  assert.ok(Array.isArray(publicApi.STEER_TEXT_PREFIXES));
});

test('inbound-ack: preflight and commit validate message/lease shapes before touching the inbox', () => {
  const inbox = makeStub({ om_1: makeRecord() });
  for (const messageId of [
    undefined,
    null,
    '',
    '   ',
    42,
    true,
    {},
    [],
    'om\u0000_1',
    `om_${'x'.repeat(254)}`,
    'om_1\n',
    ` ${'x'.repeat(256)}`,
  ]) {
    const result = preflightInboundAck({ inbox, messageId: /** @type {any} */ (messageId), now: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_INVALID_MESSAGE_ID');
    assert.equal(typeof result.message, 'string');
    assert.equal(result.message.includes('om_'), false);
  }
  assert.equal(inbox.calls.recordFor.length, 0);

  for (const leaseId of ['', '   ', 42, true, {}, [], 'lease\u0007', `l${'x'.repeat(128)}`, ` ${'l'.repeat(128)}`]) {
    const result = preflightInboundAck({ inbox, messageId: 'om_1', leaseId: /** @type {any} */ (leaseId), now: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_INVALID_LEASE_ID');
  }
  assert.equal(inbox.calls.recordFor.length, 0);

  const commitInvalidId = commitInboundAck({ inbox, messageId: '\u0007secret-id', now: 1000 });
  assert.equal(commitInvalidId.ok, false);
  assert.equal(commitInvalidId.status, 'failed');
  assert.equal(commitInvalidId.code, 'INBOX_INVALID_MESSAGE_ID');
  assert.equal('message_id' in commitInvalidId, false);
  assert.equal(JSON.stringify(commitInvalidId).includes('secret-id'), false);

  const commitInvalidLease = commitInboundAck({
    inbox,
    messageId: 'om_1',
    leaseId: `l${'x'.repeat(129)}`,
    now: 1000,
  });
  assert.equal(commitInvalidLease.ok, false);
  assert.equal(commitInvalidLease.code, 'INBOX_INVALID_LEASE_ID');
  assert.equal(commitInvalidLease.message_id, 'om_1');
  assert.equal(inbox.calls.ack.length, 0);
  assert.equal(inbox.calls.ackClaimed.length, 0);

  // Boundary lengths are accepted shapes (then resolved against the inbox).
  const longId = `om_${'x'.repeat(253)}`;
  const boundaryInbox = makeStub({ [longId]: makeRecord({ message_id: longId, state: 'acked' }) });
  assert.deepEqual(preflightInboundAck({ inbox: boundaryInbox, messageId: longId, now: 1000 }), {
    ok: true,
    action: 'none',
    status: 'already_acked',
  });
  const longLease = `l${'x'.repeat(127)}`;
  const packedInbox = makeStub({
    om_1: makeRecord({ state: 'in_flight', lease_id: longLease, lease_expires_at: 2000 }),
  });
  assert.deepEqual(preflightInboundAck({ inbox: packedInbox, messageId: 'om_1', leaseId: longLease, now: 1000 }), {
    ok: true,
    action: 'ackClaimed',
  });

  // Padded identifiers are validated raw and preserved exactly, never trimmed
  // into a different inbox target or lease.
  const paddedInbox = makeStub({
    om_1: makeRecord({ state: 'received' }),
    ' om_1 ': makeRecord({ message_id: ' om_1 ', state: 'dispatched' }),
  });
  assert.deepEqual(preflightInboundAck({ inbox: paddedInbox, messageId: ' om_1 ', now: 1000 }), {
    ok: true,
    action: 'ack',
  });
  assert.deepEqual(paddedInbox.calls.recordFor, [' om_1 ']);

  const paddedCommitInbox = makeStub({
    ' om_1 ': makeRecord({ message_id: ' om_1 ', state: 'dispatched' }),
  });
  assert.deepEqual(commitInboundAck({ inbox: paddedCommitInbox, messageId: ' om_1 ', now: 2000 }), {
    ok: true,
    status: 'acked',
    message_id: ' om_1 ',
  });
  assert.deepEqual(paddedCommitInbox.calls.ack[0].messageIds, [' om_1 ']);

  const paddedLeaseInbox = makeStub({
    om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 5000 }),
  });
  const paddedLease = preflightInboundAck({
    inbox: paddedLeaseInbox,
    messageId: 'om_1',
    leaseId: ' lease_a ',
    now: 1000,
  });
  assert.equal(paddedLease.ok, false);
  assert.equal(paddedLease.code, 'INBOX_LEASE_MISMATCH');
  assert.deepEqual(paddedLeaseInbox.calls.recordFor, ['om_1']);
});

test('inbound-ack: preflight fails closed for missing inbox, unknown target, and read errors', () => {
  for (const inbox of [undefined, null, {}, { recordFor: 'nope' }]) {
    const result = preflightInboundAck({ inbox, messageId: 'om_1', now: 1000 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_NOT_CONFIGURED');
  }
  const unknown = preflightInboundAck({ inbox: makeStub(), messageId: 'om_missing', now: 1000 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'INBOX_ACK_TARGET_UNKNOWN');

  const secret = 'top-secret-token-value';
  const throwing = makeStub(
    {},
    {
      recordFor() {
        throw new Error(`read failed while handling ${secret}`);
      },
    },
  );
  const sanitized = preflightInboundAck({ inbox: throwing, messageId: 'om_1', now: 1000 });
  assert.equal(sanitized.ok, false);
  assert.equal(sanitized.code, 'INBOX_CORRUPT');
  assert.equal(JSON.stringify(sanitized).includes(secret), false);

  // Arbitrary thrown error codes are not echoed; only known inbox codes pass.
  const coded = makeStub(
    {},
    {
      recordFor() {
        throw Object.assign(new Error(`read failed ${secret}`), {
          code: 'SECRET_TOKEN_ABC',
        });
      },
    },
  );
  const mapped = preflightInboundAck({ inbox: coded, messageId: 'om_1', now: 1000 });
  assert.equal(mapped.ok, false);
  assert.equal(mapped.code, 'INBOX_CORRUPT');
  assert.equal(JSON.stringify(mapped).includes('SECRET_TOKEN_ABC'), false);
  assert.equal(JSON.stringify(mapped).includes(secret), false);
});

test('inbound-ack: preflight state matrix is read-only and lease-fenced (AC-21)', () => {
  const cases = /** @type {any[]} */ ([
    [{ state: 'recalled' }, {}, 'INBOX_RECALLED'],
    [{ state: 'received', recalled_at: 1500 }, {}, 'INBOX_RECALLED'],
    [{ state: 'dispatched', recalled_at: 1500 }, {}, 'INBOX_RECALLED'],
    [{ state: 'acked', recalled_at: 1500 }, {}, 'INBOX_RECALLED'],
    [{ state: 'received' }, {}, 'INBOX_INVALID_TRANSITION'],
    [{ state: 'dead_letter' }, {}, 'INBOX_TARGET_DEAD_LETTER'],
    [{ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 2000 }, {}, 'INBOX_LEASE_REQUIRED'],
    [
      { state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 2000 },
      { leaseId: 'lease_b' },
      'INBOX_LEASE_MISMATCH',
    ],
    [
      { state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 1000 },
      { leaseId: 'lease_a' },
      'INBOX_LEASE_EXPIRED',
    ],
  ]);
  for (const [recordOverrides, extra, expectedCode] of cases) {
    const inbox = makeStub({ om_1: makeRecord(recordOverrides) });
    const result = preflightInboundAck({ inbox, messageId: 'om_1', now: 1000, ...extra });
    assert.equal(result.ok, false, JSON.stringify({ recordOverrides, extra }));
    assert.equal(result.code, expectedCode, JSON.stringify({ recordOverrides, extra }));
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  const acked = makeStub({ om_1: makeRecord({ state: 'acked' }) });
  assert.deepEqual(preflightInboundAck({ inbox: acked, messageId: 'om_1', now: 1000 }), {
    ok: true,
    action: 'none',
    status: 'already_acked',
  });
  assert.equal(acked.calls.ack.length, 0);

  const dispatched = makeStub({ om_1: makeRecord({ state: 'dispatched' }) });
  assert.deepEqual(preflightInboundAck({ inbox: dispatched, messageId: 'om_1', leaseId: 'ignored', now: 1000 }), {
    ok: true,
    action: 'ack',
  });
  assert.equal(dispatched.calls.ack.length, 0);

  const inFlight = makeStub({
    om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 1001 }),
  });
  assert.deepEqual(preflightInboundAck({ inbox: inFlight, messageId: 'om_1', leaseId: 'lease_a', now: () => 1000 }), {
    ok: true,
    action: 'ackClaimed',
  });
  assert.equal(inFlight.calls.ack.length, 0);
  assert.equal(inFlight.calls.ackClaimed.length, 0);
});

test('inbound-ack: commitInboundAck dispatches via ack([id], {at}) and maps read-only terminal states', () => {
  const stub = makeStub({ om_1: makeRecord({ state: 'dispatched' }) });
  const committed = commitInboundAck({ inbox: stub, messageId: 'om_1', now: 12_345 });
  assert.deepEqual(committed, { ok: true, status: 'acked', message_id: 'om_1' });
  assert.equal(stub.calls.ack.length, 1);
  assert.deepEqual(stub.calls.ack[0], {
    messageIds: ['om_1'],
    options: { at: 12_345 },
  });
  assert.equal(stub.calls.ackClaimed.length, 0);

  const terminalCases = /** @type {any[]} */ ([
    [{ state: 'acked' }, { ok: true, status: 'already_acked', message_id: 'om_1' }],
    [{ state: 'dead_letter' }, { ok: true, status: 'dead_letter', message_id: 'om_1' }],
    [{ state: 'recalled' }, { ok: true, status: 'recalled', message_id: 'om_1' }],
    [
      { state: 'acked', recalled_at: 1500 },
      { ok: true, status: 'recalled', message_id: 'om_1' },
    ],
  ]);
  for (const [recordOverrides, expected] of terminalCases) {
    const inbox = makeStub({ om_1: makeRecord(recordOverrides) });
    assert.deepEqual(
      commitInboundAck({ inbox, messageId: 'om_1', now: 2000 }),
      expected,
      JSON.stringify(recordOverrides),
    );
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  const received = makeStub({ om_1: makeRecord({ state: 'received' }) });
  assert.deepEqual(commitInboundAck({ inbox: received, messageId: 'om_1', now: 2000 }), {
    ok: false,
    status: 'failed',
    message_id: 'om_1',
    code: 'INBOX_INVALID_TRANSITION',
    message: 'The inbox target is not in an ackable state.',
  });
  assert.equal(received.calls.ack.length, 0);

  const unknown = commitInboundAck({ inbox: makeStub(), messageId: 'om_1', now: 2000 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 'failed');
  assert.equal(unknown.code, 'INBOX_ACK_TARGET_UNKNOWN');
  assert.equal(unknown.message_id, 'om_1');

  const notConfigured = commitInboundAck({ inbox: null, messageId: 'om_1', now: 2000 });
  assert.equal(notConfigured.ok, false);
  assert.equal(notConfigured.code, 'INBOX_NOT_CONFIGURED');
});

test('inbound-ack: commitInboundAck on in_flight requires the matching unexpired lease via ackClaimed', (t) => {
  const missingLease = commitInboundAck({
    inbox: makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 2000 }),
    }),
    messageId: 'om_1',
    now: 1000,
  });
  assert.equal(missingLease.ok, false);
  assert.equal(missingLease.status, 'failed');
  assert.equal(missingLease.code, 'INBOX_LEASE_REQUIRED');
  assert.equal(missingLease.message_id, 'om_1');

  const inbox = makeRealInbox(t);
  const claimed = enqueueAndClaim(inbox, 'om_claimed', { at: 1_000 });
  assert.equal(claimed.state, 'in_flight');
  assert.equal(claimed.lease_id.length > 0, true);

  const mismatch = commitInboundAck({
    inbox,
    messageId: 'om_claimed',
    leaseId: 'wrong-lease',
    now: 2_000,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'INBOX_LEASE_MISMATCH');
  assert.equal(inbox.recordFor('om_claimed').state, 'in_flight');

  // Lease expiry is evaluated against the injected epoch-ms clock.
  const atBoundary = commitInboundAck({
    inbox,
    messageId: 'om_claimed',
    leaseId: claimed.lease_id,
    now: claimed.lease_expires_at,
  });
  assert.equal(atBoundary.ok, false);
  assert.equal(atBoundary.code, 'INBOX_LEASE_EXPIRED');
  assert.equal(inbox.recordFor('om_claimed').state, 'in_flight');

  const committed = commitInboundAck({
    inbox,
    messageId: 'om_claimed',
    leaseId: claimed.lease_id,
    now: claimed.lease_expires_at - 1,
  });
  assert.deepEqual(committed, { ok: true, status: 'acked', message_id: 'om_claimed' });
  const acked = inbox.recordFor('om_claimed');
  assert.equal(acked.state, 'acked');
  assert.equal(acked.acked_at, claimed.lease_expires_at - 1);
  assert.equal(acked.lease_id, null);
  assert.equal(acked.lease_expires_at, null);

  const claimedStub = makeStub({
    om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 5000 }),
  });
  const viaStub = commitInboundAck({
    inbox: claimedStub,
    messageId: 'om_1',
    leaseId: 'lease_a',
    now: 4_000,
  });
  assert.deepEqual(viaStub, { ok: true, status: 'acked', message_id: 'om_1' });
  assert.deepEqual(claimedStub.calls.ackClaimed, [{ messageId: 'om_1', options: { leaseId: 'lease_a', at: 4_000 } }]);
  assert.equal(claimedStub.calls.ack.length, 0);

  // The commit timestamp is re-read right before each write; a clock that
  // crosses lease_expires_at during the read or a CAS retry cannot commit.
  {
    let clockValue = 4_000;
    const advancedOnRead = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 5_000 }) },
      {
        recordFor(messageId, records) {
          clockValue = 5_000;
          return { ...records.get(messageId) };
        },
      },
    );
    const expired = commitInboundAck({
      inbox: advancedOnRead,
      messageId: 'om_1',
      leaseId: 'lease_a',
      now: () => clockValue,
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'INBOX_LEASE_EXPIRED');
    assert.deepEqual(advancedOnRead.calls.ackClaimed, [
      { messageId: 'om_1', options: { leaseId: 'lease_a', at: 5_000 } },
    ]);
    assert.equal(advancedOnRead.records.get('om_1').state, 'in_flight');
  }
  {
    let clockValue = 4_000;
    let claimAttempts = 0;
    const advancedOnRetry = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 5_000 }) },
      {
        ackClaimed(messageId, options, records) {
          claimAttempts += 1;
          if (claimAttempts === 1) {
            clockValue = 6_000;
            const error = new Error('conflict');
            /** @type {any} */ (error).code = 'INBOX_CAS_CONFLICT';
            throw error;
          }
          const current = records.get(messageId);
          if (!(current.lease_expires_at > options.at)) {
            const error = new Error('expired');
            /** @type {any} */ (error).code = 'INBOX_LEASE_EXPIRED';
            throw error;
          }
          return { ...current, state: 'acked', acked_at: options.at };
        },
      },
    );
    const expiredOnRetry = commitInboundAck({
      inbox: advancedOnRetry,
      messageId: 'om_1',
      leaseId: 'lease_a',
      now: () => clockValue,
    });
    assert.equal(expiredOnRetry.ok, false);
    assert.equal(expiredOnRetry.code, 'INBOX_LEASE_EXPIRED');
    assert.deepEqual(advancedOnRetry.calls.ackClaimed, [
      { messageId: 'om_1', options: { leaseId: 'lease_a', at: 4_000 } },
      { messageId: 'om_1', options: { leaseId: 'lease_a', at: 6_000 } },
    ]);
    assert.equal(advancedOnRetry.records.get('om_1').state, 'in_flight');
  }
});

test('inbound-ack: commitInboundAck integrates with a real inbox dispatched and acked states', (t) => {
  const inbox = makeRealInbox(t);
  const claimed = enqueueAndClaim(inbox, 'om_real', { at: 10_000 });
  inbox.markDispatched(['om_real'], { batchId: claimed.batch_id, at: 11_000 });
  assert.equal(inbox.recordFor('om_real').state, 'dispatched');

  const first = commitInboundAck({ inbox, messageId: 'om_real', now: 5_000_000 });
  assert.deepEqual(first, { ok: true, status: 'acked', message_id: 'om_real' });
  const stored = inbox.recordFor('om_real');
  assert.equal(stored.state, 'acked');
  assert.equal(stored.acked_at, 5_000_000);

  const again = commitInboundAck({ inbox, messageId: 'om_real', now: 5_000_100 });
  assert.deepEqual(again, { ok: true, status: 'already_acked', message_id: 'om_real' });
  assert.equal(inbox.recordFor('om_real').acked_at, 5_000_000);
});

test('inbound-ack: commitInboundAck remaps CAS races to the live terminal state and sanitizes errors', () => {
  const racedToAcked = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack(_messageIds, _options, records) {
        records.set('om_1', makeRecord({ state: 'acked', acked_at: 1500 }));
        const error = new Error('conflict');
        /** @type {any} */ (error).code = 'INBOX_CAS_CONFLICT';
        throw error;
      },
    },
  );
  assert.deepEqual(commitInboundAck({ inbox: racedToAcked, messageId: 'om_1', now: 2000 }), {
    ok: true,
    status: 'already_acked',
    message_id: 'om_1',
  });

  const racedToRecalled = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack(_messageIds, _options, records) {
        records.set('om_1', makeRecord({ state: 'dispatched', recalled_at: 1500 }));
        const error = new Error('conflict');
        /** @type {any} */ (error).code = 'INBOX_CAS_CONFLICT';
        throw error;
      },
    },
  );
  assert.deepEqual(commitInboundAck({ inbox: racedToRecalled, messageId: 'om_1', now: 2000 }), {
    ok: true,
    status: 'recalled',
    message_id: 'om_1',
  });

  const racedToDeadLetter = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack(_messageIds, _options, records) {
        records.set('om_1', makeRecord({ state: 'dead_letter' }));
        const error = new Error('conflict');
        /** @type {any} */ (error).code = 'INBOX_CAS_CONFLICT';
        throw error;
      },
    },
  );
  assert.deepEqual(commitInboundAck({ inbox: racedToDeadLetter, messageId: 'om_1', now: 2000 }), {
    ok: true,
    status: 'dead_letter',
    message_id: 'om_1',
  });

  const leaseErrorWithRecall = makeStub(
    {
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 5000 }),
    },
    {
      ackClaimed(_messageId, _options, records) {
        records.set('om_1', makeRecord({ state: 'in_flight', recalled_at: 1600 }));
        const error = new Error('lease');
        /** @type {any} */ (error).code = 'INBOX_LEASE_MISMATCH';
        throw error;
      },
    },
  );
  assert.deepEqual(
    commitInboundAck({ inbox: leaseErrorWithRecall, messageId: 'om_1', leaseId: 'lease_a', now: 2000 }),
    { ok: true, status: 'recalled', message_id: 'om_1' },
  );

  const persistentConflict = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack() {
        const error = new Error('still racing');
        /** @type {any} */ (error).code = 'INBOX_CAS_CONFLICT';
        throw error;
      },
    },
  );
  const exhausted = commitInboundAck({ inbox: persistentConflict, messageId: 'om_1', now: 2000 });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.code, 'INBOX_CAS_CONFLICT');
  assert.equal(persistentConflict.calls.ack.length, 3);

  const secret = 'top-secret-token-value';
  const rawError = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack() {
        throw new Error(`boom ${secret}`);
      },
    },
  );
  const sanitized = commitInboundAck({ inbox: rawError, messageId: 'om_1', now: 2000 });
  assert.equal(sanitized.ok, false);
  assert.equal(sanitized.status, 'failed');
  assert.equal(sanitized.code, 'INBOX_IO_ERROR');
  assert.equal(JSON.stringify(sanitized).includes(secret), false);

  const codedCommitError = makeStub(
    { om_1: makeRecord({ state: 'dispatched' }) },
    {
      ack() {
        throw Object.assign(new Error(`boom ${secret}`), { code: 'SECRET_TOKEN_ABC' });
      },
    },
  );
  const mappedCommit = commitInboundAck({
    inbox: codedCommitError,
    messageId: 'om_1',
    now: 2000,
  });
  assert.equal(mappedCommit.ok, false);
  assert.equal(mappedCommit.status, 'failed');
  assert.equal(mappedCommit.code, 'INBOX_IO_ERROR');
  assert.equal(JSON.stringify(mappedCommit).includes('SECRET_TOKEN_ABC'), false);
  assert.equal(JSON.stringify(mappedCommit).includes(secret), false);

  const corruptRead = makeStub(
    {},
    {
      recordFor() {
        throw new Error(`corrupt ${secret}`);
      },
    },
  );
  const readFailure = commitInboundAck({ inbox: corruptRead, messageId: 'om_1', now: 2000 });
  assert.equal(readFailure.ok, false);
  assert.equal(readFailure.code, 'INBOX_CORRUPT');
  assert.equal(JSON.stringify(readFailure).includes(secret), false);
});

test('inbound-ack: waitForAckablePreflight returns non-waiting preflight outcomes immediately', async () => {
  const scenarios = /** @type {any[]} */ ([
    [{ state: 'acked' }, {}, { ok: true, action: 'none', status: 'already_acked' }],
    [{ state: 'dispatched' }, {}, { ok: true, action: 'ack' }],
    [
      { state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 2000 },
      { leaseId: 'lease_a' },
      { ok: true, action: 'ackClaimed' },
    ],
    [{ state: 'dead_letter' }, {}, { ok: false, code: 'INBOX_TARGET_DEAD_LETTER' }],
    [{ state: 'received' }, {}, { ok: false, code: 'INBOX_INVALID_TRANSITION' }],
    [{ state: 'recalled' }, {}, { ok: false, code: 'INBOX_RECALLED' }],
    [{ state: 'dispatched', recalled_at: 1500 }, {}, { ok: false, code: 'INBOX_RECALLED' }],
  ]);
  for (const [recordOverrides, extra, expected] of scenarios) {
    const inbox = makeStub({ om_1: makeRecord(recordOverrides) });
    const clock = makeClock(1000);
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      now: clock.now,
      sleep: clock.sleep,
      timeoutMs: 1000,
      pollMs: 50,
      ...extra,
    });
    assert.equal(result.ok, expected.ok);
    if (expected.action) assert.equal(result.action, expected.action);
    if (expected.status) assert.equal(result.status, expected.status);
    if (expected.code) assert.equal(result.code, expected.code);
    assert.equal(clock.sleeps.length, 0, JSON.stringify(recordOverrides));
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }
});

test('inbound-ack: waitForAckablePreflight bounds its read-only wait and observes transitions/recall', async () => {
  // in_flight -> dispatched after two polls.
  {
    let polls = 0;
    const clock = makeClock(50_000);
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 3) {
            records.set('om_1', makeRecord({ state: 'dispatched' }));
          }
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, action: 'ack' });
    assert.deepEqual(clock.sleeps, [50, 50]);
    assert.equal(clock.value, 50_100);
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Never transitions -> timeout returns INBOX_LEASE_REQUIRED after the bound.
  {
    const clock = makeClock(50_000);
    const inbox = makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }),
    });
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_LEASE_REQUIRED');
    assert.equal(clock.sleeps.length, 20);
    assert.ok(clock.sleeps.every((ms) => ms === 50));
    assert.equal(clock.value, 51_000);
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Zero timeout returns immediately without sleeping.
  {
    const clock = makeClock(50_000);
    const inbox = makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }),
    });
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 0,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_LEASE_REQUIRED');
    assert.equal(clock.sleeps.length, 0);
  }

  // Recall annotation during the wait ends it immediately.
  {
    const clock = makeClock(50_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 2) {
            const current = records.get(messageId);
            records.set(messageId, { ...current, recalled_at: 50_100 });
          }
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_RECALLED');
    assert.equal(clock.sleeps.length, 1);
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Recall state transition during the wait also ends it immediately.
  {
    const clock = makeClock(50_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 2) {
            records.set(messageId, makeRecord({ state: 'recalled' }));
          }
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_RECALLED');
    assert.equal(clock.sleeps.length, 1);
  }

  // Invalid poll interval falls back to the 50ms default; a rejecting sleep never throws.
  {
    const clock = makeClock(50_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 2) records.set(messageId, makeRecord({ state: 'dispatched' }));
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 200,
      pollMs: -5,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, action: 'ack' });
    assert.deepEqual(clock.sleeps, [50]);
  }
  {
    const inbox = makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 60_000 }),
    });
    const result = await waitForAckablePreflight({
      inbox,
      messageId: 'om_1',
      timeoutMs: 200,
      pollMs: 50,
      sleep: async () => {
        throw new Error('sleep failed');
      },
      now: () => 50_000,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INBOX_LEASE_REQUIRED');
  }
});

test('inbound-ack: waitForAckablePreflight uses ensureDir:false inboxes without creating directories', async (t) => {
  const baseDir = makeTempDir(t);
  const missingDir = path.join(baseDir, 'nested', 'inbox');
  let mkdirCalls = 0;
  const inbox = createInboundInbox({
    dir: missingDir,
    ensureDir: false,
    scrubber: (value) => value,
    now: () => 5_000,
    mkdirSync() {
      mkdirCalls += 1;
      throw new Error('mkdirSync must not be called');
    },
  });

  const preflight = preflightInboundAck({ inbox, messageId: 'om_missing', now: 5_000 });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.code, 'INBOX_ACK_TARGET_UNKNOWN');

  const clock = makeClock(5_000);
  const waited = await waitForAckablePreflight({
    inbox,
    messageId: 'om_missing',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.equal(waited.ok, false);
  assert.equal(waited.code, 'INBOX_ACK_TARGET_UNKNOWN');
  assert.equal(clock.sleeps.length, 0);

  const committed = commitInboundAck({ inbox, messageId: 'om_missing', now: 5_000 });
  assert.equal(committed.ok, false);
  assert.equal(committed.code, 'INBOX_ACK_TARGET_UNKNOWN');

  const dispatchedWait = await waitForDispatchedAck({
    inbox,
    messageId: 'om_missing',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.equal(dispatchedWait.ok, false);
  assert.equal(dispatchedWait.code, 'INBOX_ACK_TARGET_UNKNOWN');
  assert.equal(clock.sleeps.length, 0);

  assert.equal(mkdirCalls, 0);
  assert.equal(fs.existsSync(missingDir), false);
});

test('inbound-ack: waitForDispatchedAck waits on in_flight, times out visibly, and maps recall', async () => {
  // in_flight -> dispatched during the bounded wait -> acked through commit.
  {
    const clock = makeClock(70_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 3) {
            records.set(messageId, makeRecord({ state: 'dispatched' }));
          }
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForDispatchedAck({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, status: 'acked', message_id: 'om_1' });
    assert.deepEqual(clock.sleeps, [50, 50]);
    assert.equal(inbox.calls.ack.length, 1);
    assert.deepEqual(inbox.calls.ack[0], { messageIds: ['om_1'], options: { at: 70_100 } });
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Never leaves in_flight -> timeout returns the visible lease-required result.
  {
    const clock = makeClock(70_000);
    const inbox = makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }),
    });
    const result = await waitForDispatchedAck({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, {
      ok: false,
      code: 'INBOX_LEASE_REQUIRED',
      status: 'in_flight',
      message_id: 'om_1',
    });
    assert.equal(clock.sleeps.length, 20);
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Recall annotation during the wait -> immediate terminal recalled (no lease error).
  {
    const clock = makeClock(70_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 2) {
            records.set(messageId, {
              ...records.get(messageId),
              recalled_at: 70_100,
            });
          }
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForDispatchedAck({
      inbox,
      messageId: 'om_1',
      timeoutMs: 5000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, status: 'recalled', message_id: 'om_1' });
    assert.equal(clock.sleeps.length, 1);
    assert.equal(inbox.calls.ack.length, 0);
    assert.equal(inbox.calls.ackClaimed.length, 0);
  }

  // Already recalled before the wait -> immediate terminal recalled.
  {
    const clock = makeClock(70_000);
    const inbox = makeStub({ om_1: makeRecord({ state: 'recalled' }) });
    const result = await waitForDispatchedAck({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, status: 'recalled', message_id: 'om_1' });
    assert.equal(clock.sleeps.length, 0);
    assert.equal(inbox.calls.ack.length, 0);
  }

  // in_flight -> acked during wait -> already_acked.
  {
    const clock = makeClock(70_000);
    let polls = 0;
    const inbox = makeStub(
      { om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }) },
      {
        recordFor(messageId, records) {
          polls += 1;
          if (polls >= 2) records.set(messageId, makeRecord({ state: 'acked', acked_at: 70_100 }));
          return { ...records.get(messageId) };
        },
      },
    );
    const result = await waitForDispatchedAck({
      inbox,
      messageId: 'om_1',
      timeoutMs: 1000,
      pollMs: 50,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.deepEqual(result, { ok: true, status: 'already_acked', message_id: 'om_1' });
    assert.equal(clock.sleeps.length, 1);
    assert.equal(inbox.calls.ack.length, 0);
  }
});

test('inbound-ack: waitForDispatchedAck explicit lease commits immediately without waiting', async (t) => {
  const clock = makeClock(80_000);
  const stub = makeStub({
    om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }),
  });
  const committed = await waitForDispatchedAck({
    inbox: stub,
    messageId: 'om_1',
    leaseId: 'lease_a',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.deepEqual(committed, { ok: true, status: 'acked', message_id: 'om_1' });
  assert.equal(clock.sleeps.length, 0);
  assert.deepEqual(stub.calls.ackClaimed, [{ messageId: 'om_1', options: { leaseId: 'lease_a', at: 80_000 } }]);
  assert.equal(stub.calls.ack.length, 0);

  const mismatch = await waitForDispatchedAck({
    inbox: makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 90_000 }),
    }),
    messageId: 'om_1',
    leaseId: 'lease_b',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 'failed');
  assert.equal(/** @type {any} */ (mismatch).message_id, 'om_1');
  assert.equal(mismatch.code, 'INBOX_LEASE_MISMATCH');

  const expired = await waitForDispatchedAck({
    inbox: makeStub({
      om_1: makeRecord({ state: 'in_flight', lease_id: 'lease_a', lease_expires_at: 79_999 }),
    }),
    messageId: 'om_1',
    leaseId: 'lease_a',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'INBOX_LEASE_EXPIRED');

  const invalidLease = await waitForDispatchedAck({
    inbox: makeStub({ om_1: makeRecord({ state: 'dispatched' }) }),
    messageId: 'om_1',
    leaseId: 'lease\u0007',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: clock.sleep,
    now: clock.now,
  });
  assert.equal(invalidLease.ok, false);
  assert.equal(invalidLease.code, 'INBOX_INVALID_LEASE_ID');
  assert.equal(clock.sleeps.length, 0);

  // Real inbox: claim -> markDispatched -> ack within the wait.
  const inbox = makeRealInbox(t);
  const claimed = enqueueAndClaim(inbox, 'om_real', { at: 10_000 });
  const realClock = makeClock(11_000);
  let slept = false;
  const realResult = await waitForDispatchedAck({
    inbox,
    messageId: 'om_real',
    timeoutMs: 1000,
    pollMs: 50,
    sleep: async (ms) => {
      slept = true;
      inbox.markDispatched(['om_real'], { batchId: claimed.batch_id, at: 11_050 });
      await realClock.sleep(ms);
    },
    now: realClock.now,
  });
  assert.equal(slept, true);
  assert.deepEqual(realResult, { ok: true, status: 'acked', message_id: 'om_real' });
  const stored = inbox.recordFor('om_real');
  assert.equal(stored.state, 'acked');
  assert.equal(stored.acked_at, 11_050);
});

test('inbound-ack: waitForDispatchedAck maps terminal, invalid, unknown, and unconfigured states', async () => {
  const clock = makeClock(10_000);
  const base = { timeoutMs: 200, pollMs: 50, sleep: clock.sleep, now: clock.now };

  const dispatchedStub = makeStub({ om_1: makeRecord({ state: 'dispatched' }) });
  assert.deepEqual(await waitForDispatchedAck({ ...base, inbox: dispatchedStub, messageId: 'om_1' }), {
    ok: true,
    status: 'acked',
    message_id: 'om_1',
  });
  assert.equal(dispatchedStub.calls.ack.length, 1);

  const ackedStub = makeStub({ om_1: makeRecord({ state: 'acked' }) });
  assert.deepEqual(await waitForDispatchedAck({ ...base, inbox: ackedStub, messageId: 'om_1' }), {
    ok: true,
    status: 'already_acked',
    message_id: 'om_1',
  });
  assert.equal(ackedStub.calls.ack.length, 0);

  const deadStub = makeStub({ om_1: makeRecord({ state: 'dead_letter' }) });
  assert.deepEqual(await waitForDispatchedAck({ ...base, inbox: deadStub, messageId: 'om_1' }), {
    ok: true,
    status: 'dead_letter',
    message_id: 'om_1',
  });
  assert.equal(deadStub.calls.ack.length, 0);

  const receivedStub = makeStub({ om_1: makeRecord({ state: 'received' }) });
  const received = await waitForDispatchedAck({ ...base, inbox: receivedStub, messageId: 'om_1' });
  assert.equal(received.ok, false);
  assert.equal(received.status, 'failed');
  assert.equal(received.code, 'INBOX_INVALID_TRANSITION');
  assert.equal(/** @type {any} */ (received).message_id, 'om_1');
  assert.equal(receivedStub.calls.ack.length, 0);

  const unknown = await waitForDispatchedAck({ ...base, inbox: makeStub(), messageId: 'om_1' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'INBOX_ACK_TARGET_UNKNOWN');
  assert.equal(/** @type {any} */ (unknown).message_id, 'om_1');

  const unconfigured = await waitForDispatchedAck({ ...base, inbox: null, messageId: 'om_1' });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.code, 'INBOX_NOT_CONFIGURED');

  const invalidId = await waitForDispatchedAck({
    ...base,
    inbox: makeStub(),
    messageId: 'om_secret\u0000id',
  });
  assert.equal(invalidId.ok, false);
  assert.equal(invalidId.code, 'INBOX_INVALID_MESSAGE_ID');
  assert.equal('message_id' in invalidId, false);
  assert.equal(JSON.stringify(invalidId).includes('secret'), false);

  assert.equal(clock.sleeps.length, 0);
});
