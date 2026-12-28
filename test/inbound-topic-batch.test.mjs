import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createInboundInbox, deriveBatchId, deriveTopicBatchId } from '../src/inbound-inbox.mjs';
import { createIncomingHandler } from '../src/bridge.mjs';
import { createLogger } from '../src/logger.mjs';
import { describeConfig, loadConfig } from '../src/config.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeInbox(t, { batchByRoot = false, now = () => 1_700_000_000_000, maxRetries = 5, coalesceMs = 0 } = {}) {
  const dir = tempDir(t);
  return createInboundInbox({
    dir,
    now,
    scrubber: (text) => String(text),
    batchByRoot,
    maxRetries,
    coalesceMs,
  });
}

function enqueueClaimable(inbox, overrides = {}) {
  const id = overrides.message_id;
  inbox.enqueue({
    message_id: id,
    chat_id: overrides.chat_id ?? 'oc_1',
    chat_type: 'p2p',
    sender_open_id: 'ou_user',
    message_type: 'text',
    text: overrides.text ?? id,
    root_id: overrides.root_id ?? '',
    parent_id: overrides.parent_id ?? '',
    raw_content: JSON.stringify({ text: overrides.text ?? id }),
    mentions: [],
  });
  inbox.claimEnrichment(id);
  inbox.completeEnrichment(id, { text: overrides.text ?? id });
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeConfig(overrides = {}) {
  return {
    appId: 'cli_test',
    appSecret: 'app-secret-value',
    webhookUrl: 'https://agent.example.com/hook',
    webhookDisplay: 'https://agent.example.com/...',
    webhookFormat: 'generic',
    webhookTimeoutMs: 15_000,
    allowedOpenIds: ['ou_user'],
    allowedChatIds: [],
    groupRequireMention: false,
    ackEmoji: '',
    logLevel: 'debug',
    targetLabel: 'Agent',
    envFile: null,
    inboundCoalesceMs: 0,
    ...overrides,
  };
}

function captureLogger() {
  return createLogger({
    level: 'error',
    now: () => '2026-01-01T00:00:00.000Z',
    sink: { debug() {}, info() {}, warn() {}, error() {} },
  });
}

test('topic-batch: deriveTopicBatchId hashes the exact canonical tuple', () => {
  const expected = sha256(JSON.stringify(['oc_1', 'root', 'om_root', 'om_a', 'om_b']));
  assert.equal(deriveTopicBatchId('oc_1', 'om_root', ['om_b', 'om_a']), expected);
  assert.notEqual(deriveTopicBatchId('oc_1', 'om_root', ['om_a', 'om_b']), deriveBatchId('oc_1', ['om_a', 'om_b']));
});

test('topic-batch: createInboundInbox rejects a non-boolean batchByRoot', (t) => {
  const dir = tempDir(t);
  for (const bad of ['true', 1, null]) {
    assert.throws(() => createInboundInbox({ dir, scrubber: (x) => x, batchByRoot: bad }), TypeError);
  }
});

test('topic-batch: default false groups different roots into one legacy batch', (t) => {
  const inbox = makeInbox(t);
  enqueueClaimable(inbox, { message_id: 'om_a', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: 'om_root_b' });
  enqueueClaimable(inbox, { message_id: 'om_c', root_id: '' });
  const expectedId = deriveBatchId('oc_1', ['om_a', 'om_b', 'om_c']);
  const preview = inbox.peekUnacked();
  assert.equal(preview.batches.length, 1);
  assert.equal(preview.batches[0].batch_id, expectedId);
  const claimed = inbox.claimBatch('oc_1', { at: 1_700_000_000_000 });
  assert.deepEqual(
    claimed.map((r) => r.message_id),
    ['om_a', 'om_b', 'om_c'],
  );
  assert.equal(claimed[0].batch_id, expectedId);
});

test('topic-batch: enabled partitions by chat and trimmed root; rootless fallback last', (t) => {
  const inbox = makeInbox(t, { batchByRoot: true });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: '  om_root_b  ' });
  enqueueClaimable(inbox, { message_id: 'om_a2', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_a1', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_rootless', root_id: '' });
  enqueueClaimable(inbox, { message_id: 'om_other_chat', chat_id: 'oc_2', root_id: 'om_root_a' });

  const expectedA = deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1', 'om_a2']);
  const expectedB = deriveTopicBatchId('oc_1', 'om_root_b', ['om_b']);
  const expectedRootless = deriveBatchId('oc_1', ['om_rootless']);

  const preview = inbox.peekUnacked({ chatId: 'oc_1' });
  assert.equal(preview.batches.length, 3);
  const previewById = new Map(preview.batches.map((b) => [b.batch_id, b]));
  assert.deepEqual(previewById.get(expectedA).message_ids, ['om_a1', 'om_a2']);
  assert.deepEqual(previewById.get(expectedB).message_ids, ['om_b']);
  assert.deepEqual(previewById.get(expectedRootless).message_ids, ['om_rootless']);

  // Claim order: non-empty roots ascending (om_root_a then om_root_b), then rootless.
  const first = inbox.claimBatch('oc_1', { at: 1_700_000_000_000 });
  assert.deepEqual(
    first.map((r) => r.message_id),
    ['om_a1', 'om_a2'],
  );
  assert.equal(first[0].batch_id, expectedA);
  const second = inbox.claimBatch('oc_1', { at: 1_700_000_000_001 });
  assert.deepEqual(
    second.map((r) => r.message_id),
    ['om_b'],
  );
  assert.equal(second[0].batch_id, expectedB);
  const third = inbox.claimBatch('oc_1', { at: 1_700_000_000_002 });
  assert.deepEqual(
    third.map((r) => r.message_id),
    ['om_rootless'],
  );
  assert.equal(third[0].batch_id, expectedRootless);
  assert.deepEqual(inbox.claimBatch('oc_1', { at: 1_700_000_000_003 }), []);

  // Other chat retains its own partition id.
  const other = inbox.claimBatch('oc_2', { at: 1_700_000_000_004 });
  assert.deepEqual(
    other.map((r) => r.message_id),
    ['om_other_chat'],
  );
  assert.equal(other[0].batch_id, deriveTopicBatchId('oc_2', 'om_root_a', ['om_other_chat']));
});

test('topic-batch: existing non-null batch group is claimed first intact', (t) => {
  const inbox = makeInbox(t, { batchByRoot: true });
  enqueueClaimable(inbox, { message_id: 'om_existing', root_id: 'om_root_z' });
  const claimedExisting = inbox.claimBatch('oc_1', { at: 100 });
  assert.equal(claimedExisting.length, 1);
  const existingBatchId = claimedExisting[0].batch_id;
  inbox.releaseClaim(['om_existing'], { at: 101 });
  assert.equal(inbox.recordFor('om_existing').batch_id, existingBatchId);
  assert.equal(inbox.recordFor('om_existing').state, 'received');

  enqueueClaimable(inbox, { message_id: 'om_fresh', root_id: 'om_root_a' });
  const next = inbox.claimBatch('oc_1', { at: 102 });
  assert.deepEqual(
    next.map((r) => r.message_id),
    ['om_existing'],
  );
  assert.equal(next[0].batch_id, existingBatchId);
});

test('topic-batch: requeueUnacked re-partitions per trimmed root and fallback', (t) => {
  const inbox = makeInbox(t, { batchByRoot: true });
  enqueueClaimable(inbox, { message_id: 'om_a1', root_id: ' om_root_a ' });
  enqueueClaimable(inbox, { message_id: 'om_a2', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: 'om_root_b' });
  enqueueClaimable(inbox, { message_id: 'om_none', root_id: '' });

  const allIds = ['om_a1', 'om_a2', 'om_b', 'om_none'];
  for (let guard = 0; guard < 10; guard += 1) {
    const claimed = inbox.claimBatch('oc_1', { at: 200 + guard });
    if (claimed.length === 0) break;
    inbox.markDispatched(
      claimed.map((r) => r.message_id),
      { batchId: claimed[0].batch_id, at: 200 + guard },
    );
  }
  assert.equal(inbox.recordFor('om_a1').batch_id, deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1', 'om_a2']));
  assert.equal(inbox.recordFor('om_b').batch_id, deriveTopicBatchId('oc_1', 'om_root_b', ['om_b']));
  assert.equal(inbox.recordFor('om_none').batch_id, deriveBatchId('oc_1', ['om_none']));

  const requeued = inbox.requeueUnacked(['om_a1', 'om_a2', 'om_b', 'om_none'], { at: 300 });
  assert.equal(requeued.length, 4);
  for (const id of allIds) {
    assert.equal(inbox.recordFor(id).state, 'received');
  }
  assert.equal(inbox.recordFor('om_a1').batch_id, deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1', 'om_a2']));
  assert.equal(inbox.recordFor('om_a2').batch_id, deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1', 'om_a2']));
  assert.equal(inbox.recordFor('om_b').batch_id, deriveTopicBatchId('oc_1', 'om_root_b', ['om_b']));
  assert.equal(inbox.recordFor('om_none').batch_id, deriveBatchId('oc_1', ['om_none']));

  // Partial requeue re-partitions only the requeued set.
  for (let guard = 0; guard < 10; guard += 1) {
    const next = inbox.claimBatch('oc_1', { at: 301 + guard });
    if (next.length === 0) break;
    inbox.markDispatched(
      next.map((r) => r.message_id),
      {
        batchId: next[0].batch_id,
        at: 301 + guard,
      },
    );
  }
  inbox.requeueUnacked(['om_a1'], { at: 302 });
  assert.equal(inbox.recordFor('om_a1').batch_id, deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1']));
  assert.equal(inbox.recordFor('om_a2').state, 'dispatched');
  assert.equal(inbox.recordFor('om_a2').batch_id, deriveTopicBatchId('oc_1', 'om_root_a', ['om_a1', 'om_a2']));
});

test('topic-batch: dispatchChat drains all claimable groups on success', async (t) => {
  const inbox = makeInbox(t, { batchByRoot: true });
  enqueueClaimable(inbox, { message_id: 'om_a', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: 'om_root_b' });
  enqueueClaimable(inbox, { message_id: 'om_c', root_id: '' });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig(),
    logger: captureLogger(),
    inbox,
    fetchImpl: async (_url, options) => {
      calls.push({ body: JSON.parse(options.body), key: options.headers['Idempotency-Key'] });
      return { ok: true, status: 202, text: async () => '' };
    },
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  handler.tick({ at: 1_700_000_000_000 });
  await handler.flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((c) => c.key),
    [
      `inbound:${deriveTopicBatchId('oc_1', 'om_root_a', ['om_a'])}`,
      `inbound:${deriveTopicBatchId('oc_1', 'om_root_b', ['om_b'])}`,
      `inbound:${deriveBatchId('oc_1', ['om_c'])}`,
    ],
  );
  for (const id of ['om_a', 'om_b', 'om_c']) {
    assert.equal(inbox.recordFor(id).state, 'dispatched');
  }
});

test('topic-batch: dispatchChat stops at first failure and leaves remaining groups for retry', async (t) => {
  const inbox = makeInbox(t, { batchByRoot: true, maxRetries: 0 });
  enqueueClaimable(inbox, { message_id: 'om_a', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: 'om_root_b' });
  let calls = 0;
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 0, webhookMaxRetries: 0 }),
    logger: captureLogger(),
    inbox,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 500, text: async () => 'down' };
    },
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  handler.tick({ at: 1_700_000_000_000 });
  await handler.flush();
  assert.equal(calls, 1);
  assert.equal(inbox.recordFor('om_a').state, 'dead_letter');
  assert.equal(inbox.recordFor('om_b').state, 'received');
  assert.equal(inbox.recordFor('om_b').attempts, 0);
});

test('topic-batch: dispatchChat retains default single-group behavior and failure release', async (t) => {
  const inbox = makeInbox(t);
  enqueueClaimable(inbox, { message_id: 'om_a', root_id: 'om_root_a' });
  enqueueClaimable(inbox, { message_id: 'om_b', root_id: 'om_root_b' });
  const calls = [];
  const handler = createIncomingHandler({
    config: makeConfig({ inboundMaxRetries: 2 }),
    logger: captureLogger(),
    inbox,
    fetchImpl: async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return { ok: false, status: 500, text: async () => 'down' };
    },
    sleep: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  handler.tick({ at: 1_700_000_000_000 });
  await handler.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].messages.map((m) => m.message_id),
    ['om_a', 'om_b'],
  );
  assert.equal(inbox.recordFor('om_a').state, 'received');
  assert.equal(inbox.recordFor('om_b').state, 'received');
  assert.equal(inbox.recordFor('om_a').attempts, 1);
});

test('topic-batch: config parses AGENT_LARK_INBOUND_BATCH_BY_ROOT and describeConfig is always boolean', (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(
    envFile,
    'LARK_APP_ID=cli_test_app\nLARK_APP_SECRET=super-secret-value\nAGENT_WEBHOOK_URL=https://agent.example.com/hook\n',
    'utf8',
  );
  const disabled = loadConfig({
    env: { AGENT_LARK_INBOUND_BATCH_BY_ROOT: 'true' },
    envFile,
  });
  assert.equal(disabled.inboundBatchByRoot, false);
  assert.equal(describeConfig(disabled).inbound_batch_by_root, false);

  const inboxPath = path.join(dir, 'inbox');
  for (const truthy of ['1', 'true', 'YES', 'on']) {
    const config = loadConfig({
      env: {
        AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
        AGENT_LARK_INBOUND_BATCH_BY_ROOT: truthy,
      },
      envFile,
    });
    assert.equal(config.inboundBatchByRoot, true);
    assert.equal(describeConfig(config).inbound_batch_by_root, true);
  }
  for (const falsy of ['0', 'false', 'off']) {
    const config = loadConfig({
      env: {
        AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
        AGENT_LARK_INBOUND_BATCH_BY_ROOT: falsy,
      },
      envFile,
    });
    assert.equal(config.inboundBatchByRoot, false);
    assert.equal(describeConfig(config).inbound_batch_by_root, false);
  }
  const invalid = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_BATCH_BY_ROOT: 'maybe',
    },
    envFile,
  });
  assert.equal(invalid.inboundBatchByRoot, false);
  assert.equal(typeof describeConfig(invalid).inbound_batch_by_root, 'boolean');

  const defaulted = loadConfig({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath },
    envFile,
  });
  assert.equal(defaulted.inboundBatchByRoot, false);
});
