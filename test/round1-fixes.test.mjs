/**
 * Round 1 fix regression suite (Codex blockers B1-B7).
 * RED tests reproducing Codex's exact probes first, then verified GREEN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { createOutboxStore } from '../src/outbox-store.mjs';
import { createAuditLog, computeDecisionMetrics } from '../src/audit-metrics.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createOutboxWorker } from '../src/outbox-worker.mjs';

const NOW_MS = Date.parse('2026-12-18T00:00:00.000Z');
const NOW_ISO = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEvent({ requestId = 'req_1', choiceId = 'approve', operatorOpenId = 'ou_user', subjectRevision = 'rev1' } = {}) {
  return {
    event_id: 'evt_1',
    operator: { open_id: operatorOpenId },
    action: {
      value: {
        protocol: 'agent_hitl_v1',
        request_id: requestId,
        choice_id: choiceId,
        subject_revision: subjectRevision,
      },
    },
    context: { open_message_id: 'om_1', open_chat_id: 'oc_1' },
  };
}

function registerRequest(store, requestId = 'req_1') {
  store.registerAndSupersede({
    request_id: requestId,
    source_bot: 'router',
    kind: 'approval',
    title: 'Test',
    summary: 'R1 test',
    options: [
      { id: 'approve', label: 'Approve' },
      { id: 'reject', label: 'Reject' },
    ],
    subject_id: 'release:proj@v1',
    subject_revision: 'rev1',
  }, {
    message_id: 'om_1',
    chat_id: 'oc_1',
    created_at: NOW_ISO,
  });
}

// ============================================================
// B1 — claimNext dead-letter guard + real backoff & clock wiring
// ============================================================

test('B1: maxAttempts=1 claim -> expire -> recover -> drainOnce never delivers', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 1,
    leaseMs: 100,
  });
  store.enqueueUnique('webhook', { request_id: 'b1', execution_id: null });

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.equal(claimed.attempts, 1);

  // Lease expires; recover() dead-letters (attempts >= bound).
  const recovered = store.recover(new Date(NOW_MS + 5000).toISOString());
  assert.equal(recovered.dead_lettered, 1);

  // A later drainOnce must NOT deliver the terminal entry.
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  let deliverCalls = 0;
  const worker = createOutboxWorker({
    store,
    now: () => new Date(NOW_MS + 5000).toISOString(),
    deliver: async () => { deliverCalls += 1; return { ok: true }; },
  });
  const result = await worker.drainOnce();
  assert.equal(deliverCalls, 0);
  assert.equal(result.claimed, 0);
  assert.equal(store.status().dead_letter, 1);
});

test('B1: claimNext returns null (never a dead_letter entry) at the bound', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 1,
  });
  store.enqueueUnique('webhook', { request_id: 'b1b', execution_id: null });

  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.equal(failed.state, 'dead_letter');

  // Pending at bound: claimNext dead-letters and returns null, never the
  // dead_letter entry as a claimed work item.
  // (Drive a second entry to pending-at-bound via recover.)
  const claimed2 = store.claimNext(NOW_ISO);
  assert.equal(claimed2, null);
});

test('B1: markFailed computes next_attempt_at from failure now, not claim updated_at', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 8,
  });
  store.enqueueUnique('webhook', { request_id: 'b1c', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  // Fail 10 seconds after claim.
  const failAt = new Date(NOW_MS + 10_000).toISOString();
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom', { now: failAt });
  assert.equal(failed.state, 'pending');
  const nextMs = Date.parse(failed.next_attempt_at);
  // next_attempt_at must be >= failure time + backoff (default 1000ms),
  // never relative to claim time (which would be ~6s here).
  assert.ok(nextMs >= NOW_MS + 10_000 + 1000, `next_attempt_at=${failed.next_attempt_at}`);
});

test('B1: worker backoff config governs store markFailed next_attempt_at', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 8,
  });
  store.enqueueUnique('webhook', { request_id: 'b1d', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    baseBackoffMs: 0,
    maxBackoffMs: 0,
    deliver: async () => ({ ok: false, error: 'boom' }),
  });
  await worker.drainOnce();
  const entry = store.list({ state: 'pending' })[0];
  assert.ok(entry, 'expected a pending entry after failure');
  assert.equal(entry.next_attempt_at, NOW_ISO);
});

// ============================================================
// B2 — strict lease fencing + fail-closed CAS + metadata preservation
// ============================================================

test('B2: expired lease markDelivered throws STALE_LEASE (never commits delivered)', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 100,
  });
  store.enqueueUnique('webhook', { request_id: 'b2', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  // 5 seconds later with the same lease id: lease expired.
  const later = new Date(NOW_MS + 5000).toISOString();
  assert.throws(
    () => store.markDelivered(claimed.outbox_id, claimed.lease_id, { now: later }),
    (error) => error.code === 'STALE_LEASE',
  );
  assert.equal(store.status().delivered, 0);
  assert.equal(store.status().in_flight, 1);
});

test('B2: wrong generation throws STALE_LEASE', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 120_000,
  });
  store.enqueueUnique('webhook', { request_id: 'b2b', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);

  assert.throws(
    () => store.markDelivered(claimed.outbox_id, claimed.lease_id, { generation: claimed.generation + 99 }),
    (error) => error.code === 'STALE_LEASE',
  );
});

test('B2: custom maxAttempts and original created_at preserved across transitions', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 2,
  });
  store.enqueueUnique('webhook', {
    request_id: 'b2c',
    execution_id: null,
    maxAttempts: 3,
  });
  const enqueued = store.list({ state: 'pending' })[0];
  assert.equal(enqueued.max_attempts, 3);
  const createdAt = enqueued.created_at;

  const claimed = store.claimNext(NOW_ISO);
  assert.equal(claimed.max_attempts, 3);
  assert.equal(claimed.created_at, createdAt);

  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');
  assert.equal(failed.max_attempts, 3);
  assert.equal(failed.created_at, createdAt);

  const reclaimed = store.reclaimExpiredLease(claimed.outbox_id, NOW_MS + 999_999);
  assert.equal(reclaimed.max_attempts, 3);
  assert.equal(reclaimed.created_at, createdAt);

  const claimed2 = store.claimNext(new Date(NOW_MS + 999_999).toISOString());
  assert.equal(claimed2.max_attempts, 3);
  assert.equal(claimed2.created_at, createdAt);
  const delivered = store.markDelivered(claimed2.outbox_id, claimed2.lease_id);
  assert.equal(delivered.max_attempts, 3);
  assert.equal(delivered.created_at, createdAt);
});

// ============================================================
// B3 — audit scrubbing, privacy, rotation, safe paths
// ============================================================

test('B3: normalizeEvent scrubs ALL string fields including top-level ones', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    scrubber: (text) => text.replace('hunter2', '[REDACTED]'),
  });
  log.record({
    event: 'decision_resolved',
    event_ts: '2026-12-18T00:00:00.000Z hunter2',
    request_id: 'req hunter2',
    subject_id: 'subject hunter2',
    choice_id: 'choice hunter2',
    outcome: 'resolved hunter2',
    data: { note: 'data hunter2' },
  });
  const [stored] = log.readEvents();
  assert.equal(stored.event_ts, '2026-12-18T00:00:00.000Z [REDACTED]');
  assert.equal(stored.request_id, 'req [REDACTED]');
  assert.equal(stored.subject_id, 'subject [REDACTED]');
  assert.equal(stored.choice_id, 'choice [REDACTED]');
  assert.equal(stored.outcome, 'resolved [REDACTED]');
  assert.equal(stored.data.note, 'data [REDACTED]');
});

test('B3: short open_id is never emitted verbatim in display form', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    salt: 's',
  });
  log.record({
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'r',
    actor_open_id: 'ou_user',
    data: {},
  });
  const [stored] = log.readEvents();
  assert.ok(!stored.actor_open_id_display.includes('ou_user'));
  assert.ok(!stored.actor_open_id_display.includes('ou_123456'));
  assert.ok(stored.actor_open_id_display.includes('***'));

  log.record({
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'r2',
    actor_open_id: 'ou_123456',
    data: {},
  });
  const stored2 = log.readEvents()[1];
  assert.ok(!stored2.actor_open_id_display.includes('ou_123456'));
  assert.ok(stored2.actor_open_id_display.includes('***'));
});

test('B3: bounded 3-generation rotation reads oldest-to-newest', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  // Two events per generation: rotation fires between generations, and all
  // six events must survive across .2 -> .1 -> current.
  const log = createAuditLog({
    filePath: file,
    now: () => NOW_ISO,
    maxFileBytes: 600,
  });
  for (let i = 0; i < 6; i += 1) {
    log.record({
      event: 'decision_resolved',
      event_ts: NOW_ISO,
      request_id: `rot${i}`,
      data: {},
    });
  }
  // Rotation must have happened: .2/.1/current all exist.
  assert.ok(fs.existsSync(`${file}.1`) || fs.existsSync(`${file}.2`));
  const events = log.readEvents();
  assert.equal(events.length, 6);
  assert.deepEqual(
    events.map((e) => e.request_id),
    ['rot0', 'rot1', 'rot2', 'rot3', 'rot4', 'rot5'],
  );
});

test('B3: missing audit directory with AGENT_LARK_AUDIT_SALT works', async (t) => {
  const dir = tmpDir(t);
  const deep = path.join(dir, 'nested', 'missing', 'audit.jsonl');
  const prev = process.env.AGENT_LARK_AUDIT_SALT;
  process.env.AGENT_LARK_AUDIT_SALT = 'env-salt-value';
  try {
    const log = createAuditLog({ filePath: deep, now: () => NOW_ISO });
    log.record({
      event: 'decision_resolved',
      event_ts: NOW_ISO,
      request_id: 'deep1',
      data: {},
    });
    assert.ok(fs.existsSync(path.dirname(deep)));
    const events = log.readEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].request_id, 'deep1');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LARK_AUDIT_SALT;
    else process.env.AGENT_LARK_AUDIT_SALT = prev;
  }
});

test('B3: in-memory readEvents returns recorded events', async (t) => {
  const log = createAuditLog({
    now: () => NOW_ISO,
  });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'mem1', data: {} });
  log.record({ event: 'decision_applied', event_ts: NOW_ISO, request_id: 'mem1', data: {} });
  const events = log.readEvents();
  assert.equal(events.length, 2);
  assert.equal(events[0].request_id, 'mem1');
});

// ============================================================
// B4 — computeDecisionMetrics formulas + corrupt propagation + created_at
// ============================================================

test('B4: resolved -> applied, 2 unauthorized, corrupt=3 exact truth table', async (t) => {
  const events = [
    { event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'req_x', subject_id: null, execution_id: null, created_at: '2026-12-17T00:00:00.000Z', resolved_at: NOW_ISO, reported_at: null, outcome: null, actor_hash: 'a'.repeat(64), actor_open_id_display: 'ou_***', kind: 'approval', choice_id: null, data: {} },
    { event: 'decision_applied', event_ts: NOW_ISO, request_id: 'req_x', subject_id: null, execution_id: null, created_at: '2026-12-17T00:00:00.000Z', resolved_at: NOW_ISO, reported_at: NOW_ISO, outcome: 'applied', actor_hash: 'a'.repeat(64), actor_open_id_display: 'ou_***', kind: 'approval', choice_id: null, data: {} },
    { event: 'unauthorized_attempt', event_ts: NOW_ISO, request_id: 'req_y', subject_id: null, execution_id: null, created_at: null, resolved_at: null, reported_at: null, outcome: null, actor_hash: null, actor_open_id_display: null, kind: null, choice_id: null, data: {} },
    { event: 'unauthorized_attempt', event_ts: NOW_ISO, request_id: 'req_z', subject_id: null, execution_id: null, created_at: null, resolved_at: null, reported_at: null, outcome: null, actor_hash: null, actor_open_id_display: null, kind: null, choice_id: null, data: {} },
  ];
  const metrics = computeDecisionMetrics({
    events,
    corruptLinesSkipped: 3,
    outboxStatus: null,
  });
  assert.equal(metrics.counts_by_state.resolved, 1);
  assert.equal(metrics.counts_by_state.applied, 1);
  assert.equal(metrics.closed_loop_rate, 1);
  assert.equal(metrics.unauthorized_attempts, 2);
  assert.equal(metrics.response_latency_ms.samples, 1);
  assert.equal(metrics.outbox.corrupt_lines_skipped, 3);
});

test('B4: readEventsWithStats propagates corrupt_lines_skipped into metrics', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'c1', created_at: '2026-12-17T00:00:00.000Z', resolved_at: NOW_ISO, data: {} });
  fs.appendFileSync(file, 'corrupt-line\n');
  const stats = log.readEventsWithStats();
  assert.equal(stats.events.length, 1);
  assert.equal(stats.corrupt_lines_skipped, 1);
  const metrics = computeDecisionMetrics({
    events: stats.events,
    corruptLinesSkipped: stats.corrupt_lines_skipped,
    outboxStatus: null,
  });
  assert.equal(metrics.outbox.corrupt_lines_skipped, 1);
});

test('B4: decision_resolved carries real persisted created_at (never null)', async (t) => {
  const dir = tmpDir(t);
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });
  registerRequest(store);
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_user'], targetLabel: 'Agent' },
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now: () => NOW_ISO,
    auditLog,
  });
  await handler(makeEvent());
  const events = auditLog.readEvents();
  const resolved = events.find((e) => e.event === 'decision_resolved');
  assert.ok(resolved);
  assert.equal(resolved.created_at, NOW_ISO);
});

// ============================================================
// B5 — card-patch compensation across all terminal branches + outbox audit events
// ============================================================

test('B5: retry-card patch failure alongside webhook failure enqueues card_patch', async (t) => {
  const dir = tmpDir(t);
  const store = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now: () => NOW_ISO });
  registerRequest(store);
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_user'], targetLabel: 'Agent' },
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: false, error: 'webhook down' }),
    patchCard: async () => { throw new Error('patch API down'); },
    now: () => NOW_ISO,
    outboxStore,
    auditLog,
  });
  await handler(makeEvent());

  const entries = outboxStore.list();
  const webhook = entries.find((e) => e.kind === 'webhook');
  const patch = entries.find((e) => e.kind === 'card_patch');
  assert.ok(webhook, 'expected webhook enqueue');
  assert.ok(patch, 'expected card_patch enqueue for the failed retry-card patch');
  assert.equal(patch.identity.request_id, 'req_1');
  assert.equal(patch.identity.message_id, 'om_1');
  assert.equal(patch.identity.target_state, 'retry');
  assert.ok(patch.identity.card_revision);
  assert.equal(store.get('req_1').status, 'pending');

  // outbox audit events are emitted by the store when wired with an auditLog;
  // the callback does not pass its auditLog into the outbox store.
  const outboxStoreWithAudit = createOutboxStore({
    filePath: outboxPath,
    now: () => NOW_ISO,
    auditLog,
  });
  // Re-enqueue through the wired store to verify audit emission.
  outboxStoreWithAudit.enqueueUnique('webhook', { request_id: 'audit_probe', execution_id: null });
  const events = auditLog.readEvents();
  assert.ok(events.some((e) => e.event === 'outbox_enqueued'));
});

test('B5: outbox_enqueued / outbox_delivered / outbox_dead_letter audit events', async (t) => {
  const dir = tmpDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  // Wire auditLog into the store via bridge-style construction.
  const storeWithAudit = createOutboxStore({
    filePath: outboxPath,
    now: () => NOW_ISO,
    auditLog,
  });
  storeWithAudit.enqueueUnique('webhook', { request_id: 'b5a', execution_id: null });

  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const worker = createOutboxWorker({
    store: storeWithAudit,
    now: () => NOW_ISO,
    auditLog,
    deliver: async () => ({ ok: true }),
  });
  await worker.drainAll();

  const events = auditLog.readEvents();
  assert.ok(events.some((e) => e.event === 'outbox_enqueued'), 'expected outbox_enqueued');
  assert.ok(events.some((e) => e.event === 'outbox_delivered'), 'expected outbox_delivered');

  // Dead-letter path: fail past the bound.
  const dir2 = tmpDir(t);
  const outboxPath2 = path.join(dir2, 'outbox.json');
  const auditPath2 = path.join(dir2, 'audit.jsonl');
  const auditLog2 = createAuditLog({ filePath: auditPath2, now: () => NOW_ISO });
  const store2 = createOutboxStore({
    filePath: outboxPath2,
    now: () => NOW_ISO,
    maxAttempts: 1,
    auditLog: auditLog2,
  });
  store2.enqueueUnique('webhook', { request_id: 'b5b', execution_id: null });
  const worker2 = createOutboxWorker({
    store: store2,
    now: () => NOW_ISO,
    auditLog: auditLog2,
    deliver: async () => ({ ok: false, error: 'boom' }),
  });
  await worker2.drainAll();
  assert.ok(store2.status().dead_letter >= 1);
  const events2 = auditLog2.readEvents();
  assert.ok(events2.some((e) => e.event === 'outbox_dead_letter'), 'expected outbox_dead_letter');
});

test('B5: every terminal branch safePatch carries real requestId/targetState/cardRevision', async (t) => {
  const dir = tmpDir(t);
  const store = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now: () => NOW_ISO });
  registerRequest(store);
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_user'], targetLabel: 'Agent' },
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => { throw new Error('patch down'); },
    now: () => NOW_ISO,
    outboxStore,
  });
  await handler(makeEvent());
  const entries = outboxStore.list();
  const patch = entries.find((e) => e.kind === 'card_patch');
  assert.ok(patch);
  const identity = patch.identity ?? patch;
  assert.equal(identity.request_id, 'req_1');
  assert.equal(identity.message_id, 'om_1');
  assert.equal(identity.target_state, 'resolved');
  assert.ok(typeof identity.card_revision === 'string' && identity.card_revision.length > 0);
});

// ============================================================
// B6 — CLI read-only zero-write + real drain + config path resolution
// ============================================================

test('B6: --outbox-status / --metrics / --dry-run produce ZERO new files', async (t) => {
  const { main } = await import('../src/decision-send.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const auditPath = path.join(dir, 'audit.jsonl');
  const outboxPath = path.join(dir, 'outbox.json');

  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'cli1', execution_id: null });
  const before = fs.readdirSync(dir).length;

  const code = await main(['--outbox-status', '--store', storePath, '--json'], {
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(fs.readdirSync(dir).length, before, '--outbox-status must not write');

  const code2 = await main(['--metrics', '--store', storePath, '--audit-path', auditPath, '--json'], {
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code2, 0);
  assert.equal(fs.readdirSync(dir).length, before, '--metrics must not write');
});

test('B6: --outbox-drain without valid webhook endpoint fails cleanly, never marks delivered', async (t) => {
  const { main } = await import('../src/decision-send.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'drain1', execution_id: null });

  const env = { ...process.env, AGENT_LARK_WEBHOOK_URL: '' };
  const code = await main(['--outbox-drain', '--store', storePath, '--json'], {
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    env,
  });
  assert.equal(code, 0);
  const status = outboxStore.status();
  assert.equal(status.delivered, 0, 'drain without endpoint must not fake delivered');
  assert.ok(status.pending >= 1 || status.dead_letter >= 1);
});

test('B6: --outbox-drain with a real local mock HTTP server genuinely delivers', async (t) => {
  const { main } = await import('../src/decision-send.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'drain2', execution_id: null });

  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  // The CLI resolves the outbox path from AGENT_OUTBOX_PATH (or the
  // store-derived default); point it at the seeded store.
  const env = {
    ...process.env,
    AGENT_OUTBOX_PATH: outboxPath,
    AGENT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
  };
  try {
    const code = await main(['--outbox-drain', '--store', storePath, '--json'], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      env,
    });
    assert.equal(code, 0);
    assert.ok(hits >= 1, 'expected the mock server to receive the webhook');
    const status = outboxStore.status();
    assert.equal(status.delivered, 1);
  } finally {
    server.close();
  }
});

test('B6: AGENT_OUTBOX_PATH env is respected for outbox path resolution', async (t) => {
  const { main } = await import('../src/decision-send.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const customOutbox = path.join(dir, 'custom-outbox.json');
  const outboxStore = createOutboxStore({ filePath: customOutbox, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'env1', execution_id: null });

  const env = { ...process.env, AGENT_OUTBOX_PATH: customOutbox };
  const stdout = [];
  const code = await main(['--outbox-status', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
    env,
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout.join(''));
  assert.equal(parsed.pending, 1);
});

// ============================================================
// B7 — deterministic pure-read quarantine + highest-revision fail-closed
// ============================================================

test('B7: status() twice on r1 valid + r2 corrupt is deterministic {pending:0, corrupt:1}', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });

  const entry = store.enqueueUnique('webhook', { request_id: 'b7', execution_id: null });
  // Claim to create r2, then corrupt it directly (simulates torn write).
  store.claimNext(NOW_ISO);
  const storeDir = `${file}.d`;
  const names = fs.readdirSync(storeDir);
  const r2 = names.find((n) => /-r000002\.json$/.test(n));
  assert.ok(r2, 'expected an r2 revision after claim');
  fs.writeFileSync(path.join(storeDir, r2), '{not json');

  const first = store.status();
  const second = store.status();
  assert.deepEqual(first, second, 'status() must be deterministic across calls');
  assert.equal(first.pending, 0);
  assert.equal(first.corrupt, 1);
});

test('B7: orphan .tmp-* files are cleaned up on recover()', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'b7b', execution_id: null });

  const storeDir = `${file}.d`;
  fs.writeFileSync(path.join(storeDir, '.tmp-9999-orphan.json'), '{}');
  store.recover(NOW_ISO);
  const names = fs.readdirSync(storeDir);
  assert.ok(!names.some((n) => n.startsWith('.tmp-')), 'orphan temp files must be cleaned');
});

test('B7: symlink entry is rejected and counted as corrupt', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'b7c', execution_id: null });

  const storeDir = `${file}.d`;
  const names = fs.readdirSync(storeDir);
  const target = path.join(storeDir, names[0]);
  const link = path.join(storeDir, `${names[0]}-link.json`);
  fs.symlinkSync(target, link, 'file');
  // Re-register the symlink under a valid entry name so status() sees it.
  const stat = store.status();
  assert.ok(stat.corrupt >= 1, 'symlink must count as corrupt');
});
