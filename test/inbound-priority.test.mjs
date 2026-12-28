import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createInboundInbox, deriveBatchId, deriveTopicBatchId } from '../src/inbound-inbox.mjs';
import { claimInboundQueue } from '../src/inbox-consumer.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function scrubber(text) {
  return String(text).replace(/top-secret-token/g, '[redacted]');
}

function inboxDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbound-priority-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseRecord(overrides = {}) {
  const { steer, ...rest } = overrides;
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
    context_hint: {
      has_explicit_mention: false,
      thread_root_id: '',
      related_request_id: null,
      delivery_intent: steer ? 'steer' : 'queue',
    },
    ...rest,
  };
}

function makeEnv(t, options = {}) {
  const state = { t: options.start ?? 1_000 };
  const dir = inboxDir(t);
  const inbox = createInboundInbox({
    dir,
    now: () => state.t,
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

function enqueueReady(inbox, _state, overrides = {}) {
  inbox.enqueue(baseRecord(overrides));
  markReady(inbox, overrides.message_id ?? 'om_1');
}

function requeueAfterDispatch(inbox, ids, { batchId, leaseId, at }) {
  inbox.markDispatched(ids, { batchId, leaseId, at });
  inbox.requeueUnacked(ids, { at: at + 1 });
}

function buildFourTierScenario(t, options = {}) {
  const env = makeEnv(t, { batchByRoot: true, ...options });
  const { inbox, state } = env;
  state.t = 1_000;

  // Existing queue-only group (rank 2).
  enqueueReady(inbox, state, { message_id: 'om_q1', root_id: 'r-q', steer: false });
  const qClaim = inbox.claimBatch('oc_1', { at: state.t });
  requeueAfterDispatch(inbox, ['om_q1'], {
    batchId: qClaim[0].batch_id,
    leaseId: qClaim[0].lease_id,
    at: 1_100,
  });

  // Existing steer group (rank 0) with two members in deterministic order.
  state.t = 2_000;
  enqueueReady(inbox, state, { message_id: 'om_s2', root_id: 'r-s', steer: true });
  state.t = 2_001;
  enqueueReady(inbox, state, { message_id: 'om_s1', root_id: 'r-s', steer: false });
  const sClaim = inbox.claimBatch('oc_1', { at: 2_100 });
  assert.deepEqual(
    sClaim.map((record) => record.message_id),
    ['om_s2', 'om_s1'],
  );
  requeueAfterDispatch(inbox, ['om_s2', 'om_s1'], {
    batchId: sClaim[0].batch_id,
    leaseId: sClaim[0].lease_id,
    at: 2_200,
  });

  // Fresh steer group (rank 1) and fresh queue-only group (rank 3).
  state.t = 3_000;
  enqueueReady(inbox, state, { message_id: 'om_fs', root_id: 'r-fs', steer: true });
  state.t = 3_001;
  enqueueReady(inbox, state, { message_id: 'om_fq', root_id: 'r-fq', steer: false });

  return {
    ...env,
    state,
    existingSteerBatchId: sClaim[0].batch_id,
    existingQueueBatchId: qClaim[0].batch_id,
  };
}

test('V11-T2 priority: candidates rank existing steer > fresh steer > existing queue > fresh queue', (t) => {
  const scenario = buildFourTierScenario(t);
  const { inbox } = scenario;
  const candidates = inbox.listClaimCandidates('oc_1');
  assert.deepEqual(
    candidates.map((candidate) => ({
      rank: candidate.rank,
      kind: candidate.kind,
      key: candidate.key,
      members: candidate.members.map((member) => member.message_id),
    })),
    [
      {
        rank: 0,
        kind: 'existing',
        key: scenario.existingSteerBatchId,
        members: ['om_s2', 'om_s1'],
      },
      {
        rank: 1,
        kind: 'fresh',
        key: 'r-fs',
        members: ['om_fs'],
      },
      {
        rank: 2,
        kind: 'existing',
        key: scenario.existingQueueBatchId,
        members: ['om_q1'],
      },
      {
        rank: 3,
        kind: 'fresh',
        key: 'r-fq',
        members: ['om_fq'],
      },
    ],
  );
  for (const candidate of candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ['key', 'kind', 'members', 'rank']);
  }
  const steerOnly = inbox.listClaimCandidates('oc_1', { steerOnly: true });
  assert.deepEqual(
    steerOnly.map((candidate) => candidate.rank),
    [0, 1],
  );

  const claimedOrder = [];
  for (let guard = 0; guard < 10; guard += 1) {
    const claimed = inbox.claimBatch('oc_1', { at: 4_000 + guard });
    if (claimed.length === 0) break;
    claimedOrder.push({
      batch_id: claimed[0].batch_id,
      ids: claimed.map((record) => record.message_id),
    });
    inbox.markDispatched(
      claimed.map((record) => record.message_id),
      {
        batchId: claimed[0].batch_id,
        leaseId: claimed[0].lease_id,
        at: 4_100 + guard,
      },
    );
  }
  assert.deepEqual(claimedOrder, [
    {
      batch_id: scenario.existingSteerBatchId,
      ids: ['om_s2', 'om_s1'],
    },
    {
      batch_id: deriveTopicBatchId('oc_1', 'r-fs', ['om_fs']),
      ids: ['om_fs'],
    },
    {
      batch_id: scenario.existingQueueBatchId,
      ids: ['om_q1'],
    },
    {
      batch_id: deriveTopicBatchId('oc_1', 'r-fq', ['om_fq']),
      ids: ['om_fq'],
    },
  ]);
});

test('V11-T2 priority: steerOnly claims ranks 0/1 only and leaves queue-only groups received', (t) => {
  const scenario = buildFourTierScenario(t);
  const { inbox } = scenario;
  const steer0 = inbox.claimBatch('oc_1', { at: 4_000, steerOnly: true });
  assert.deepEqual(
    steer0.map((record) => record.message_id),
    ['om_s2', 'om_s1'],
  );
  assert.equal(steer0[0].batch_id, scenario.existingSteerBatchId);
  inbox.markDispatched(['om_s2', 'om_s1'], {
    batchId: steer0[0].batch_id,
    leaseId: steer0[0].lease_id,
    at: 4_100,
  });
  const steer1 = inbox.claimBatch('oc_1', { at: 4_200, steerOnly: true });
  assert.deepEqual(
    steer1.map((record) => record.message_id),
    ['om_fs'],
  );
  assert.equal(steer1[0].batch_id, deriveTopicBatchId('oc_1', 'r-fs', ['om_fs']));
  inbox.markDispatched(['om_fs'], {
    batchId: steer1[0].batch_id,
    leaseId: steer1[0].lease_id,
    at: 4_300,
  });
  assert.deepEqual(inbox.claimBatch('oc_1', { at: 4_400, steerOnly: true }), []);
  assert.equal(inbox.recordFor('om_q1').state, 'received');
  assert.equal(inbox.recordFor('om_fq').state, 'received');

  const queueExisting = inbox.claimBatch('oc_1', { at: 4_500 });
  assert.equal(queueExisting[0].message_id, 'om_q1');
  assert.equal(queueExisting[0].batch_id, scenario.existingQueueBatchId);
});

test('V11-T2 priority: fresh roots order non-empty asc then empty, members order (received_at, id)', (t) => {
  const { dir, inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_b1', root_id: 'r-b', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_a2', root_id: 'r-a', steer: false });
  state.t = 1_002;
  enqueueReady(inbox, state, { message_id: 'om_a1', root_id: 'r-a', steer: false });
  state.t = 1_003;
  enqueueReady(inbox, state, { message_id: 'om_e2', root_id: '', steer: false });
  state.t = 1_004;
  enqueueReady(inbox, state, { message_id: 'om_e1', root_id: '   ', steer: false });

  const beforeFiles = fs.readdirSync(dir).sort();
  const preview = inbox.peekUnacked({ chatId: 'oc_1' });
  assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles);
  assert.deepEqual(
    preview.batches.map((batch) => ({
      batch_id: batch.batch_id,
      ids: batch.message_ids,
      state: batch.state,
      append_of: batch.append_of,
    })),
    [
      {
        batch_id: deriveTopicBatchId('oc_1', 'r-a', ['om_a2', 'om_a1']),
        ids: ['om_a2', 'om_a1'],
        state: 'received',
        append_of: null,
      },
      {
        batch_id: deriveTopicBatchId('oc_1', 'r-b', ['om_b1']),
        ids: ['om_b1'],
        state: 'received',
        append_of: null,
      },
      {
        batch_id: deriveBatchId('oc_1', ['om_e2', 'om_e1']),
        ids: ['om_e2', 'om_e1'],
        state: 'received',
        append_of: null,
      },
    ],
  );

  const candidates = inbox.listClaimCandidates('oc_1');
  assert.deepEqual(
    candidates.map((candidate) => ({
      rank: candidate.rank,
      kind: candidate.kind,
      key: candidate.key,
      ids: candidate.members.map((member) => member.message_id),
    })),
    [
      {
        rank: 3,
        kind: 'fresh',
        key: 'r-a',
        ids: ['om_a2', 'om_a1'],
      },
      { rank: 3, kind: 'fresh', key: 'r-b', ids: ['om_b1'] },
      { rank: 3, kind: 'fresh', key: '', ids: ['om_e2', 'om_e1'] },
    ],
  );

  const first = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.deepEqual(
    first.map((record) => record.message_id),
    ['om_a2', 'om_a1'],
  );
  assert.equal(first[0].batch_id, preview.batches[0].batch_id);
  inbox.markDispatched(['om_a2', 'om_a1'], {
    batchId: first[0].batch_id,
    leaseId: first[0].lease_id,
    at: 2_100,
  });
  const second = inbox.claimBatch('oc_1', { at: 2_200 });
  assert.deepEqual(
    second.map((record) => record.message_id),
    ['om_b1'],
  );
  assert.equal(second[0].batch_id, preview.batches[1].batch_id);
  inbox.markDispatched(['om_b1'], {
    batchId: second[0].batch_id,
    leaseId: second[0].lease_id,
    at: 2_300,
  });
  const third = inbox.claimBatch('oc_1', { at: 2_400 });
  assert.deepEqual(
    third.map((record) => record.message_id),
    ['om_e2', 'om_e1'],
  );
  assert.equal(third[0].batch_id, preview.batches[2].batch_id);
});

test('V11-T2 priority: independent existing groups tie-break by effective batch_id ascending', (t) => {
  const { inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_qa', root_id: 'r-a', steer: false });
  const claimA = inbox.claimBatch('oc_1', { at: 1_000 });
  inbox.markDispatched(['om_qa'], {
    batchId: claimA[0].batch_id,
    leaseId: claimA[0].lease_id,
    at: 1_100,
  });

  state.t = 2_000;
  enqueueReady(inbox, state, { message_id: 'om_qb', root_id: 'r-b', steer: false });
  const claimB = inbox.claimBatch('oc_1', { at: 2_000 });
  inbox.markDispatched(['om_qb'], {
    batchId: claimB[0].batch_id,
    leaseId: claimB[0].lease_id,
    at: 2_100,
  });

  inbox.requeueUnacked(['om_qa', 'om_qb'], { at: 2_200 });
  const groups = [
    { id: claimA[0].batch_id, messageId: 'om_qa' },
    { id: claimB[0].batch_id, messageId: 'om_qb' },
  ].sort((left, right) => left.id.localeCompare(right.id));
  const candidates = inbox.listClaimCandidates('oc_1');
  assert.deepEqual(
    candidates.map((candidate) => ({ rank: candidate.rank, kind: candidate.kind, key: candidate.key })),
    groups.map((group) => ({ rank: 2, kind: 'existing', key: group.id })),
  );
  const next = inbox.claimBatch('oc_1', { at: 2_300 });
  assert.equal(next.length, 1);
  assert.equal(next[0].message_id, groups[0].messageId);
  assert.equal(next[0].batch_id, groups[0].id);
});

test('V11-T2 priority: batchByRoot=false mixed fresh group rides together and classifies steer', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_q', root_id: 'r-q', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_s', root_id: 'r-s', steer: true });
  state.t = 1_002;
  enqueueReady(inbox, state, { message_id: 'om_m3', root_id: '', steer: false });

  const candidates = inbox.listClaimCandidates('oc_1');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].rank, 1);
  assert.equal(candidates[0].kind, 'fresh');
  assert.equal(candidates[0].key, 'oc_1');
  assert.deepEqual(
    candidates[0].members.map((member) => member.message_id),
    ['om_q', 'om_s', 'om_m3'],
  );

  const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.deepEqual(
    claimed.map((record) => record.message_id),
    ['om_q', 'om_s', 'om_m3'],
  );
  assert.equal(claimed[0].batch_id, deriveBatchId('oc_1', ['om_q', 'om_s', 'om_m3']));
  assert.equal(inbox.recordFor('om_q').batch_id, claimed[0].batch_id);
  assert.equal(inbox.recordFor('om_s').batch_id, claimed[0].batch_id);
});

test('V11-T2 priority: batchByRoot=false queue-only fresh group classifies queue rank 3', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_q1', root_id: '', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_q2', root_id: '', steer: false });
  const candidates = inbox.listClaimCandidates('oc_1');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].rank, 3);
  assert.equal(candidates[0].key, 'oc_1');
  const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.deepEqual(
    claimed.map((record) => record.message_id),
    ['om_q1', 'om_q2'],
  );
  assert.equal(claimed[0].batch_id, deriveBatchId('oc_1', ['om_q1', 'om_q2']));
});

test('V11-T2 priority: existing group with any steer member is rank 0 and kept intact', (t) => {
  const { inbox, state } = makeEnv(t);
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_q', root_id: 'r', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_s', root_id: 'r', steer: true });
  const first = inbox.claimBatch('oc_1', { at: 1_100 });
  assert.equal(first.length, 2);
  inbox.markDispatched(['om_q', 'om_s'], {
    batchId: first[0].batch_id,
    leaseId: first[0].lease_id,
    at: 1_200,
  });
  inbox.requeueUnacked(['om_q', 'om_s'], { at: 1_300 });
  const candidates = inbox.listClaimCandidates('oc_1');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].rank, 0);
  assert.equal(candidates[0].kind, 'existing');
  assert.equal(candidates[0].key, first[0].batch_id);
  assert.deepEqual(
    candidates[0].members.map((member) => member.message_id),
    ['om_q', 'om_s'],
  );
  const claimed = inbox.claimBatch('oc_1', { at: 1_400 });
  assert.deepEqual(
    claimed.map((record) => record.message_id),
    ['om_q', 'om_s'],
  );
  assert.equal(claimed[0].batch_id, first[0].batch_id);
});

test('V11-T2 priority: all-or-nothing rollback still applies to priority claim', (t) => {
  const dir = inboxDir(t);
  let failNext = false;
  const inbox = createInboundInbox({
    dir,
    now: () => 1_000,
    scrubber,
    coalesceMs: 0,
    linkSync: (existingPath, newPath) => {
      if (failNext) {
        failNext = false;
        const error = new Error('exists');
        /** @type {any} */ (error).code = 'EEXIST';
        throw error;
      }
      return fs.linkSync(existingPath, newPath);
    },
  });
  enqueueReady(inbox, null, { message_id: 'om_s', root_id: 'r', steer: true });
  enqueueReady(inbox, null, { message_id: 'om_q', root_id: 'r', steer: false });
  failNext = true;
  const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.deepEqual(claimed, []);
  assert.equal(inbox.recordFor('om_s').state, 'received');
  assert.equal(inbox.recordFor('om_q').state, 'received');
  assert.equal(inbox.recordFor('om_s').batch_id, null);
  assert.equal(inbox.recordFor('om_q').batch_id, null);
  const retry = inbox.claimBatch('oc_1', { at: 2_100 });
  assert.equal(retry.length, 2);
  assert.equal(retry[0].batch_id, deriveBatchId('oc_1', ['om_s', 'om_q']));
});

test('V11-T2 priority: peek order shares comparator and consumer claim uses it', (t) => {
  const { inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_q', root_id: 'r-q', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_s', root_id: 'r-s', steer: true });
  const preview = inbox.peekUnacked({ chatId: 'oc_1' });
  const candidateKeys = inbox.listClaimCandidates('oc_1').map((candidate) => candidate.key);
  assert.deepEqual(
    preview.batches.map((batch) => batch.batch_id),
    [deriveTopicBatchId('oc_1', 'r-s', ['om_s']), deriveTopicBatchId('oc_1', 'r-q', ['om_q'])],
  );
  assert.deepEqual(
    inbox.listClaimCandidates('oc_1').map((candidate) => candidate.members[0].message_id),
    ['om_s', 'om_q'],
  );
  assert.equal(candidateKeys.length, 2);
  const result = claimInboundQueue({
    inbox,
    chatId: 'oc_1',
    limit: 1,
    at: 2_000,
  });
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].batch_id, preview.batches[0].batch_id);
  assert.deepEqual(
    result.batches[0].records.map((record) => record.message_id),
    ['om_s'],
  );
  assert.equal(result.batches[0].append_of, null);
  assert.equal(inbox.recordFor('om_q').state, 'received');
});

test('V11-T2 priority: root tie-break uses code-unit ordering matching baseline sort', (t) => {
  const { inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_a', root_id: 'root-a', steer: false });
  state.t = 1_001;
  enqueueReady(inbox, state, { message_id: 'om_b', root_id: 'root-B', steer: false });
  assert.deepEqual(
    inbox.listClaimCandidates('oc_1').map((candidate) => candidate.key),
    ['root-B', 'root-a'],
  );
  const preview = inbox.peekUnacked({ chatId: 'oc_1' });
  assert.deepEqual(
    preview.batches.map((batch) => batch.batch_id),
    [deriveTopicBatchId('oc_1', 'root-B', ['om_b']), deriveTopicBatchId('oc_1', 'root-a', ['om_a'])],
  );
  const claimed = inbox.claimBatch('oc_1', { at: 2_000 });
  assert.deepEqual(
    claimed.map((record) => record.message_id),
    ['om_b'],
  );
  assert.equal(claimed[0].batch_id, deriveTopicBatchId('oc_1', 'root-B', ['om_b']));
});

test('V11-T2 priority: MCP claim_inbound_batch uses shared comparator and exposes append_of', async (t) => {
  const { dir, inbox, state } = makeEnv(t, { batchByRoot: true });
  state.t = 1_000;
  enqueueReady(inbox, state, { message_id: 'om_prior', root_id: 'root-s', steer: false });
  const prior = inbox.claimBatch('oc_1', { at: 1_000 });
  assert.equal(prior.length, 1);
  inbox.markDispatched(['om_prior'], {
    batchId: prior[0].batch_id,
    leaseId: prior[0].lease_id,
    at: 1_100,
  });

  state.t = 2_000;
  enqueueReady(inbox, state, { message_id: 'om_q', root_id: 'root-q', steer: false });
  state.t = 2_001;
  enqueueReady(inbox, state, { message_id: 'om_steer', root_id: 'root-s', steer: true });

  const server = createMcpServer({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: dir,
      AGENT_LARK_INBOUND_BATCH_BY_ROOT: 'true',
      AGENT_LARK_INBOUND_COALESCE_MS: '0',
    },
    cwd: dir,
    inboxNow: () => 3_000,
  });
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'claim_inbound_batch',
      arguments: { chat_id: 'oc_1', limit: 1 },
    },
  });
  assert.ok(response && !response.error, JSON.stringify(response));
  assert.equal(response.result.isError, false);
  const payload = response.result.structuredContent ?? JSON.parse(response.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'claim');
  assert.equal(payload.claimed_count, 1);
  assert.equal(payload.batches.length, 1);
  assert.equal(payload.batches[0].chat_id, 'oc_1');
  assert.equal(payload.batches[0].batch_id, deriveTopicBatchId('oc_1', 'root-s', ['om_steer']));
  assert.deepEqual(payload.batches[0].append_of, {
    batch_id: prior[0].batch_id,
    message_ids: ['om_prior'],
    root_id: 'root-s',
  });
  assert.deepEqual(
    payload.batches[0].records.map((record) => record.message_id),
    ['om_steer'],
  );
  assert.equal(inbox.recordFor('om_q').state, 'received');
});
