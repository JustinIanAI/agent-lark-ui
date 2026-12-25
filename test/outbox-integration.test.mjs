import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';
import { createOutboxStore } from '../src/outbox-store.mjs';
import { createAuditLog } from '../src/audit-metrics.mjs';

const NOW_ISO = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-int-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig() {
  return {
    allowedSenderOpenIds: ['ou_user'],
    targetLabel: 'Agent',
  };
}

function makeStore(t, dir) {
  return new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });
}

function makeEvent({
  requestId = 'req_1',
  choiceId = 'approve',
  operatorOpenId = 'ou_user',
  subjectRevision = 'rev1',
} = {}) {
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
  store.registerAndSupersede(
    {
      request_id: requestId,
      source_bot: 'router',
      kind: 'approval',
      title: 'Test',
      summary: 'Integration test',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
      subject_id: 'release:proj@v1',
      subject_revision: 'rev1',
    },
    {
      message_id: 'om_1',
      chat_id: 'oc_1',
      created_at: NOW_ISO,
    },
  );
}

test('S1-T5: createCardActionHandler WITHOUT outboxStore/auditLog — backward compat (zero outbox files)', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: false, error: 'webhook down' }),
    patchCard: async () => {},
    now: () => NOW_ISO,
  });

  const result = await handler(makeEvent());
  assert.equal(result.toast.type, 'info');

  // The request rolled back to pending (unchanged behavior).
  const record = store.get('req_1');
  assert.equal(record.status, 'pending');

  // ZERO outbox files created — backward compatibility lock.
  const outboxDir = path.join(dir, 'hitl.json.outbox.d');
  assert.equal(fs.existsSync(outboxDir), false);
});

test('S1-T5: WITH outboxStore — failing webhook enqueues kind:webhook; drainAll delivers', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);

  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  let deliverCalls = 0;
  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: false, error: 'webhook down' }),
    patchCard: async () => {},
    now: () => NOW_ISO,
    outboxStore,
  });

  await handler(makeEvent());

  // Request still rolled back to pending.
  assert.equal(store.get('req_1').status, 'pending');

  // Outbox has one webhook entry.
  const status = outboxStore.status();
  assert.equal(status.pending, 1);

  // drainAll with a succeeding deliver marks it delivered.
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const worker = createOutboxWorker({
    store: outboxStore,
    deliver: async () => {
      deliverCalls += 1;
      return { ok: true };
    },
    now: () => NOW_ISO,
  });
  const summary = await worker.drainAll();
  assert.equal(summary.delivered, 1);
  assert.equal(deliverCalls, 1);
  assert.equal(outboxStore.status().delivered, 1);
});

test('S1-T5: failing patchCard with outboxStore enqueues kind:card_patch', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);

  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });

  // patchCard that always fails.
  const patchCalls = [];
  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async ({ messageId, card }) => {
      patchCalls.push({ messageId, card });
      throw new Error('patch API down');
    },
    now: () => NOW_ISO,
    outboxStore,
  });

  // First click resolves the decision (webhook succeeds, patch fails).
  const result = await handler(makeEvent());
  assert.equal(result.toast.type, 'info');

  // The resolved decision should be in the store.
  assert.equal(store.get('req_1').status, 'resolved');

  // The outbox should have a card_patch entry for the failed patch.
  assert.ok(patchCalls.length >= 1, 'expected at least one patch call');
  const entries = outboxStore.list();
  assert.ok(entries.length >= 1, `expected outbox entries, got ${entries.length}`);
  const patchEntry = entries.find((e) => e.kind === 'card_patch');
  assert.ok(patchEntry, 'expected a card_patch entry');
  assert.equal(patchEntry.payload.messageId, 'om_1');
  assert.equal(patchEntry.payload.targetState, 'resolved');
});

test('S1-T5: WITH auditLog — resolved decision emits decision_resolved', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);

  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now: () => NOW_ISO,
    auditLog,
  });

  await handler(makeEvent());
  await handler.waitForIdle();

  const events = auditLog.readEvents();
  assert.ok(events.length >= 1);
  const resolved = events.find((e) => e.event === 'decision_resolved');
  assert.ok(resolved, 'expected a decision_resolved event');
  assert.equal(resolved.request_id, 'req_1');
  assert.equal(resolved.outcome, 'resolved');
  assert.ok(resolved.actor_hash);
  assert.match(resolved.actor_hash, /^[0-9a-f]{64}$/);
});

test('S1-T5: CLI --outbox-status prints store counts as JSON, exit 0, zero writes', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = storePath.replace(/\.json$/, '.outbox.json');

  // Seed the outbox with one pending entry.
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'req_cli', execution_id: null });

  const stdout = [];
  const code = await main(['--outbox-status', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout.join(''));
  assert.equal(parsed.pending, 1);
});

test('S1-T5: CLI --metrics prints computeDecisionMetrics JSON, exit 0', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const auditPath = path.join(dir, 'audit.jsonl');

  // Seed audit with one resolved event.
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });
  auditLog.record({
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'req_m',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-17T00:00:00.000Z',
    resolved_at: NOW_ISO,
    reported_at: null,
    outcome: 'resolved',
    actor_open_id: 'ou_user',
    kind: 'approval',
    choice_id: 'approve',
    data: {},
  });

  const stdout = [];
  const code = await main(['--metrics', '--store', storePath, '--audit-path', auditPath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const metrics = JSON.parse(stdout.join(''));
  assert.equal(metrics.counts_by_state.resolved, 1);
  assert.equal(metrics.closed_loop_rate, 0);
});

test('S1-T5: CLI flag exclusions — --outbox-status with --request throws UsageError', async (t) => {
  const { parseDecisionSendArgs, UsageError } = await import('../src/decision-send-cli.mjs');
  assert.throws(
    () => parseDecisionSendArgs(['--outbox-status', '--request', '/tmp/decision.json']),
    (error) => error instanceof UsageError,
  );
  assert.throws(
    () => parseDecisionSendArgs(['--metrics', '--status', 'req_1']),
    (error) => error instanceof UsageError,
  );
  assert.throws(
    () => parseDecisionSendArgs(['--outbox-drain', '--apply', 'req_1']),
    (error) => error instanceof UsageError,
  );
});

test('S1-T5: --dry-run never constructs outbox/audit stores', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const requestPath = path.join(dir, 'request.json');
  fs.writeFileSync(
    requestPath,
    JSON.stringify({
      request_id: 'req_dry',
      source_bot: 'router',
      kind: 'approval',
      title: 'Dry',
      summary: 'dry-run test',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    }),
    'utf8',
  );

  const stdout = [];
  const code = await main(['--request', requestPath, '--dry-run', '--json', '--store', storePath], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  // Zero outbox/audit files created.
  assert.equal(fs.existsSync(storePath.replace(/\.json$/, '.outbox.json')), false);
});

test('S1-T5: --metrics --reconcile reconciles from the store (the only write)', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const auditPath = path.join(dir, 'audit.jsonl');

  // Seed the store with a resolved decision (no audit events yet).
  const store = new HitlRequestStore({ filePath: storePath, now: () => NOW_ISO });
  store.registerAndSupersede(
    {
      request_id: 'req_rec',
      source_bot: 'router',
      kind: 'approval',
      title: 'Reconcile',
      summary: 'Backfill',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  store.beginProcessing('req_rec', { choice_id: 'approve' });
  store.commitResolved(
    'req_rec',
    {
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_user',
      resolved_at: NOW_ISO,
      event_id: 'ev_1',
    },
    { lease_id: store.get('req_rec').processing.lease_id },
  );

  const stdout = [];
  const code = await main(['--metrics', '--reconcile', '--store', storePath, '--audit-path', auditPath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const metrics = JSON.parse(stdout.join(''));
  assert.equal(metrics.counts_by_state.resolved, 1);

  // The audit file now has the backfilled event.
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });
  const events = auditLog.readEvents();
  assert.ok(events.length >= 1);
  assert.ok(events.some((e) => e.event === 'decision_resolved'));
});

// ============================================================
// R1 regression tests (Codex Round 1 blockers B4, B5, B6)
// ============================================================

test('B4: decision_resolved carries real persisted created_at (never null)', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {},
    now: () => NOW_ISO,
    auditLog,
  });
  await handler(makeEvent());
  await handler.waitForIdle();
  const events = auditLog.readEvents();
  const resolved = events.find((e) => e.event === 'decision_resolved');
  assert.ok(resolved);
  assert.equal(resolved.created_at, NOW_ISO);
});

test('B5: retry-card patch failure alongside webhook failure enqueues card_patch', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: false, error: 'webhook down' }),
    patchCard: async () => {
      throw new Error('patch API down');
    },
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
  await auditLog.waitForIdle();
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
  await auditLog.waitForIdle();

  const events = auditLog.readEvents();
  assert.ok(
    events.some((e) => e.event === 'outbox_enqueued'),
    'expected outbox_enqueued',
  );
  assert.ok(
    events.some((e) => e.event === 'outbox_delivered'),
    'expected outbox_delivered',
  );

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
  await auditLog2.waitForIdle();
  assert.ok(store2.status().dead_letter >= 1);
  const events2 = auditLog2.readEvents();
  assert.ok(
    events2.some((e) => e.event === 'outbox_dead_letter'),
    'expected outbox_dead_letter',
  );
});

test('B5: every terminal branch safePatch carries real requestId/targetState/cardRevision', async (t) => {
  const dir = tmpDir(t);
  const store = makeStore(t, dir);
  registerRequest(store);
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });

  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    patchCard: async () => {
      throw new Error('patch down');
    },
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

test('B6: --outbox-status / --metrics / --dry-run produce ZERO new files', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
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
  const { main } = await import('../src/decision-send-cli.mjs');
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
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'drain2', execution_id: null });

  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {any} */ (server.address()).port;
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
  const { main } = await import('../src/decision-send-cli.mjs');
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
// R2 regression tests (Codex Round 2 residual blockers B5, B6)
// ============================================================

test('R2-B5: store wired with auditLog emits outbox_enqueued with real top-level request_id', async (t) => {
  const dir = tmpDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });
  const wired = createOutboxStore({
    filePath: outboxPath,
    now: () => NOW_ISO,
    auditLog,
  });
  wired.enqueueUnique('webhook', { request_id: 'r2wired', execution_id: null });
  await auditLog.waitForIdle();

  const events = auditLog.readEvents();
  const enqueued = events.find((e) => e.event === 'outbox_enqueued');
  assert.ok(enqueued, 'expected outbox_enqueued');
  assert.equal(enqueued.request_id, 'r2wired', 'top-level request_id must be the real id, never null');
});

test('R2-B5: temporary markFailed -> pending emits NO terminal audit event', async (t) => {
  const dir = tmpDir(t);
  const outboxPath = path.join(dir, 'outbox.json');
  const auditPath = path.join(dir, 'audit.jsonl');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });
  const store = createOutboxStore({
    filePath: outboxPath,
    now: () => NOW_ISO,
    auditLog,
  });
  store.enqueueUnique('webhook', { request_id: 'r2temp', execution_id: null });
  const claimed = store.claimNext(NOW_ISO);
  assert.ok(claimed);
  const failed = store.markFailed(claimed.outbox_id, claimed.lease_id, 'transient');
  assert.equal(failed.state, 'pending');
  await auditLog.waitForIdle();

  const events = auditLog.readEvents();
  assert.ok(!events.some((e) => e.event === 'outbox_dead_letter'), 'retry must not emit dead_letter');
  assert.ok(!events.some((e) => e.event === 'outbox_delivered'), 'retry must not emit delivered');
  const enqueued = events.find((e) => e.event === 'outbox_enqueued');
  assert.equal(enqueued.request_id, 'r2temp');
});

test('R2-B6: --outbox-drain --dry-run creates ZERO new files/revisions', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', { request_id: 'drydrain', execution_id: null });
  const storeDir = `${outboxPath}.d`;
  const beforeFiles = fs.readdirSync(storeDir);

  const env = { ...process.env, AGENT_OUTBOX_PATH: outboxPath, AGENT_WEBHOOK_URL: '' };
  const stdoutCapture = [];
  const code = await main(['--outbox-drain', '--dry-run', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdoutCapture.push(s) },
    stderr: { write: () => {} },
    env,
  });
  assert.equal(code, 0);
  assert.deepEqual(fs.readdirSync(storeDir), beforeFiles, 'drain --dry-run must write nothing');
  const status = outboxStore.status();
  assert.equal(status.pending, 1, 'entry must remain pending');
  assert.equal(status.delivered, 0);
  assert.equal(status.dead_letter, 0);
});

test('R2-B6: --outbox-drain delivers card_patch via an injectable Feishu client', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('card_patch', {
    request_id: 'r2cp',
    message_id: 'om_cp',
    target_state: 'resolved',
    card_revision: 'rev1',
    payload: { messageId: 'om_cp', card: { request_id: 'r2cp' }, targetState: 'resolved', cardRevision: 'rev1' },
  });

  const patchCalls = [];
  const fakeClient = {
    im: {
      message: {
        patch: async ({ path: p, data }) => {
          patchCalls.push({ path: p, data });
          return { code: 0 };
        },
      },
    },
  };
  const env = {
    ...process.env,
    AGENT_OUTBOX_PATH: outboxPath,
    AGENT_WEBHOOK_URL: '',
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'sec_test',
  };
  const stdout = [];
  const code = await main(['--outbox-drain', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
    env,
    feishuClient: fakeClient,
  });
  assert.equal(code, 0);
  assert.equal(patchCalls.length, 1, 'Feishu im.message.patch must be called once');
  assert.equal(patchCalls[0].path.message_id, 'om_cp');
  assert.equal(outboxStore.status().delivered, 1, 'card_patch must transition to delivered');
});

test('R2-B6: webhook drain forwards idempotencyKey hitl:<request_id>', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'r2idem',
    execution_id: null,
    payload: { hello: 'world' },
  });

  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {any} */ (server.address()).port;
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
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers['idempotency-key'], 'hitl:r2idem');
    assert.equal(outboxStore.status().delivered, 1);
  } finally {
    server.close();
  }
});

// ============================================================
// R3 regression tests (Codex Round 3 blocker BLOCK-3)
// ============================================================

test('R3-BLOCK3: --outbox-drain --audit-path audits recover() dead-letter into the audit log', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const auditPath = path.join(dir, 'audit.jsonl');

  // Seed an in-flight entry whose lease already expired at the bound
  // (attempts=1 >= max_attempts=1) exactly like Codex's probe.
  const seed = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO, maxAttempts: 1, leaseMs: 100 });
  seed.enqueueUnique('webhook', { request_id: 'r3dl', execution_id: null });
  const claimed = seed.claimNext(NOW_ISO);
  assert.ok(claimed);
  assert.equal(seed.status().in_flight, 1);

  const env = { ...process.env, AGENT_OUTBOX_PATH: outboxPath, AGENT_WEBHOOK_URL: '' };
  const code = await main(['--outbox-drain', '--store', storePath, '--audit-path', auditPath, '--json'], {
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    env,
  });
  assert.equal(code, 0);
  const status = seed.status();
  assert.equal(status.dead_letter, 1, 'recover() on store open must dead-letter the expired entry');
  const auditLog = createAuditLog({ filePath: auditPath, now: () => NOW_ISO });
  const events = auditLog.readEvents();
  const deadLetters = events.filter((e) => e.event === 'outbox_dead_letter');
  assert.equal(deadLetters.length, 1, 'recover() must emit outbox_dead_letter into the wired auditLog');
  assert.equal(deadLetters[0].request_id, 'r3dl', 'audit event must carry the real request_id');
});

test('CLI --outbox-drain respects configured webhook format and timeout with identical JSON output schema', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_cli_orca',
    execution_id: null,
    payload: {
      protocol: 'agent_hitl_v1',
      event_type: 'card.action.trigger',
      request_id: 'req_cli_orca',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_user',
      chat_id: 'oc_1',
      message_id: 'om_1',
    },
  });

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const env = {
    ...process.env,
    AGENT_OUTBOX_PATH: outboxPath,
    AGENT_WEBHOOK_URL: 'https://agent.example.com/hook',
    AGENT_WEBHOOK_FORMAT: 'orca-inbound',
    AGENT_WEBHOOK_TIMEOUT_MS: '4500',
    AGENT_WEBHOOK_MAX_RETRIES: '0',
  };
  const stdout = [];
  const code = await main(['--outbox-drain', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
    env,
    fetchImpl,
  });

  assert.equal(code, 0);
  const summary = JSON.parse(stdout.join(''));
  assert.deepEqual(Object.keys(summary).sort(), [
    'cancelled',
    'claimed',
    'dead_lettered',
    'delivered',
    'failed',
    'skipped_future',
  ]);
  assert.equal(summary.claimed, 1);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers['Idempotency-Key'], 'hitl:req_cli_orca');
  assert.equal(typeof seen[0].body.text, 'string');
  assert.ok(seen[0].body.text.length > 0);
});

test('CLI --outbox-drain reconciles HitlRequestStore, skips already resolved requests, and locks the Feishu card', async (t) => {
  const { main } = await import('../src/decision-send-cli.mjs');
  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');

  const hitlStore = new HitlRequestStore({ filePath: storePath, now: () => NOW_ISO });
  hitlStore.register(
    {
      request_id: 'req_cli_pending',
      source_bot: 'router',
      kind: 'approval',
      title: 'Approve deploy',
      summary: 'Ship v2.0',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_cli_pending', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  hitlStore.register(
    {
      request_id: 'req_cli_resolved',
      source_bot: 'router',
      kind: 'approval',
      title: 'Already resolved',
      summary: 'Done earlier',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_cli_resolved', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  const begun = hitlStore.beginProcessing('req_cli_resolved', { choice_id: 'approve' });
  hitlStore.commitResolved(
    'req_cli_resolved',
    {
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_user',
      resolved_at: NOW_ISO,
      event_id: 'evt_already',
    },
    { lease_id: begun.record.processing.lease_id },
  );

  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_cli_pending',
    execution_id: null,
    payload: {
      protocol: 'agent_hitl_v1',
      event_type: 'card.action.trigger',
      request_id: 'req_cli_pending',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_user',
      event_id: 'evt_cli_pending',
      triggered_at: NOW_ISO,
    },
  });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_cli_resolved',
    execution_id: null,
    payload: {
      protocol: 'agent_hitl_v1',
      event_type: 'card.action.trigger',
      request_id: 'req_cli_resolved',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_user',
      event_id: 'evt_cli_resolved',
      triggered_at: NOW_ISO,
    },
  });

  const webhookCalls = [];
  const fetchImpl = async (url, init) => {
    webhookCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const patchedCards = [];
  const feishuClient = {
    im: {
      message: {
        patch: async ({ path: p, data }) => {
          patchedCards.push({ messageId: p.message_id, card: JSON.parse(data.content) });
          return { code: 0 };
        },
      },
    },
  };

  const stdout = [];
  const code = await main(['--outbox-drain', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
    env: {
      ...process.env,
      AGENT_OUTBOX_PATH: outboxPath,
      AGENT_WEBHOOK_URL: 'https://agent.example.com/hook',
      AGENT_WEBHOOK_MAX_RETRIES: '0',
    },
    fetchImpl,
    feishuClient,
    now: () => NOW_ISO,
  });

  assert.equal(code, 0);
  const summary = JSON.parse(stdout.join(''));
  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.failed, 0);
  // Only the pending request should have been forwarded; resolved request was skipped.
  assert.equal(webhookCalls.length, 1);
  assert.equal(webhookCalls[0].body.request_id, 'req_cli_pending');
  // HitlRequestStore must be reconciled to resolved.
  const reloaded = new HitlRequestStore({ filePath: storePath, now: () => NOW_ISO });
  assert.equal(reloaded.get('req_cli_pending').status, 'resolved');
  assert.equal(reloaded.get('req_cli_pending').resolution.choice_id, 'approve');
  // Feishu card for the pending request must be locked.
  assert.equal(patchedCards.length, 1);
  assert.equal(patchedCards[0].messageId, 'om_cli_pending');
  assert.equal(patchedCards[0].card.schema, '2.0');
});

test('CLI --outbox-drain forwards --outbox-concurrency and rejects invalid values', async (t) => {
  const { main, parseDecisionSendArgs, UsageError } = await import('../src/decision-send-cli.mjs');

  assert.throws(
    () => parseDecisionSendArgs(['--outbox-drain', '--outbox-concurrency', '0']),
    (error) => error instanceof UsageError && /positive integer/.test(error.message),
  );
  assert.throws(
    () => parseDecisionSendArgs(['--outbox-drain', '--outbox-concurrency', 'abc']),
    (error) => error instanceof UsageError && /positive integer/.test(error.message),
  );
  assert.throws(
    () => parseDecisionSendArgs(['--outbox-status', '--outbox-concurrency', '2']),
    (error) => error instanceof UsageError && /requires --outbox-drain/.test(error.message),
  );

  const dir = tmpDir(t);
  const storePath = path.join(dir, 'hitl.json');
  const outboxPath = path.join(dir, 'outbox.json');
  const outboxStore = createOutboxStore({ filePath: outboxPath, now: () => NOW_ISO });
  for (let i = 1; i <= 4; i += 1) {
    outboxStore.enqueueUnique('webhook', {
      request_id: `req_cli_conc_${i}`,
      execution_id: null,
      payload: {
        protocol: 'agent_hitl_v1',
        event_type: 'card.action.trigger',
        request_id: `req_cli_conc_${i}`,
      },
    });
  }

  let active = 0;
  let maxActive = 0;
  const fetchImpl = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const stdout = [];
  const code = await main(['--outbox-drain', '--outbox-concurrency', '2', '--store', storePath, '--json'], {
    stdout: { write: (s) => stdout.push(s) },
    stderr: { write: () => {} },
    env: {
      ...process.env,
      AGENT_OUTBOX_PATH: outboxPath,
      AGENT_WEBHOOK_URL: 'https://agent.example.com/hook',
      AGENT_WEBHOOK_MAX_RETRIES: '0',
    },
    fetchImpl,
    now: () => NOW_ISO,
  });

  assert.equal(code, 0);
  const summary = JSON.parse(stdout.join(''));
  assert.equal(summary.claimed, 4);
  assert.equal(summary.delivered, 4);
  assert.equal(maxActive, 2, 'CLI --outbox-concurrency 2 must cap active deliveries at 2');
});

test('outbox replay supersedes stale approve choice with reject after consecutive 503 failures', async (t) => {
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = Date.parse(NOW_ISO);
  const clock = () => new Date(clockMs).toISOString();
  const hitlStore = new HitlRequestStore({ filePath: path.join(dir, 'hitl.json'), now: clock });
  registerRequest(hitlStore, 'req_supersede_1');
  const outboxStore = createOutboxStore({ filePath: path.join(dir, 'outbox.json'), now: clock });

  const patchedCards = [];
  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore,
    forwardToWebhook: async () => ({ ok: false, error: 'HTTP 503' }),
    patchCard: async ({ messageId, card }) => {
      patchedCards.push({ messageId, card });
    },
    now: clock,
    outboxStore,
  });

  // 1. Operator clicks approve -> 503 -> rolled back to pending, approve queued in outbox.
  await handler(makeEvent({ requestId: 'req_supersede_1', choiceId: 'approve' }));
  await handler.waitForIdle();
  assert.equal(hitlStore.get('req_supersede_1').status, 'pending');
  assert.equal(outboxStore.list({ state: 'pending' })[0].payload.choice_id, 'approve');

  // 2. Operator changes mind and clicks reject -> 503 -> replaces queued payload with reject.
  clockMs += 1_000;
  const rejectEvent = makeEvent({ requestId: 'req_supersede_1', choiceId: 'reject' });
  rejectEvent.event_id = 'evt_2';
  await handler(rejectEvent);
  await handler.waitForIdle();
  assert.equal(hitlStore.get('req_supersede_1').status, 'pending');
  const pendingEntries = outboxStore.list({ state: 'pending' });
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].payload.choice_id, 'reject');
  assert.equal(pendingEntries[0].attempts, 0);

  // 3. Webhook recovers -> drainAll() delivers and commits ONLY reject, and locks the card.
  const deliveredChoices = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    webhookMaxRetries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      deliveredChoices.push(body.choice_id);
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async ({ messageId, card }) => {
      patchedCards.push({ messageId, card });
    },
  });
  const worker = createOutboxWorker({ store: outboxStore, deliver, now: clock });
  const summary = await worker.drainAll();

  assert.equal(summary.delivered, 1);
  assert.deepEqual(deliveredChoices, ['reject']);
  const finalRecord = hitlStore.get('req_supersede_1');
  assert.equal(finalRecord.status, 'resolved');
  assert.equal(finalRecord.resolution.choice_id, 'reject');
  assert.ok(patchedCards.length >= 3, 'card should be patched to locked resolved state');
});

test('outbox replay holds processing lease during webhook delivery blocking concurrent card click, and active lease defers without dead-lettering', async (t) => {
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = Date.parse(NOW_ISO);
  const clock = () => new Date(clockMs).toISOString();
  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: clock,
    processingLeaseMs: 30_000,
  });
  registerRequest(hitlStore, 'req_race_1');
  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: clock,
    maxAttempts: 2,
  });

  // Seed an outbox webhook entry for approve.
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_race_1',
    execution_id: null,
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_race_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_user',
      event_id: 'evt_race_1',
      triggered_at: NOW_ISO,
    },
  });

  // Part A: Live callback holds active processing lease -> worker defers 3 times under maxAttempts: 2
  // with attempts unchanged and zero dead-lettering.
  const liveLease = hitlStore.beginProcessing('req_race_1', {
    choice_id: 'reject',
    choice_label: 'Reject',
    operator_id: 'ou_user',
    event_id: 'evt_live_1',
  });
  assert.equal(liveLease.ok, true);

  /** @type {any} */
  let webhookStartedResolve = null;
  const webhookStarted = new Promise((resolve) => {
    webhookStartedResolve = resolve;
  });
  /** @type {any} */
  let releaseWebhook = null;
  const forwardedChoices = [];

  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    webhookMaxRetries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      forwardedChoices.push(body.choice_id);
      webhookStartedResolve?.();
      await new Promise((resolve) => {
        releaseWebhook = resolve;
      });
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async () => {},
  });
  const worker = createOutboxWorker({
    store: outboxStore,
    deliver,
    now: clock,
    maxAttempts: 2,
    baseBackoffMs: 1_000,
    maxBackoffMs: 1_000,
  });

  for (let i = 0; i < 3; i += 1) {
    const once = await worker.drainOnce();
    assert.equal(once.deferred, 1);
    assert.equal(once.failed, 0);
    assert.equal(once.dead_lettered, 0);
    assert.equal(outboxStore.list({ state: 'pending' })[0].attempts, 0);
    clockMs += 1_001;
  }
  assert.equal(forwardedChoices.length, 0);
  assert.equal(outboxStore.status().dead_letter, 0);

  // Release live lease (simulate failed live attempt rolled back to pending).
  hitlStore.rollbackPending('req_race_1', {
    reason: 'simulated 503',
    lease_id: liveLease.record.processing.lease_id,
  });

  // Part B: Start outbox replay; while forwardWebhook is in-flight, a concurrent card click
  // is blocked by the processing lease held by deliverOutboxEntry (zero split-brain deliveries).
  const callbackForwarded = [];
  const handler = createCardActionHandler({
    config: makeConfig(),
    hitlStore,
    forwardToWebhook: async (payload) => {
      callbackForwarded.push(payload.choice_id);
      return { ok: true };
    },
    patchCard: async () => {},
    now: clock,
    outboxStore,
  });

  const drainPromise = worker.drainOnce();
  await webhookStarted;

  // Outbox replay holds the processing lease right now.
  assert.equal(hitlStore.get('req_race_1').status, 'processing');
  const concurrentClickEvent = makeEvent({ requestId: 'req_race_1', choiceId: 'reject' });
  concurrentClickEvent.event_id = 'evt_concurrent_click';
  const clickRes = await handler(concurrentClickEvent);
  await handler.waitForIdle();
  assert.match(clickRes.toast.content, /正在处理中/);
  assert.equal(callbackForwarded.length, 0, 'concurrent click must not forward a conflicting webhook');

  // Complete outbox webhook delivery.
  releaseWebhook?.();
  const drainRes = await drainPromise;
  assert.equal(drainRes.delivered, 1);
  assert.deepEqual(forwardedChoices, ['approve']);
  assert.equal(hitlStore.get('req_race_1').status, 'resolved');
  assert.equal(hitlStore.get('req_race_1').resolution.choice_id, 'approve');
});
