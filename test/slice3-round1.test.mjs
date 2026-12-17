import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_PROCESSING_LEASE_MS,
  HitlRequestStore,
  HitlStoreError,
  createCardActionHandler,
  normalizeDecisionRequest,
  renderCancelledDecisionCard,
  renderDecisionCard,
  renderInvalidatedDecisionCard,
  sendDecisionRequest,
  validateDecisionRequest,
} from '../src/index.mjs';
import {
  main as decisionSendMain,
} from '../src/decision-send.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-s3r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function approval(overrides = {}) {
  return {
    request_id: 'req_r1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Round 1 regression',
    summary: 'Review this decision.',
    ...overrides,
  };
}

function normalized(overrides = {}) {
  return normalizeDecisionRequest(approval(overrides));
}

function interactiveNodes(node) {
  const tags = new Set(['button', 'form', 'input', 'select_static', 'select_person']);
  if (Array.isArray(node)) return node.some(interactiveNodes);
  if (!node || typeof node !== 'object') return false;
  if (tags.has(node.tag)) return true;
  return Object.values(node).some(interactiveNodes);
}

function markdownText(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) markdownText(item, out);
    return out.join('\n');
  }
  if (!node || typeof node !== 'object') return out.join('\n');
  if (node.tag === 'markdown' && typeof node.content === 'string') {
    out.push(node.content);
  }
  for (const value of Object.values(node)) markdownText(value, out);
  return out.join('\n');
}

function cardActionEvent({
  requestId = 'req_r1',
  choiceId = 'approve',
  eventId = 'evt_r1',
  valueOverrides = {},
} = {}) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_owner' },
      action: {
        tag: 'button',
        value: {
          protocol: 'agent_hitl_v1',
          request_id: requestId,
          source_bot: 'router',
          choice_id: choiceId,
          ...valueOverrides,
        },
      },
      context: { open_message_id: 'om_r1', open_chat_id: 'oc_chat_r1' },
    },
  };
}

function setupCallback(t, { requestOverrides = {}, now = '2026-12-17T10:00:01.000Z', handlerOptions = {} } = {}) {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-17T10:00:00.000Z'),
  });
  const request = normalized(requestOverrides);
  store.register(request, { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
  const forwarded = [];
  const patched = [];
  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner'], allowedOpenIds: ['ou_owner'] },
    hitlStore: store,
    forwardToWebhook: async (payload) => {
      forwarded.push(payload);
      return { ok: true };
    },
    patchCard: async (args) => {
      patched.push(args);
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    now: () => now,
    ...handlerOptions,
  });
  return { store, request, handler, forwarded, patched };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

async function callTool(server, id, name, args) {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const payload = response.result?.structuredContent ??
    JSON.parse(response.result.content[0].text);
  return { response, payload };
}

// ---------------------------------------------------------------------------
// P1-1: revision guard requires exact equality when stored revision exists
// ---------------------------------------------------------------------------

test('P1-1 callback rejects missing/empty subject_revision when stored record requires one', async (t) => {
  for (const [label, overrides] of [
    ['missing', {}],
    ['empty', { subject_revision: '' }],
    ['mismatch', { subject_revision: 'rev1' }],
  ]) {
    const { handler, forwarded, store } = setupCallback(t, {
      requestOverrides: {
        subject_id: 'pr:acme/service#7',
        subject_revision: 'rev2',
      },
    });
    const response = await handler(cardActionEvent({ valueOverrides: overrides }));
    assert.equal(response.toast.type, 'warning', label);
    assert.match(response.toast.content, /对象版本已更新/, label);
    assert.equal(interactiveNodes(response.card.data), false, label);
    assert.equal(forwarded.length, 0, label);
    assert.equal(store.get('req_r1').status, 'pending', label);
  }
});

test('P1-1 callback keeps legacy records without subject_revision working', async (t) => {
  const { handler, forwarded, store } = setupCallback(t);
  const response = await handler(cardActionEvent());
  assert.equal(response.toast.type, 'info');
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_r1').status, 'resolved');
});

test('P1-1 callback accepts an exact matching subject_revision', async (t) => {
  const { handler, forwarded, store } = setupCallback(t, {
    requestOverrides: {
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    },
  });
  const response = await handler(
    cardActionEvent({ valueOverrides: { subject_revision: 'rev2' } }),
  );
  assert.equal(response.toast.type, 'info');
  await handler.waitForIdle();
  assert.equal(forwarded.length, 1);
  assert.equal(store.get('req_r1').status, 'resolved');
});

// ---------------------------------------------------------------------------
// P1-2: lease_id fencing token
// ---------------------------------------------------------------------------

test('P1-2 beginProcessing issues a unique lease_id and fences commitResolved/rollbackPending', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T11:00:00.000Z'),
  });
  store.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
  const first = store.beginProcessing('req_r1', { choice_id: 'approve' });
  assert.equal(first.ok, true);
  const leaseId = first.record.processing.lease_id;
  assert.equal(typeof leaseId, 'string');
  assert.ok(leaseId.length >= 8);
  assert.equal(store.get('req_r1').processing.lease_id, leaseId);

  const wrongCommit = store.commitResolved(
    'req_r1',
    { choice_id: 'approve' },
    { lease_id: 'stale-lease' },
  );
  assert.equal(wrongCommit.ok, false);
  assert.equal(wrongCommit.reason, 'lease_mismatch');
  assert.equal(store.get('req_r1').status, 'processing');

  const wrongRollback = store.rollbackPending('req_r1', {
    reason: 'old failure',
    lease_id: 'stale-lease',
  });
  assert.equal(wrongRollback.ok, false);
  assert.equal(wrongRollback.reason, 'lease_mismatch');
  assert.equal(store.get('req_r1').status, 'processing');
  assert.equal(store.get('req_r1').last_error, null);
  assert.equal(
    JSON.parse(fs.readFileSync(file, 'utf8')).requests.req_r1.status,
    'processing',
  );

  const goodRollback = store.rollbackPending('req_r1', {
    reason: 'transient',
    lease_id: leaseId,
  });
  assert.equal(goodRollback.ok, true);
  assert.equal(store.get('req_r1').status, 'pending');

  const second = store.beginProcessing('req_r1', { choice_id: 'reject' });
  assert.notEqual(second.record.processing.lease_id, leaseId);
  const goodCommit = store.commitResolved(
    'req_r1',
    { choice_id: 'reject' },
    { lease_id: second.record.processing.lease_id },
  );
  assert.equal(goodCommit.ok, true);
  assert.equal(goodCommit.record.status, 'resolved');
});

test('P1-2 stale attempt takeover rejects late old-lease commit and rollback', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date('2026-12-17T11:00:00.000Z'),
    processingLeaseMs: 1_000,
  });
  store.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
  const oldAttempt = store.beginProcessing(
    'req_r1',
    { choice_id: 'approve', started_at: '2026-12-17T11:00:00.000Z' },
    '2026-12-17T11:00:00.000Z',
  );
  const oldLease = oldAttempt.record.processing.lease_id;

  // The old attempt times out and a new attempt takes over the reservation.
  const newAttempt = store.beginProcessing(
    'req_r1',
    { choice_id: 'reject', started_at: '2026-12-17T11:00:05.000Z' },
    '2026-12-17T11:00:05.000Z',
  );
  assert.equal(newAttempt.ok, true);
  const newLease = newAttempt.record.processing.lease_id;
  assert.notEqual(newLease, oldLease);
  assert.equal(newAttempt.record.processing.choice_id, 'reject');

  const lateCommit = store.commitResolved(
    'req_r1',
    { choice_id: 'approve' },
    { lease_id: oldLease },
  );
  assert.equal(lateCommit.ok, false);
  assert.equal(lateCommit.reason, 'lease_mismatch');
  const afterCommit = store.get('req_r1');
  assert.equal(afterCommit.status, 'processing');
  assert.equal(afterCommit.processing.lease_id, newLease);
  assert.equal(afterCommit.processing.choice_id, 'reject');

  const lateRollback = store.rollbackPending('req_r1', {
    reason: 'stale failure',
    lease_id: oldLease,
  });
  assert.equal(lateRollback.ok, false);
  assert.equal(lateRollback.reason, 'lease_mismatch');
  const afterRollback = store.get('req_r1');
  assert.equal(afterRollback.status, 'processing');
  assert.equal(afterRollback.processing.lease_id, newLease);
  assert.equal(afterRollback.processing.choice_id, 'reject');
  assert.equal(afterRollback.last_error, null);

  const committed = store.commitResolved(
    'req_r1',
    { choice_id: 'reject' },
    { lease_id: newLease },
  );
  assert.equal(committed.ok, true);
  assert.equal(committed.record.resolution.choice_id, 'reject');
});

test('P1-2 callback background commit carries its lease_id after a takeover', async (t) => {
  const gate = deferred();
  const { handler, store } = setupCallback(t, {
    now: '2026-12-17T10:00:01.000Z',
    handlerOptions: {
      forwardToWebhook: async () => gate.promise,
    },
  });
  const first = await handler(cardActionEvent({ choiceId: 'approve' }));
  assert.equal(first.toast.type, 'info');
  const oldLease = store.get('req_r1').processing.lease_id;

  // Another attempt takes over after the old lease expires.
  const takeover = store.beginProcessing(
    'req_r1',
    {
      operator_id: 'ou_owner',
      choice_id: 'reject',
      choice_label: '❌ 拒绝',
      started_at: '2026-12-17T10:05:00.000Z',
    },
    '2026-12-17T10:05:00.000Z',
  );
  assert.equal(takeover.ok, true);
  const newLease = takeover.record.processing.lease_id;
  assert.notEqual(newLease, oldLease);

  // Old attempt's late success must not resolve the new reservation.
  gate.resolve({ ok: true });
  await handler.waitForIdle();
  const record = store.get('req_r1');
  assert.equal(record.status, 'processing');
  assert.equal(record.processing.lease_id, newLease);
  assert.equal(record.processing.choice_id, 'reject');
});

test('P1-2 callback background rollback carries its lease_id after a takeover', async (t) => {
  const gate = deferred();
  const { handler, store } = setupCallback(t, {
    now: '2026-12-17T10:00:01.000Z',
    handlerOptions: {
      forwardToWebhook: async () => gate.promise,
    },
  });
  await handler(cardActionEvent({ choiceId: 'approve' }));
  const oldLease = store.get('req_r1').processing.lease_id;
  const takeover = store.beginProcessing(
    'req_r1',
    {
      operator_id: 'ou_owner',
      choice_id: 'reject',
      choice_label: '❌ 拒绝',
      started_at: '2026-12-17T10:05:00.000Z',
    },
    '2026-12-17T10:05:00.000Z',
  );
  const newLease = takeover.record.processing.lease_id;

  gate.resolve({ ok: false, error: 'late failure' });
  await handler.waitForIdle();
  const record = store.get('req_r1');
  assert.equal(record.status, 'processing');
  assert.equal(record.processing.lease_id, newLease);
  assert.equal(record.processing.choice_id, 'reject');
  assert.notEqual(record.processing.lease_id, oldLease);
});

// ---------------------------------------------------------------------------
// P1-3: cross-process sync must adopt disk terminal / stale processing state
// ---------------------------------------------------------------------------

test('P1-3 daemon hot-sync adopts disk terminal states over its local processing reservation', (t) => {
  for (const terminal of ['resolved', 'invalidated', 'cancelled', 'expired']) {
    const file = path.join(tmpDir(t), `${terminal}.json`);
    const t0 = '2026-12-17T12:00:00.000Z';
    const daemon = new HitlRequestStore({
      filePath: file,
      now: () => new Date(t0),
    });
    daemon.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
    const daemonBegun = daemon.beginProcessing(
      'req_r1',
      { choice_id: 'approve', started_at: t0 },
      t0,
    );
    assert.equal(daemon.get('req_r1').status, 'processing');

    const other = new HitlRequestStore({
      filePath: file,
      now: () => new Date('2026-12-17T12:10:00.000Z'),
    });
    if (terminal === 'resolved') {
      assert.equal(
        other.commitResolved(
          'req_r1',
          { choice_id: 'approve' },
          { lease_id: daemonBegun.record.processing.lease_id },
        ).ok,
        true,
      );
    } else if (terminal === 'invalidated') {
      assert.equal(other.invalidate('req_r1', { reason: 'superseded' }).ok, true);
    } else if (terminal === 'cancelled') {
      assert.equal(other.cancel('req_r1', { reason: 'withdrawn' }).ok, true);
    } else {
      assert.equal(other.markExpired('req_r1', 'timeout').ok, true);
    }

    // Daemon's local clock still considers its own lease fresh; disk terminal wins.
    const synced = daemon.get('req_r1');
    assert.equal(synced.status, terminal, `terminal=${terminal}`);
  }
});

test('P1-3 daemon hot-sync adopts disk state when its local processing lease is stale', (t) => {
  const file = path.join(tmpDir(t), 'stale.json');
  let daemonNow = '2026-12-17T12:00:00.000Z';
  const t0 = '2026-12-17T12:00:00.000Z';
  const daemon = new HitlRequestStore({
    filePath: file,
    now: () => new Date(daemonNow),
    processingLeaseMs: 1_000,
  });
  daemon.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
  const begun = daemon.beginProcessing(
    'req_r1',
    { choice_id: 'approve', started_at: t0 },
    t0,
  );
  const oldLease = begun.record.processing.lease_id;

  // Another process reclaims the stale reservation and persists pending.
  const other = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T12:00:05.000Z'),
    processingLeaseMs: 1_000,
  });
  assert.deepEqual(other.reclaimStaleProcessing(), ['req_r1']);
  const recovered = other.beginProcessing(
    'req_r1',
    { choice_id: 'reject', started_at: '2026-12-17T12:00:05.000Z' },
    '2026-12-17T12:00:05.000Z',
  );
  const newLease = recovered.record.processing.lease_id;

  // Advance the daemon past its lease; hot-sync must adopt the new disk lease.
  daemonNow = '2026-12-17T12:00:02.000Z';
  const synced = daemon.get('req_r1');
  assert.equal(synced.status, 'processing');
  assert.equal(synced.processing.lease_id, newLease);
  assert.notEqual(synced.processing.lease_id, oldLease);
});

// ---------------------------------------------------------------------------
// P2-1: reject all C0/C1 control characters in single-line fields
// ---------------------------------------------------------------------------

const BAD_CONTROL_CHARS = [
  ['tab', '\t'],
  ['newline', '\n'],
  ['carriage return', '\r'],
  ['C0', '\u0001'],
  ['DEL', '\u007f'],
  ['C1 low', '\u0080'],
  ['C1 high', '\u009f'],
];

test('P2-1 protocol rejects all C0/C1 control chars in subject_id and subject_revision', () => {
  for (const field of ['subject_id', 'subject_revision']) {
    for (const [label, char] of BAD_CONTROL_CHARS) {
      const result = validateDecisionRequest(
        approval({ [field]: `abc${char}def` }),
      );
      assert.equal(result.ok, false, `${field} ${label}`);
      assert.ok(
        result.errors.some((entry) => entry.path === `$.${field}`),
        `${field} ${label} error path`,
      );
    }
  }
});

test('P2-1 store rejects C0/C1 control chars in reason and superseded_by', (t) => {
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
  });
  store.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });

  for (const [label, char] of BAD_CONTROL_CHARS) {
    assert.throws(
      () => store.invalidate('req_r1', { reason: `bad${char}reason` }),
      HitlStoreError,
      `invalidate reason ${label}`,
    );
    assert.throws(
      () => store.invalidate('req_r1', { superseded_by: `bad${char}id` }),
      HitlStoreError,
      `invalidate superseded_by ${label}`,
    );
    assert.throws(
      () => store.invalidateSuperseded('pr:x#1', 'rev2', { reason: `bad${char}r` }),
      HitlStoreError,
      `invalidateSuperseded reason ${label}`,
    );
    assert.throws(
      () => store.invalidateSuperseded('pr:x#1', 'rev2', { superseded_by: `bad${char}id` }),
      HitlStoreError,
      `invalidateSuperseded superseded_by ${label}`,
    );
  }
  for (const [label, char] of BAD_CONTROL_CHARS) {
    assert.throws(
      () => store.cancel('req_r1', { reason: `bad${char}reason` }),
      HitlStoreError,
      `cancel reason ${label}`,
    );
  }
  // Rejected calls are zero-write; the request remains pending.
  assert.equal(store.get('req_r1').status, 'pending');
});

test('P2-1 CLI and MCP reject control chars in reason', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const io = captureIo();
  const code = await decisionSendMain(
    ['--invalidate', 'req_r1', '--reason', 'bad\treason', '--store', storePath, '--dry-run', '--json'],
    { env: {}, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 2);

  const server = createMcpServer({ env: {}, storePath });
  for (const [label, char] of BAD_CONTROL_CHARS) {
    const { payload } = await callTool(server, 1, 'invalidate_decision_card', {
      request_id: 'req_r1',
      reason: `bad${char}reason`,
      dry_run: true,
    });
    assert.equal(payload.ok, false, `MCP reason ${label}`);
    assert.equal(payload.code, 'INVALID_TOOL_ARGUMENTS', `MCP reason ${label}`);
  }
});

// ---------------------------------------------------------------------------
// P2-2: locked card markdown injection safety
// ---------------------------------------------------------------------------

test('P2-2 invalidated card escapes markdown in reason, superseded_by, subject_id and subject_revision', () => {
  const request = normalized({
    subject_id: 'pr:x#1 [subject](https://evil.example)',
    subject_revision: 'rev[revision](https://evil.example)',
  });
  const card = renderInvalidatedDecisionCard(request, {
    reason: 'bad [reason](https://evil.example) **bold** <https://evil.example>',
    superseded_by: 'req`bad` [sup](https://evil.example)',
    at: '2026-12-17T12:00:00.000Z',
  });
  const body = markdownText(card.body);
  assert.equal(interactiveNodes(card), false);
  assert.equal(body.includes('](https://evil.example)'), false);
  assert.equal(body.includes('<https://evil.example>'), false);
  assert.equal(body.includes('[reason](https://evil.example)'), false);
  assert.equal(body.includes('[sup](https://evil.example)'), false);
  assert.equal(body.includes('[subject](https://evil.example)'), false);
  assert.equal(body.includes('[revision](https://evil.example)'), false);
  assert.ok(body.includes('\\[reason\\]'), body);
});

test('P2-2 cancelled card escapes markdown in reason', () => {
  const card = renderCancelledDecisionCard(normalized(), {
    reason: 'withdraw [click](https://evil.example) ![img](https://evil.example/a.png)',
    at: '2026-12-17T12:00:00.000Z',
  });
  const body = markdownText(card.body);
  assert.equal(body.includes('](https://evil.example'), false);
  assert.equal(body.includes('![img]'), false);
  assert.ok(body.includes('\\[click\\]'), body);
});

test('P2-2 live decision card escapes subject_id / subject_revision markdown', () => {
  const card = renderDecisionCard(
    normalized({
      subject_id: 'pr:x#1 [s](https://evil.example)',
      subject_revision: 'rev[a](https://evil.example)',
    }),
  );
  const body = markdownText(card.body);
  assert.equal(body.includes('](https://evil.example)'), false);
  assert.ok(body.includes('\\[s\\]'), body);
});

// ---------------------------------------------------------------------------
// P2-3: exact lease boundary uses >=
// ---------------------------------------------------------------------------

test('P2-3 lease boundary at now - started_at === lease is stale everywhere', (t) => {
  const t0 = '2026-12-17T13:00:00.000Z';
  const leaseMs = 1_000;
  const store = new HitlRequestStore({
    filePath: path.join(tmpDir(t), 'requests.json'),
    now: () => new Date(t0),
    processingLeaseMs: leaseMs,
  });
  store.register(normalized(), { message_id: 'om_r1', chat_id: 'oc_chat_r1' });
  store.beginProcessing('req_r1', { choice_id: 'approve', started_at: t0 }, t0);
  const record = store.get('req_r1');
  assert.equal(
    store.isProcessingStale(record, '2026-12-17T13:00:00.999Z'),
    false,
  );
  assert.equal(
    store.isProcessingStale(record, '2026-12-17T13:00:01.000Z'),
    true,
  );
  assert.equal(
    store.isProcessingStale(record, '2026-12-17T13:00:01.001Z'),
    true,
  );

  // reclaimStaleProcessing agrees with isProcessingStale at the exact boundary.
  assert.deepEqual(store.reclaimStaleProcessing('2026-12-17T13:00:00.999Z'), []);
  store.beginProcessing('req_r1', { choice_id: 'approve' }, '2026-12-17T13:00:00.999Z');
  const fresh = store.get('req_r1');
  assert.equal(fresh.status, 'processing');
  // beginProcessing at the exact boundary reclaims and succeeds with a new lease.
  const takeover = store.beginProcessing(
    'req_r1',
    { choice_id: 'reject', started_at: '2026-12-17T13:00:01.000Z' },
    '2026-12-17T13:00:01.000Z',
  );
  assert.equal(takeover.ok, true);
  assert.equal(takeover.record.processing.choice_id, 'reject');
  assert.notEqual(
    takeover.record.processing.lease_id,
    fresh.processing.lease_id,
  );
});

// ---------------------------------------------------------------------------
// P2-4: atomic register + supersede in a single persist
// ---------------------------------------------------------------------------

test('P2-4 registerAndSupersede persists new record and superseded invalidations in one rename', (t) => {
  const file = path.join(tmpDir(t), 'requests.json');
  const store = new HitlRequestStore({
    filePath: file,
    now: () => new Date('2026-12-17T14:00:00.000Z'),
  });
  store.register(
    normalized({
      request_id: 'req_old',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_old', chat_id: 'oc_chat_r1' },
  );
  store.register(
    normalized({
      request_id: 'req_same',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev2',
    }),
    { message_id: 'om_same', chat_id: 'oc_chat_r1' },
  );

  const originalRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...args) => {
    renames += 1;
    return originalRename(...args);
  };
  let result;
  try {
    result = store.registerAndSupersede(
      normalized({
        request_id: 'req_new',
        subject_id: 'pr:acme/service#7',
        subject_revision: 'rev3',
      }),
      { message_id: 'om_new', chat_id: 'oc_chat_r1' },
      { now: '2026-12-17T14:00:01.000Z' },
    );
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(renames, 1);
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.record.status, 'pending');
  assert.deepEqual(
    result.superseded.map((entry) => entry.request_id).sort(),
    ['req_old', 'req_same'],
  );
  assert.equal(result.superseded[0].record.status, 'invalidated');
  assert.equal(result.superseded[0].message_id, 'om_old');

  const disk = JSON.parse(fs.readFileSync(file, 'utf8')).requests;
  assert.equal(disk.req_new.status, 'pending');
  assert.equal(disk.req_old.status, 'invalidated');
  assert.equal(disk.req_old.superseded_by, 'req_new');
  assert.equal(disk.req_same.status, 'invalidated');
  assert.equal(disk.req_same.superseded_by, 'req_new');
});

test('P2-4 sendDecisionRequest uses a single atomic store persist when superseding', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const now = () => '2026-12-17T14:00:01.000Z';
  const store = new HitlRequestStore({ filePath: storePath, now });
  store.register(
    normalized({
      request_id: 'req_old',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'rev1',
    }),
    { message_id: 'om_old', chat_id: 'oc_chat_r1' },
  );
  const patched = [];
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_new' } }),
        patch: async (args) => {
          patched.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const originalRename = fs.renameSync;
  let renames = 0;
  fs.renameSync = (...args) => {
    renames += 1;
    return originalRename(...args);
  };
  let result;
  try {
    result = await sendDecisionRequest({
      client,
      request: normalized({
        request_id: 'req_new',
        subject_id: 'pr:acme/service#7',
        subject_revision: 'rev2',
      }),
      chatId: 'oc_chat_r1',
      storePath,
      now,
    });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(result.ok, true);
  assert.deepEqual(result.superseded_request_ids, ['req_old']);
  assert.equal(renames, 1);
  assert.equal(patched.length, 1);
  const disk = JSON.parse(fs.readFileSync(storePath, 'utf8')).requests;
  assert.equal(disk.req_new.status, 'pending');
  assert.equal(disk.req_old.status, 'invalidated');
});

// ---------------------------------------------------------------------------
// P2-5: MCP send_decision_card returns superseded_request_ids
// ---------------------------------------------------------------------------

test('P2-5 MCP send_decision_card returns superseded_request_ids from sendDecisionRequest', async (t) => {
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'store.json');
  const store = new HitlRequestStore({ filePath: storePath });
  store.register(
    normalized({
      request_id: 'req_old_pr',
      source_bot: 'pr-reviewer',
      subject_id: 'pr:acme/service#7',
      subject_revision: 'abcdef1234567890',
    }),
    { message_id: 'om_old_pr', chat_id: 'oc_chat_r1' },
  );
  const patched = [];
  const client = {
    im: {
      message: {
        create: async () => ({ code: 0, data: { message_id: 'om_new_pr' } }),
        patch: async (args) => {
          patched.push(args);
          return { code: 0 };
        },
      },
    },
  };
  const server = createMcpServer({
    env: { LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret_test' },
    client,
    storePath,
  });
  const { payload } = await callTool(server, 1, 'send_decision_card', {
    template: 'pr-review',
    input: {
      request_id: 'req_new_pr',
      source_bot: 'pr-reviewer',
      pr: {
        repo: 'acme/service',
        number: 7,
        title: 'Updated revision',
        url: 'https://github.com/acme/service/pull/7',
        head_sha: 'fedcba0987654321',
      },
      verdict_summary: 'LGTM',
      ci_status: { state: 'passed', summary: 'ok' },
    },
    chat_id: 'oc_chat_r1',
  });
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.superseded_request_ids, ['req_old_pr']);
  assert.equal(patched.length, 1);
  assert.equal(patched[0].path.message_id, 'om_old_pr');

  // With a subject but no older revision, the empty array is preserved.
  const { payload: second } = await callTool(server, 2, 'send_decision_card', {
    input: {
      request_id: 'req_raw_new',
      source_bot: 'router',
      kind: 'approval',
      title: 'Subject without old revision',
      summary: 'hello',
      subject_id: 'pr:acme/service#99',
      subject_revision: 'rev1',
    },
    chat_id: 'oc_chat_r1',
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.superseded_request_ids, []);

  // Legacy raw requests without subject fields keep the previous result shape.
  const { payload: legacy } = await callTool(server, 3, 'send_decision_card', {
    input: approval({ request_id: 'req_raw_plain' }),
    chat_id: 'oc_chat_r1',
  });
  assert.equal(legacy.ok, true);
  assert.equal('superseded_request_ids' in legacy, false);
});

// Reference constant to ensure the exported default matches documented behavior.
test('processing lease default remains 120000ms', () => {
  assert.equal(DEFAULT_PROCESSING_LEASE_MS, 120_000);
});
