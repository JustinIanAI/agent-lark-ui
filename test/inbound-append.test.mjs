import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createInboundInbox, deriveBatchId, deriveBatchKey, deriveTopicBatchId } from '../src/inbound-inbox.mjs';
import { claimInboundQueue, createConfiguredInbox } from '../src/inbox-consumer.mjs';

function scrubber(text) {
  return String(text).replace(/top-secret-token/g, '[redacted]');
}

function inboxDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-append-'));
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

function makeEnv(t, options = {}) {
  const state = { t: options.start ?? 1_000 };
  const dir = inboxDir(t);
  const inbox = createInboundInbox({
    dir,
    now: options.fixedNow ?? (() => state.t),
    scrubber,
    coalesceMs: 0,
    ...options,
  });
  return { dir, inbox, state };
}

function markReady(inbox, messageId) {
  inbox.claimEnrichment(messageId);
  inbox.completeEnrichment(messageId, { text: inbox.recordFor(messageId).text });
}

function enqueueReady(inbox, overrides = {}) {
  inbox.enqueue(baseRecord(overrides));
  markReady(inbox, overrides.message_id ?? 'om_1');
}

function deliverBatch(
  inbox,
  { chatId = 'oc_1', ids = undefined, rootId = '', at = 1_000, dispatchAt = 1_100, ackAt = undefined } = {},
) {
  for (const id of ids) {
    enqueueReady(inbox, { message_id: id, chat_id: chatId, root_id: rootId });
  }
  const claimed = inbox.claimBatch(chatId, { at });
  assert.equal(claimed.length, ids.length);
  inbox.markDispatched(ids, {
    batchId: claimed[0].batch_id,
    leaseId: claimed[0].lease_id,
    at: dispatchAt,
  });
  if (ackAt !== undefined) {
    inbox.ack(ids, { at: ackAt });
  }
  return claimed;
}

function revisionFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => /^i-[0-9a-f]{64}\.r\d{6}\.json$/.test(name))
    .sort();
}

test('V11-T2 append: fresh follow-up same trimmed root references prior batch and persists identically', (t) => {
  const { dir, inbox, state } = makeEnv(t);
  state.t = 1_000;
  const prior = deliverBatch(inbox, { ids: ['om_a', 'om_b'], rootId: '  root-x  ' });
  const priorBatchId = prior[0].batch_id;
  const priorFiles = revisionFiles(dir);
  const priorContents = priorFiles.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));

  state.t = 2_000;
  enqueueReady(inbox, { message_id: 'om_c', root_id: ' root-x ' });
  enqueueReady(inbox, { message_id: 'om_d', root_id: 'root-x' });
  const expectedBatchId = deriveBatchId('oc_1', ['om_c', 'om_d']);
  const previewBefore = inbox.peekUnacked({ chatId: 'oc_1' });
  const receivedPreview = previewBefore.batches.find((batch) => batch.state === 'received');
  assert.equal(receivedPreview.batch_id, expectedBatchId);
  assert.equal(receivedPreview.append_of, null);

  const consumerClaim = claimInboundQueue({
    inbox,
    chatId: 'oc_1',
    limit: 1,
    at: 3_000,
  });
  assert.equal(consumerClaim.batches.length, 1);
  assert.equal(consumerClaim.batches[0].batch_id, expectedBatchId);
  const expectedAppend = {
    batch_id: priorBatchId,
    message_ids: ['om_a', 'om_b'],
    root_id: 'root-x',
  };
  assert.deepEqual(consumerClaim.batches[0].append_of, expectedAppend);
  const claimed = consumerClaim.batches[0].records;
  assert.equal(claimed.length, 2);
  assert.equal(inbox.batchIdFor('oc_1', ['om_c', 'om_d']), expectedBatchId);
  assert.equal(inbox.batchKeyFor('oc_1', ['om_c', 'om_d']), `inbound:${expectedBatchId}`);
  for (const record of claimed) {
    assert.deepEqual(record.append_of, expectedAppend);
    assert.deepEqual(inbox.recordFor(record.message_id).append_of, expectedAppend);
  }

  const previewAfter = inbox.peekUnacked({ chatId: 'oc_1' });
  const inFlightPreview = previewAfter.batches.find((batch) => batch.state === 'in_flight');
  assert.deepEqual(inFlightPreview.append_of, expectedAppend);
  assert.deepEqual(inFlightPreview.message_ids, ['om_c', 'om_d']);

  const afterFiles = revisionFiles(dir).filter((name) => priorFiles.includes(name));
  assert.deepEqual(afterFiles, priorFiles);
  assert.deepEqual(
    afterFiles.map((name) => fs.readFileSync(path.join(dir, name), 'utf8')),
    priorContents,
  );
  assert.equal(inbox.recordFor('om_a').state, 'dispatched');
  assert.equal(inbox.recordFor('om_a').append_of, null);
});

test('V11-T2 append: prior in_flight, dispatched and acked batches are all eligible', (t) => {
  for (const mode of ['in_flight', 'dispatched', 'acked']) {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    enqueueReady(inbox, { message_id: 'om_p', root_id: 'root-r' });
    const prior = inbox.claimBatch('oc_1', { at: 1_000 });
    if (mode !== 'in_flight') {
      inbox.markDispatched(['om_p'], {
        batchId: prior[0].batch_id,
        leaseId: prior[0].lease_id,
        at: 1_100,
      });
    }
    if (mode === 'acked') inbox.ack(['om_p'], { at: 1_200 });

    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow.length, 1);
    assert.equal(follow[0].message_id, 'om_f');
    assert.deepEqual(follow[0].append_of, {
      batch_id: prior[0].batch_id,
      message_ids: ['om_p'],
      root_id: 'root-r',
    });
  }
});

test('V11-T2 append: latest prior batch wins by max(dispatched_at, acked_at, received_at)', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  enqueueReady(inbox, { message_id: 'om_a', root_id: 'root-r' });
  const claimedA = inbox.claimBatch('oc_1', { at: 1_000 });
  inbox.markDispatched(['om_a'], {
    batchId: claimedA[0].batch_id,
    leaseId: claimedA[0].lease_id,
    at: 1_100,
  });
  inbox.ack(['om_a'], { at: 1_200 });

  state.t = 2_000;
  enqueueReady(inbox, { message_id: 'om_b', root_id: 'root-r' });
  const claimedB = inbox.claimBatch('oc_1', { at: 2_000 });
  inbox.markDispatched(['om_b'], {
    batchId: claimedB[0].batch_id,
    leaseId: claimedB[0].lease_id,
    at: 5_000,
  });

  state.t = 3_000;
  enqueueReady(inbox, { message_id: 'om_c', root_id: 'root-r' });
  inbox.claimBatch('oc_1', { at: 3_000 });
  assert.equal(inbox.recordFor('om_c').state, 'in_flight');

  state.t = 4_000;
  enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
  const follow = inbox.claimBatch('oc_1', { at: 4_000 });
  assert.equal(follow.length, 1);
  assert.deepEqual(follow[0].append_of, {
    batch_id: claimedB[0].batch_id,
    message_ids: ['om_b'],
    root_id: 'root-r',
  });
});

test('V11-T2 append: equal sort keys tie-break by batch_id ascending', (t) => {
  const { inbox } = makeEnv(t, { fixedNow: () => 100 });
  enqueueReady(inbox, { message_id: 'om_a', root_id: 'root-r' });
  const claimedA = inbox.claimBatch('oc_1', { at: 100 });
  inbox.markDispatched(['om_a'], {
    batchId: claimedA[0].batch_id,
    leaseId: claimedA[0].lease_id,
    at: 500,
  });

  enqueueReady(inbox, { message_id: 'om_b', root_id: 'root-r' });
  const claimedB = inbox.claimBatch('oc_1', { at: 100 });
  inbox.markDispatched(['om_b'], {
    batchId: claimedB[0].batch_id,
    leaseId: claimedB[0].lease_id,
    at: 500,
  });

  enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
  const follow = inbox.claimBatch('oc_1', { at: 600 });
  const expectedId = [claimedA[0].batch_id, claimedB[0].batch_id].sort()[0];
  assert.equal(follow[0].append_of.batch_id, expectedId);
  assert.deepEqual(follow[0].append_of.message_ids, [expectedId === claimedA[0].batch_id ? 'om_a' : 'om_b']);
});

test('V11-T2 append: mixed, empty, whitespace, cross-chat and cross-root cases yield null', (t) => {
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_m1', root_id: 'root-r' });
    enqueueReady(inbox, { message_id: 'om_m2', root_id: 'root-other' });
    const mixed = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(mixed.length, 2);
    for (const record of mixed) assert.equal(record.append_of, null);
    assert.equal(mixed[0].batch_id, deriveBatchId('oc_1', ['om_m1', 'om_m2']));
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    enqueueReady(inbox, { message_id: 'om_p', root_id: '   ' });
    inbox.claimBatch('oc_1', { at: 1_000 });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: '   ' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { chatId: 'oc_other', ids: ['om_p'], rootId: 'root-r' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', chat_id: 'oc_1', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-one' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-two' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
});

test('V11-T2 append: recalled prior batches and recalled annotated batches are excluded', (t) => {
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r' });
    inbox.markRecalled('om_p', { at: 1_500 });
    assert.equal(inbox.recordFor('om_p').state, 'recalled');
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r', ackAt: 1_200 });
    inbox.markRecalled('om_p', { at: 1_500 });
    assert.equal(inbox.recordFor('om_p').state, 'acked');
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(follow[0].append_of, null);
  }
});

test('V11-T2 append: appendMerge option false disables append_of and non-boolean throws', (t) => {
  const dir = inboxDir(t);
  assert.throws(() => createInboundInbox({ dir, scrubber, appendMerge: 'false' }), /appendMerge must be a boolean/);
  const inbox = createInboundInbox({
    dir,
    now: () => 2_000,
    scrubber,
    coalesceMs: 0,
    appendMerge: false,
  });
  enqueueReady(inbox, { message_id: 'om_p', root_id: 'root-r' });
  inbox.claimBatch('oc_1', { at: 1_000 });
  inbox.markDispatched(['om_p'], { at: 1_100 });
  enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
  assert.equal(
    inbox.resolveAppendOf({
      chatId: 'oc_1',
      records: [inbox.recordFor('om_f')],
      excludeMessageIds: ['om_f'],
      at: 2_000,
    }),
    null,
  );
  const follow = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.equal(follow[0].append_of, null);
});

test('V11-T2 append: configured consumer respects inboundAppendMerge false and true', (t) => {
  for (const flag of [undefined, true, false]) {
    const dir = inboxDir(t);
    const inbox = createConfiguredInbox(
      {
        inboundInboxDir: dir,
        inboundMaxRetries: 5,
        inboundAckTimeoutMs: 60_000,
        inboundCoalesceMs: 0,
        inboundRetentionMs: 86_400_000,
        inboundMaxRevisions: 2,
        inboundBatchByRoot: false,
        ...(flag === undefined ? {} : { inboundAppendMerge: flag }),
      },
      { now: () => 2_000, scrubber },
    );
    enqueueReady(inbox, { message_id: 'om_p', root_id: 'root-r' });
    inbox.claimBatch('oc_1', { at: 1_000 });
    inbox.markDispatched(['om_p'], { at: 1_100 });
    enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
    const follow = inbox.claimBatch('oc_1', { at: 2_000 });
    if (flag === false) {
      assert.equal(follow[0].append_of, null);
    } else {
      assert.equal(follow[0].append_of?.batch_id, inbox.batchIdFor('oc_1', ['om_p']));
    }
  }
});

test('V11-T2 append: requeueUnacked preserves identical non-null and clears mixed/null', (t) => {
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_a', root_id: 'root-r' });
    enqueueReady(inbox, { message_id: 'om_b', root_id: 'root-r' });
    const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
    const appendOf = { batch_id: inbox.batchIdFor('oc_1', ['om_p']), message_ids: ['om_p'], root_id: 'root-r' };
    inbox.markDispatched(['om_a', 'om_b'], {
      batchId: claimed[0].batch_id,
      leaseId: claimed[0].lease_id,
      at: 3_000,
    });
    const requeued = inbox.requeueUnacked(['om_a', 'om_b'], { at: 3_100 });
    assert.equal(Array.isArray(requeued), true);
    for (const record of requeued) assert.deepEqual(record.append_of, appendOf);
    assert.deepEqual(inbox.recordFor('om_a').append_of, appendOf);
    const next = inbox.claimBatch('oc_1', { at: 3_200 });
    assert.equal(next.length, 2);
    assert.deepEqual(next[0].append_of, appendOf);
  }
  {
    const { inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r1' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_x', root_id: 'root-r1' });
    const claimX = inbox.claimBatch('oc_1', { at: 2_000 });
    inbox.markDispatched(['om_x'], {
      batchId: claimX[0].batch_id,
      leaseId: claimX[0].lease_id,
      at: 2_100,
    });
    enqueueReady(inbox, { message_id: 'om_z', root_id: 'root-r2' });
    const claimZ = inbox.claimBatch('oc_1', { at: 2_200 });
    assert.equal(claimZ[0].append_of, null);
    inbox.markDispatched(['om_z'], {
      batchId: claimZ[0].batch_id,
      leaseId: claimZ[0].lease_id,
      at: 2_300,
    });
    const requeued = inbox.requeueUnacked(['om_x', 'om_z'], { at: 2_400 });
    assert.equal(Array.isArray(requeued), true);
    for (const record of requeued) assert.equal(record.append_of, null);
    assert.equal(inbox.recordFor('om_x').append_of, null);
    assert.equal(inbox.recordFor('om_z').append_of, null);
    assert.equal(inbox.recordFor('om_x').batch_id, deriveBatchId('oc_1', ['om_x', 'om_z']));
  }
});

test('V11-T2 append: recall-forced batch_id re-derivation recomputes append_of', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r', ackAt: 1_200 });
  state.t = 2_000;
  enqueueReady(inbox, { message_id: 'om_a', root_id: 'root-r' });
  enqueueReady(inbox, { message_id: 'om_b', root_id: 'root-r' });
  const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.equal(claimed[0].append_of.batch_id, inbox.batchIdFor('oc_1', ['om_p']));
  inbox.markRecalled('om_b', { at: 2_100 });
  inbox.releaseClaim(['om_a', 'om_b'], {
    at: 2_200,
    error: 'abort',
    leaseId: claimed[0].lease_id,
  });
  inbox.markRecalled('om_p', { at: 2_300 });
  const next = inbox.claimBatch('oc_1', { at: 2_400 });
  assert.equal(next.length, 1);
  assert.equal(next[0].message_id, 'om_a');
  assert.equal(next[0].batch_id, deriveBatchId('oc_1', ['om_a']));
  assert.equal(next[0].append_of, null);
});

test('V11-T2 append: batchByRoot topic batch ids remain unchanged with append_of', (t) => {
  const { inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, { message_id: 'om_p', root_id: 'root-r' });
  const prior = inbox.claimBatch('oc_1', { at: 1_000 });
  assert.equal(prior[0].batch_id, deriveTopicBatchId('oc_1', 'root-r', ['om_p']));
  inbox.markDispatched(['om_p'], { at: 1_100 });
  state.t = 2_000;
  enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
  const follow = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.equal(follow[0].batch_id, deriveTopicBatchId('oc_1', 'root-r', ['om_f']));
  assert.equal(deriveBatchKey('oc_1', ['om_f']), `inbound:${deriveBatchId('oc_1', ['om_f'])}`);
  assert.deepEqual(follow[0].append_of, {
    batch_id: prior[0].batch_id,
    message_ids: ['om_p'],
    root_id: 'root-r',
  });
});

test('V11-T2 append: append_of message_ids use deterministic code-unit ordering', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  const prior = deliverBatch(inbox, { ids: ['om_a', 'om_B'], rootId: 'root-r' });
  state.t = 2_000;
  enqueueReady(inbox, { message_id: 'om_f', root_id: 'root-r' });
  const follow = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.equal(follow.length, 1);
  assert.equal(follow[0].append_of.batch_id, prior[0].batch_id);
  assert.deepEqual(follow[0].append_of.message_ids, ['om_B', 'om_a']);
  assert.equal(follow[0].append_of.root_id, 'root-r');
});

test('V11-T2 append: bounded-scan performance smoke over many prior batches', (t) => {
  const { inbox, state } = makeEnv(t);
  const priorBatches = [];
  for (let index = 0; index < 40; index += 1) {
    const messageId = `om_prior_${String(index).padStart(2, '0')}`;
    state.t = 1_000 + index * 10;
    enqueueReady(inbox, { message_id: messageId, root_id: 'root-hot' });
    const claimed = inbox.claimBatch('oc_1', { at: state.t });
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].message_id, messageId);
    inbox.markDispatched([messageId], {
      batchId: claimed[0].batch_id,
      leaseId: claimed[0].lease_id,
      at: state.t + 1,
    });
    priorBatches.push({ message_id: messageId, batch_id: claimed[0].batch_id });
  }
  const latest = priorBatches[priorBatches.length - 1];

  state.t = 3_000;
  enqueueReady(inbox, { message_id: 'om_follow_a', root_id: 'root-hot' });
  enqueueReady(inbox, { message_id: 'om_follow_b', root_id: 'root-hot' });
  const started = performance.now();
  const follow = inbox.claimBatch('oc_1', { at: 3_000 });
  const elapsedMs = performance.now() - started;
  assert.equal(follow.length, 2);
  assert.deepEqual(follow[0].append_of, {
    batch_id: latest.batch_id,
    message_ids: [latest.message_id],
    root_id: 'root-hot',
  });
  assert.ok(
    elapsedMs < 10_000,
    `append_of claim scan over ${priorBatches.length} prior batches took ${elapsedMs.toFixed(1)}ms`,
  );
});

test('V11-T2 append: appendMerge false suppresses persisted append_of on preview, claim and requeue', (t) => {
  {
    const { dir, inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_a', root_id: 'root-r' });
    enqueueReady(inbox, { message_id: 'om_b', root_id: 'root-r' });
    const inFlight = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.equal(inFlight[0].append_of?.batch_id, inbox.batchIdFor('oc_1', ['om_p']));
    inbox.releaseClaim(['om_a', 'om_b'], {
      at: 2_100,
      error: 'abort',
      leaseId: inFlight[0].lease_id,
    });
    assert.notEqual(inbox.recordFor('om_a').append_of, null);

    const disabled = createInboundInbox({
      dir,
      now: () => 3_000,
      scrubber,
      coalesceMs: 0,
      appendMerge: false,
    });
    const preview = disabled.peekUnacked({ chatId: 'oc_1' });
    const receivedBatch = preview.batches.find((batch) => batch.message_ids.includes('om_a'));
    assert.equal(receivedBatch.append_of, null);
    for (const record of receivedBatch.records) assert.equal(record.append_of, null);
    const claimed = disabled.claimBatch('oc_1', { at: 3_000 });
    assert.equal(claimed.length, 2);
    for (const record of claimed) assert.equal(record.append_of, null);
    for (const record of claimed) {
      assert.equal(disabled.recordFor(record.message_id).append_of, null);
    }
  }
  {
    const { dir, inbox, state } = makeEnv(t);
    state.t = 1_000;
    deliverBatch(inbox, { ids: ['om_p'], rootId: 'root-r' });
    state.t = 2_000;
    enqueueReady(inbox, { message_id: 'om_x', root_id: 'root-r' });
    const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
    assert.notEqual(claimed[0].append_of, null);
    inbox.markDispatched(['om_x'], {
      batchId: claimed[0].batch_id,
      leaseId: claimed[0].lease_id,
      at: 2_100,
    });

    const disabled = createInboundInbox({
      dir,
      now: () => 3_000,
      scrubber,
      coalesceMs: 0,
      appendMerge: false,
    });
    const requeued = disabled.requeueUnacked(['om_x'], { at: 3_000 });
    const requeuedRecord = Array.isArray(requeued) ? requeued[0] : requeued;
    assert.equal(requeuedRecord.append_of, null);
    assert.equal(disabled.recordFor('om_x').append_of, null);
  }
});
