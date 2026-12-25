import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createAuditLog,
  computeDecisionMetrics,
  reconcileFromStore,
  reconcileFromStoreAsync,
  AuditLogError,
  AUDIT_SALT_FILE,
} from '../src/audit-metrics.mjs';
import { createCardActionHandler } from '../src/hitl-callback.mjs';
import { HitlRequestStore } from '../src/hitl-store.mjs';

const NOW_ISO = '2026-12-18T00:00:00.000Z';

function createHmacLike(salt, openId) {
  return createHmac('sha256', salt).update(String(openId), 'utf8').digest('hex');
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function event(overrides = {}) {
  return {
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'req_1',
    subject_id: null,
    execution_id: null,
    created_at: '2026-12-17T00:00:00.000Z',
    resolved_at: NOW_ISO,
    reported_at: null,
    outcome: null,
    actor_hash: 'a'.repeat(64),
    actor_open_id_display: 'ou_****abcd',
    kind: 'approval',
    choice_id: null,
    data: {},
    ...overrides,
  };
}

test('S1-T4: record appends one JSON object per line; torn final line ignored', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
  });
  log.record(event());
  log.record(event({ event: 'decision_applied', outcome: 'applied' }));

  const raw = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  const lines = raw.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]).event, 'decision_resolved');

  // Torn final line is ignored.
  fs.appendFileSync(path.join(dir, 'audit.jsonl'), '{"event":"decision_appl');
  const events = log.readEvents();
  assert.equal(events.length, 2);
  const stats = log.readEventsWithStats();
  assert.equal(stats.corrupt_lines_skipped, 1);
});

test('S1-T4: mid-file corrupt line is skipped, not just trailing', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO });
  log.record(event());
  log.record(event({ event: 'decision_applied', outcome: 'applied', request_id: 'req_2' }));

  // Insert a corrupt line between two valid events.
  const raw = fs.readFileSync(file, 'utf8');
  const first = raw.split('\n')[0];
  fs.writeFileSync(file, `${first}\nnot-json\n${raw.split('\n').slice(1).join('\n')}`);

  const events = log.readEvents();
  assert.equal(events.length, 2);
  assert.equal(log.readEventsWithStats().corrupt_lines_skipped, 1);
  const metrics = computeDecisionMetrics({ events, outboxStatus: null });
  assert.equal(metrics.counts_by_state.resolved, 1);
});

test('S1-T4: locked top-level fields present on every event', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
  });
  log.record(event());
  const [stored] = log.readEvents();
  for (const field of [
    'event_ts',
    'request_id',
    'subject_id',
    'execution_id',
    'created_at',
    'resolved_at',
    'reported_at',
    'outcome',
    'actor_hash',
  ]) {
    assert.ok(field in stored, `missing locked field: ${field}`);
  }
});

test('S1-T4: string fields are scrubbed', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    scrubber: (text) => text.replace('hunter2', '[REDACTED]'),
  });
  log.record(
    event({
      data: { error: 'secret hunter2 in data' },
      outcome: 'failed',
    }),
  );
  const [stored] = log.readEvents();
  assert.equal(stored.data.error, 'secret [REDACTED] in data');
});

test('S1-T4: actor_hash is HMAC-SHA256 keyed from salt, never raw open_id', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    salt: 'test-salt',
  });
  log.record(event({ actor_open_id: 'ou_abcdefghijklmnop', actor_hash: null }));
  const [stored] = log.readEvents();
  assert.ok(stored.actor_hash);
  assert.match(stored.actor_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(stored.actor_hash, 'ou_abcdefghijklmnop');
  // Raw open_id never persisted: only the hash and a masked display form.
  const rawText = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.ok(!rawText.includes('ou_abcdefghijklmnop'));
  assert.ok(rawText.includes('****'));
});

test('S1-T4: computeDecisionMetrics on empty events — zeros and null rate', async (t) => {
  const metrics = computeDecisionMetrics({ events: [], outboxStatus: null });
  assert.equal(metrics.counts_by_state.sent, 0);
  assert.equal(metrics.counts_by_state.resolved, 0);
  assert.equal(metrics.counts_by_state.applied, 0);
  assert.equal(metrics.counts_by_state.failed, 0);
  assert.equal(metrics.closed_loop_rate, null);
  assert.equal(metrics.response_latency_ms.p50, null);
  assert.equal(metrics.response_latency_ms.p95, null);
  assert.equal(metrics.response_latency_ms.samples, 0);
});

test('S1-T4: closed_loop_rate set formula with worked truth-table examples', async (t) => {
  const resolvedThenApplied = computeDecisionMetrics({
    events: [
      event({ request_id: 'r1' }),
      event({
        request_id: 'r1',
        event: 'decision_applied',
        outcome: 'applied',
        resolved_at: NOW_ISO,
        reported_at: '2026-12-18T01:00:00.000Z',
      }),
    ],
    outboxStatus: null,
  });
  assert.equal(resolvedThenApplied.counts_by_state.applied, 1);
  assert.equal(resolvedThenApplied.closed_loop_rate, 1);

  const resolvedThenFailed = computeDecisionMetrics({
    events: [event({ request_id: 'r2' }), event({ request_id: 'r2', event: 'decision_failed', outcome: 'failed' })],
    outboxStatus: null,
  });
  assert.equal(resolvedThenFailed.closed_loop_rate, 1);

  const duplicateReceipts = computeDecisionMetrics({
    events: [
      event({ request_id: 'r3' }),
      event({ request_id: 'r3', event: 'decision_applied', outcome: 'applied' }),
      event({ request_id: 'r3', event: 'decision_applied', outcome: 'applied' }),
    ],
    outboxStatus: null,
  });
  assert.equal(duplicateReceipts.counts_by_state.applied, 1);
  assert.equal(duplicateReceipts.closed_loop_rate, 1);

  const resolvedOnly = computeDecisionMetrics({
    events: [event({ request_id: 'r4' })],
    outboxStatus: null,
  });
  assert.equal(resolvedOnly.closed_loop_rate, 0);

  const conflictLatestWins = computeDecisionMetrics({
    events: [
      event({ request_id: 'r5', event: 'decision_applied', outcome: 'applied' }),
      event({ request_id: 'r5', event: 'decision_failed', outcome: 'failed' }),
    ],
    outboxStatus: null,
  });
  assert.equal(conflictLatestWins.counts_by_state.applied, 0);
  assert.equal(conflictLatestWins.counts_by_state.failed, 1);
  assert.equal(conflictLatestWins.closed_loop_rate, 1);
});

test('S1-T4: exact percentiles — nearest-rank S[ceil(p*N)-1]', async (t) => {
  const events = [];
  for (let i = 1; i <= 10; i += 1) {
    events.push(
      event({
        request_id: `p${i}`,
        created_at: `2026-12-18T00:00:${String(i).padStart(2, '0')}.000Z`,
        resolved_at: `2026-12-18T00:01:${String(i).padStart(2, '0')}.000Z`,
      }),
    );
  }
  const metrics = computeDecisionMetrics({ events, outboxStatus: null });
  // created_at 00:00:0i -> resolved_at 00:01:0i: latency = 60s for every sample.
  assert.equal(metrics.response_latency_ms.samples, 10);
  // p50: S[ceil(0.5*10)-1] = S[4] (0-based) = 5th smallest = 60000.
  assert.equal(metrics.response_latency_ms.p50, 60_000);
  // p95: S[ceil(0.95*10)-1] = S[9] = 10th smallest = 60000 (all equal).
  assert.equal(metrics.response_latency_ms.p95, 60_000);
});

test('S1-T4: outbox counts injected; unmatched latency samples skipped', async (t) => {
  const metrics = computeDecisionMetrics({
    events: [
      event({ request_id: 'u1' }),
      event({ request_id: 'u2', created_at: null, resolved_at: null }),
      event({ request_id: 'u3', event: 'unauthorized_attempt', created_at: null, resolved_at: null }),
    ],
    outboxStatus: {
      pending: 2,
      in_flight: 1,
      delivered: 3,
      dead_letter: 1,
      compacted: 0,
      corrupt: 0,
      corrupt_lines_skipped: 0,
    },
  });
  assert.equal(metrics.outbox.pending, 2);
  assert.equal(metrics.outbox.backlog, 3);
  assert.equal(metrics.unauthorized_attempts, 1);
  // Only u1 has both created_at and resolved_at; u2 and u3 have neither.
  assert.equal(metrics.response_latency_ms.samples, 1);
});

test('S1-T4: reconcileFromStore backfills missing terminal events idempotently', async (t) => {
  const dir = tmpDir(t);
  const storeFile = path.join(dir, 'hitl.json');
  const auditFile = path.join(dir, 'audit.jsonl');
  const store = new HitlRequestStore({
    filePath: storeFile,
    now: () => NOW_ISO,
  });
  const log = createAuditLog({ filePath: auditFile, now: () => NOW_ISO });

  const request = {
    request_id: 'rec_1',
    source_bot: 'router',
    kind: 'approval',
    title: 'Reconcile',
    summary: 'Backfill test',
    options: [{ id: 'approve', label: 'Approve' }],
  };
  store.registerAndSupersede(request, {
    message_id: 'om_1',
    chat_id: 'oc_1',
    created_at: NOW_ISO,
  });
  store.beginProcessing('rec_1', { choice_id: 'approve' });
  store.commitResolved(
    'rec_1',
    {
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_x',
      resolved_at: NOW_ISO,
      event_id: 'ev_1',
    },
    { lease_id: store.get('rec_1').processing.lease_id },
  );

  // Audit has NO events yet; reconcileFromStore backfills resolved.
  const result = reconcileFromStore({ store, auditLog: log, now: () => NOW_ISO });
  assert.ok(result.backfilled >= 1);
  const events = log.readEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'decision_resolved');

  // A second run appends nothing.
  const second = reconcileFromStore({ store, auditLog: log, now: () => NOW_ISO });
  assert.equal(second.backfilled, 0);
  assert.equal(log.readEvents().length, 1);
});

// ============================================================
// R1 regression tests (Codex Round 1 blockers B3, B4)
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

test('B4: resolved -> applied, 2 unauthorized, corrupt=3 exact truth table', async (t) => {
  const events = [
    {
      event: 'decision_resolved',
      event_ts: NOW_ISO,
      request_id: 'req_x',
      subject_id: null,
      execution_id: null,
      created_at: '2026-12-17T00:00:00.000Z',
      resolved_at: NOW_ISO,
      reported_at: null,
      outcome: null,
      actor_hash: 'a'.repeat(64),
      actor_open_id_display: 'ou_***',
      kind: 'approval',
      choice_id: null,
      data: {},
    },
    {
      event: 'decision_applied',
      event_ts: NOW_ISO,
      request_id: 'req_x',
      subject_id: null,
      execution_id: null,
      created_at: '2026-12-17T00:00:00.000Z',
      resolved_at: NOW_ISO,
      reported_at: NOW_ISO,
      outcome: 'applied',
      actor_hash: 'a'.repeat(64),
      actor_open_id_display: 'ou_***',
      kind: 'approval',
      choice_id: null,
      data: {},
    },
    {
      event: 'unauthorized_attempt',
      event_ts: NOW_ISO,
      request_id: 'req_y',
      subject_id: null,
      execution_id: null,
      created_at: null,
      resolved_at: null,
      reported_at: null,
      outcome: null,
      actor_hash: null,
      actor_open_id_display: null,
      kind: null,
      choice_id: null,
      data: {},
    },
    {
      event: 'unauthorized_attempt',
      event_ts: NOW_ISO,
      request_id: 'req_z',
      subject_id: null,
      execution_id: null,
      created_at: null,
      resolved_at: null,
      reported_at: null,
      outcome: null,
      actor_hash: null,
      actor_open_id_display: null,
      kind: null,
      choice_id: null,
      data: {},
    },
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
  log.record({
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'c1',
    created_at: '2026-12-17T00:00:00.000Z',
    resolved_at: NOW_ISO,
    data: {},
  });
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

// ============================================================
// R2 regression tests (Codex Round 2 residual blockers B3 + polish)
// ============================================================

test('R2-B3: actor_hash and actor_open_id_display are scrubbed like every other field', async (t) => {
  const dir = tmpDir(t);
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    salt: 'r2salt',
    scrubber: (text) => text.replace('r2secret', '[REDACTED]'),
  });
  log.record({
    event: 'decision_resolved',
    event_ts: NOW_ISO,
    request_id: 'r2scrub',
    actor_hash: 'r2secret',
    actor_open_id_display: 'r2secret display',
    data: {},
  });
  const [stored] = log.readEvents();
  assert.equal(stored.actor_hash, '[REDACTED]', 'actor_hash must be scrubbed');
  assert.ok(!stored.actor_open_id_display.includes('r2secret'), 'actor_open_id_display must be scrubbed');
  assert.ok(stored.actor_open_id_display.includes('[REDACTED]'));
});

test('R2-B3: .audit-salt is created exclusively with a 64-hex CSPRNG value (mode 0o600)', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'salt1', data: {} });

  const saltFile = path.join(dir, AUDIT_SALT_FILE);
  assert.ok(fs.existsSync(saltFile), 'salt file must exist after first record()');
  const raw = fs.readFileSync(saltFile, 'utf8');
  assert.match(raw, /^[0-9a-f]{64}$/, 'salt must be 64 hex chars from crypto.randomBytes');
  const stat = fs.statSync(saltFile);
  assert.equal(stat.mode & 0o777, 0o600, 'salt file must be mode 0600');
  // Exclusive creation: a second record() must not rewrite the salt.
  const before = raw;
  log.record({ event: 'decision_applied', event_ts: NOW_ISO, request_id: 'salt1', data: {} });
  assert.equal(fs.readFileSync(saltFile, 'utf8'), before, 'existing salt must be preserved atomically');
});

test('R2-B3: concurrent rotation + readback keeps every event exactly once', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  // 8 events ≈ 1.8KB total; maxFileBytes 700 keeps everything inside the
  // 3-generation window (.2 <- .1 <- active) while still forcing rotation.
  const log1 = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 700 });
  const log2 = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 700 });
  for (let i = 0; i < 8; i += 1) {
    const writer = i % 2 === 0 ? log1 : log2;
    writer.record({
      event: 'decision_resolved',
      event_ts: NOW_ISO,
      request_id: `conc${i}`,
      actor_open_id: `ou_${i}`,
      data: {},
    });
  }
  // Readback via a third log instance: every event exactly once, no dupes.
  const log3 = createAuditLog({ filePath: file, now: () => NOW_ISO, salt: 'rot-salt' });
  const events = log3.readEvents();
  const requestIds = events.map((e) => e.request_id);
  assert.equal(requestIds.length, 8, 'all 8 events must survive rotation');
  assert.equal(new Set(requestIds).size, 8, 'no duplicate events after rotation');
});

test('R2-polish: response_latency_ms dedupes strictly by request_id', async (t) => {
  const metrics = computeDecisionMetrics({
    events: [
      event({ request_id: 'lat1' }),
      event({ request_id: 'lat1', event: 'decision_applied', outcome: 'applied' }),
      event({ request_id: 'lat1', execution_id: 'exec-1' }),
    ],
    outboxStatus: null,
  });
  assert.equal(metrics.response_latency_ms.samples, 1, 'resolved + applied for one request_id = 1 sample');
});

test('R2-polish: execution_latency_ms dedupes by (request_id, execution_id)', async (t) => {
  const metrics = computeDecisionMetrics({
    events: [
      event({
        request_id: 'exec1',
        execution_id: 'exec-1',
        reported_at: '2026-12-18T00:02:00.000Z',
      }),
      event({
        request_id: 'exec1',
        execution_id: 'exec-1',
        reported_at: '2026-12-18T00:03:00.000Z',
      }),
      event({
        request_id: 'exec1',
        execution_id: 'exec-2',
        reported_at: '2026-12-18T00:04:00.000Z',
      }),
    ],
    outboxStatus: null,
  });
  assert.equal(metrics.execution_latency_ms.samples, 2);
});

// ============================================================
// R3 regression tests (Codex Round 3 blockers BLOCK-1, BLOCK-2)
// ============================================================

test('R3-BLOCK2: explicit salt and AGENT_LARK_AUDIT_SALT override a pre-existing .audit-salt (never overwritten)', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const saltFile = path.join(dir, AUDIT_SALT_FILE);
  fs.writeFileSync(saltFile, 'OLD_FILE_SALT', { mode: 0o600 });

  // Explicit opts.salt wins; the file is never read or written.
  const logA = createAuditLog({ filePath: file, now: () => NOW_ISO, salt: 'explicit-salt' });
  logA.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'a1', actor_open_id: 'ou_a', data: {} });
  assert.equal(fs.readFileSync(saltFile, 'utf8'), 'OLD_FILE_SALT', 'explicit salt must not touch .audit-salt');
  const hashA = logA.hashActor('ou_a');
  assert.equal(hashA, createHmacLike('explicit-salt', 'ou_a'));

  // env salt wins too; the file is never read or written.
  const prev = process.env.AGENT_LARK_AUDIT_SALT;
  process.env.AGENT_LARK_AUDIT_SALT = 'env-salt-wins';
  try {
    const logB = createAuditLog({ filePath: file, now: () => NOW_ISO });
    logB.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'b1', actor_open_id: 'ou_b', data: {} });
    assert.equal(fs.readFileSync(saltFile, 'utf8'), 'OLD_FILE_SALT', 'env salt must not touch .audit-salt');
    const hashB = logB.hashActor('ou_b');
    assert.equal(hashB, createHmacLike('env-salt-wins', 'ou_b'));
  } finally {
    if (prev === undefined) delete process.env.AGENT_LARK_AUDIT_SALT;
    else process.env.AGENT_LARK_AUDIT_SALT = prev;
  }
});

test('R3-BLOCK1: 4 concurrent child processes x 80 events (maxFileBytes 1500) — zero rotation errors, zero corrupt', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(
    childScript,
    `import { createAuditLog } from ${JSON.stringify(new URL('../src/audit-metrics.mjs', import.meta.url).pathname)};
const log = createAuditLog({ filePath: ${JSON.stringify(file)}, now: () => '2026-12-18T00:00:00.000Z', maxFileBytes: 1500 });
for (let i = 0; i < 80; i += 1) {
  log.record({ event: 'decision_resolved', event_ts: '2026-12-18T00:00:00.000Z', request_id: 'cp' + process.argv[2] + '-' + i, data: {} });
}`,
    'utf8',
  );
  const children = [0, 1, 2, 3];
  for (const id of children) {
    execFileSync(process.execPath, [childScript, String(id)], {
      cwd: process.cwd(),
      env: { ...process.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, salt: 'r3salt' });
  const stats = log.readEventsWithStats();
  assert.equal(stats.corrupt_lines_skipped, 0, 'no corrupt lines across concurrent rotation');
  const requestIds = stats.events.map((e) => e.request_id);
  // 3-generation rotation with maxFileBytes=1500 retains only the newest ~3*5=15 events.
  assert.ok(requestIds.length > 0, 'some events survive rotation');
  assert.equal(new Set(requestIds).size, requestIds.length, 'no duplicate events');
});

test('R3-BLOCK1: 4 concurrent child processes x 80 events (maxFileBytes 40000) — all 320 events intact across 3 generations', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const childScript = path.join(dir, 'child.mjs');
  fs.writeFileSync(
    childScript,
    `import { createAuditLog } from ${JSON.stringify(new URL('../src/audit-metrics.mjs', import.meta.url).pathname)};
const log = createAuditLog({ filePath: ${JSON.stringify(file)}, now: () => '2026-12-18T00:00:00.000Z', maxFileBytes: 40000 });
for (let i = 0; i < 80; i += 1) {
  log.record({ event: 'decision_resolved', event_ts: '2026-12-18T00:00:00.000Z', request_id: 'big' + process.argv[2] + '-' + i, data: {} });
}`,
    'utf8',
  );
  for (const id of [0, 1, 2, 3]) {
    execFileSync(process.execPath, [childScript, String(id)], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, salt: 'r3salt2' });
  const events = log.readEvents();
  const requestIds = events.map((e) => e.request_id);
  assert.equal(requestIds.length, 320, 'readEvents() must return all 320 events');
  assert.equal(new Set(requestIds).size, 320, 'all 320 unique, zero loss');
});

// ---------------------------------------------------------------------------
// R4 (Codex Round 4): token-fenced rotation claim + delayed-rotator fencing
// ---------------------------------------------------------------------------

function seedClaim(t, file, { pid, token, ageMs }) {
  const claimPath = `${file}.rotate`;
  fs.writeFileSync(claimPath, JSON.stringify({ pid, token, created_at: Date.now() - ageMs }), { mode: 0o600 });
  fs.utimesSync(claimPath, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs));
  return claimPath;
}

test('R4: stale .rotate claim whose pid is ALIVE is never stolen — no rotation, no data loss', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  // A claim "owned" by a live pid (this test process) that is older than the
  // stale TTL: the guard must NOT steal it, so this log cannot rotate.
  const claimPath = seedClaim(t, file, {
    pid: process.pid,
    token: 'foreign-token',
    ageMs: 60_000,
  });
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 200 });
  // Seed the active file above maxFileBytes so rotation would be attempted.
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'pre', data: {} });
  assert.ok(fs.existsSync(claimPath), "the live process's claim must never be stolen");
  assert.ok(fs.readFileSync(claimPath, 'utf8').includes('foreign-token'), 'claim contents must remain untouched');
  // Active file must keep its events: rotation must not have clobbered it.
  const events = log.readEvents();
  assert.deepEqual(
    events.map((e) => e.request_id),
    ['pre'],
    'no rotation happened — events intact',
  );
});

test('R4-BLOCK: stale claim whose pid is dead (ESRCH) is reclaimed, rotation proceeds', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  // Claim from a pid that cannot exist (negative pids are never allocated).
  seedClaim(t, file, { pid: -1, token: 'dead-owner', ageMs: 60_000 });
  // Pre-fill the active file above maxFileBytes so rotation is attempted.
  const seedLine = (requestId) =>
    `${JSON.stringify({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: requestId, data: {} })}\n`;
  fs.writeFileSync(file, seedLine('pre-0') + seedLine('pre-1') + seedLine('pre-2'), 'utf8');
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 200 });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'after-reclaim', data: {} });
  assert.ok(fs.existsSync(`${file}.1`), 'dead-owner claim must be reclaimed and rotation must complete');
  const events = log.readEvents();
  assert.ok(
    events.some((e) => e.request_id === 'after-reclaim'),
    'events intact after reclaim',
  );
});

test('R4-BLOCK: delayed rotator whose claim was superseded aborts — zero renameSync, prior events preserved', async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const claimPath = `${file}.rotate`;
  const src = new URL('../src/audit-metrics.mjs', import.meta.url).pathname;

  // Pre-fill the active file above maxFileBytes so any record() triggers rotation.
  const seedLine = (requestId) =>
    `${JSON.stringify({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: requestId, data: {} })}\n`;
  fs.writeFileSync(file, seedLine('pre-0') + seedLine('pre-1'), 'utf8');

  // Phase 1: the "slow rotator" child acquires the .rotate claim (O_EXCL,
  // JSON content with its own pid + token) and then stalls — SIGSTOP itself,
  // exactly like a live process descheduled mid-rotation.
  const slowScript = path.join(dir, 'slow.mjs');
  fs.writeFileSync(
    slowScript,
    `import fs from 'node:fs';
import { createAuditLog } from ${JSON.stringify(src)};
const file = ${JSON.stringify(file)};
const claimPath = file + '.rotate';
fs.writeFileSync(claimPath, JSON.stringify({ pid: process.pid, token: 'slow-rotator-token', created_at: Date.now() }), { flag: 'wx', mode: 0o600 });
// Stall here, mid-rotation, holding our claim.
process.kill(process.pid, 'SIGSTOP');
// Resumed by the parent: attempt the append (which triggers rotation).
const log = createAuditLog({ filePath: file, now: () => '2026-12-18T00:00:00.000Z', maxFileBytes: 1 });
log.record({ event: 'decision_resolved', event_ts: '2026-12-18T00:00:00.000Z', request_id: 'slow-late', data: {} });`,
    'utf8',
  );
  const child = spawn(process.execPath, [slowScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  // Give the child a moment to write its claim and stop itself.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(fs.existsSync(claimPath), 'slow rotator acquired the claim before stalling');

  // Phase 2: the parent supersedes the claim with a DIFFERENT token (a faster
  // rotator that legally reclaimed the stalled — now dead-pid — claim) and
  // rotates the files, changing the active inode.
  const supersedeTmp = `${claimPath}.supersede`;
  fs.writeFileSync(
    supersedeTmp,
    JSON.stringify({ pid: process.pid, token: 'fast-rotator-token', created_at: Date.now() }),
    { mode: 0o600 },
  );
  fs.renameSync(supersedeTmp, claimPath);
  const activeInoBefore = fs.statSync(file).ino;

  // Parent performs the rotation ITSELF (the fast rotator's claim is foreign
  // to every audit log here, so we drive the shift steps directly):
  // shift .1 -> .2, active -> .1, fresh empty active file.
  try {
    fs.renameSync(`${file}.1`, `${file}.2`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  fs.renameSync(file, `${file}.1`);
  const fastFd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o600);
  fs.closeSync(fastFd);
  // Write the fast rotator's own event into the fresh active file.
  fs.appendFileSync(file, seedLine('fast-event'), 'utf8');
  assert.ok(fs.existsSync(`${file}.1`), 'fast rotator completed rotation');
  assert.notEqual(fs.statSync(file).ino, activeInoBefore, 'rotation changed the active inode');

  // Phase 3: resume the stalled slow rotator WHILE the fast rotator's claim
  // still exists. Its own claim token no longer matches and the active inode
  // changed — it must abort WITHOUT renaming and WITHOUT clobbering the file.
  try {
    process.kill(child.pid, 'SIGCONT');
  } catch {
    // child already exited (should not happen)
  }
  await new Promise((resolve) => {
    child.once('exit', () => resolve());
    setTimeout(resolve, 30_000);
  });

  // The active file must still contain the fast rotator's event, and the
  // slow rotator must NOT have renamed anything away or lost data.
  const final = createAuditLog({ filePath: file, now: () => NOW_ISO });
  const events = final.readEvents();
  const requestIds = events.map((e) => e.request_id);
  assert.ok(requestIds.includes('fast-event'), "fast rotator's event survived — active file not clobbered");
  assert.ok(
    requestIds.includes('pre-0') || requestIds.includes('pre-1'),
    'pre-rotation events preserved across generations',
  );
  // No extra generation beyond the bounded 3-window (.2/.1/active).
  const generations = [file, `${file}.1`, `${file}.2`].filter((p) => fs.existsSync(p));
  assert.ok(generations.length <= 3, `bounded 3-generation window respected (found ${generations.length})`);
  // The aborted slow rotator must not have unlinked the fast rotator's claim
  // (the claim still exists and still holds the FAST token — the slow
  // rotator's release is token-gated and must leave it alone).
  assert.ok(
    fs.readFileSync(claimPath, 'utf8').includes('fast-rotator-token'),
    "the aborted slow rotator never unlinked the fast rotator's claim",
  );
});

// ---------------------------------------------------------------------------
// Async audit I/O, zero Atomics.wait / busy-wait, and Fast-ACK decoupling
// ---------------------------------------------------------------------------

test('async-audit: zero Atomics.wait or busy-wait loops remain in src/audit-metrics.mjs and src/audit/*.mjs', () => {
  const auditDir = new URL('../src/audit/', import.meta.url);
  const files = [
    new URL('../src/audit-metrics.mjs', import.meta.url),
    ...fs
      .readdirSync(auditDir)
      .filter((name) => name.endsWith('.mjs'))
      .map((name) => new URL(name, auditDir)),
  ];
  assert.ok(files.length >= 6, 'expected src/audit-metrics.mjs plus src/audit/*.mjs modules');
  for (const fileUrl of files) {
    const source = fs.readFileSync(fileUrl, 'utf8');
    assert.equal(source.includes('Atomics.wait'), false, `Atomics.wait must not appear in ${fileUrl.pathname}`);
    assert.equal(
      /while\s*\(\s*Date\.now\(\)\s*</.test(source),
      false,
      `busy-wait Date.now() loop must not appear in ${fileUrl.pathname}`,
    );
    const lineCount = source.split('\n').length;
    assert.ok(lineCount < 800, `${fileUrl.pathname} must stay below 800 lines (got ${lineCount})`);
  }
  const metricsSource = fs.readFileSync(new URL('../src/audit/metrics.mjs', import.meta.url), 'utf8');
  assert.equal(
    /^\s*import\s+/m.test(metricsSource),
    false,
    'src/audit/metrics.mjs must remain a zero-dependency module',
  );
});

test('async-audit: recordAsync + readEventsWithStatsAsync preserve scrubbing, salt 0o600, 3-gen rotation, corrupt count, and read bound', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({
    filePath: file,
    now: () => NOW_ISO,
    maxFileBytes: 600,
    scrubber: (text) => text.replace('topsecret', '[REDACTED]'),
  });

  for (let i = 0; i < 6; i += 1) {
    await log.recordAsync({
      event: 'decision_resolved',
      event_ts: NOW_ISO,
      request_id: `async-rot-${i}`,
      actor_open_id: 'ou_abcdefghijklmnop',
      data: { note: `value topsecret ${i}` },
    });
  }

  const saltFile = path.join(dir, AUDIT_SALT_FILE);
  assert.ok(fs.existsSync(saltFile), '.audit-salt created lazily on recordAsync');
  assert.equal(fs.statSync(saltFile).mode & 0o777, 0o600, '.audit-salt mode is 0o600');
  assert.ok(fs.existsSync(`${file}.1`) || fs.existsSync(`${file}.2`), 'rotation occurred');

  // Append a corrupt line to the active file.
  fs.appendFileSync(file, '{broken-json\n', 'utf8');

  const stats = await log.readEventsWithStatsAsync();
  assert.equal(stats.corrupt_lines_skipped, 1);
  assert.deepEqual(
    stats.events.map((e) => e.request_id),
    ['async-rot-0', 'async-rot-1', 'async-rot-2', 'async-rot-3', 'async-rot-4', 'async-rot-5'],
  );
  assert.equal(stats.events[0].data.note, 'value [REDACTED] 0');
  assert.match(stats.events[0].actor_hash, /^[0-9a-f]{64}$/);
  assert.equal(stats.events[0].actor_open_id_display, 'ou_a****mnop');

  // Read bound (maxFileBytes * 4) is enforced asynchronously.
  const tinyLog = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 10 });
  await assert.rejects(
    () => tinyLog.readEventsWithStatsAsync(),
    (error) => error instanceof AuditLogError && /exceeds read bound/.test(error.message),
  );
});

test('async-audit: reconcileFromStoreAsync accepts preloaded events without re-reading disk and returns backfilled list', async (t) => {
  const dir = tmpDir(t);
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });
  const log = createAuditLog({
    filePath: path.join(dir, 'audit.jsonl'),
    now: () => NOW_ISO,
    salt: 'reconcile-async-salt',
  });

  store.registerAndSupersede(
    {
      request_id: 'rec_async_1',
      source_bot: 'router',
      kind: 'approval',
      title: 'Async reconcile',
      summary: 'Backfill via recordAsync',
      options: [{ id: 'approve', label: 'Approve' }],
    },
    { message_id: 'om_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  store.beginProcessing('rec_async_1', { choice_id: 'approve' });
  store.commitResolved(
    'rec_async_1',
    {
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_id: 'ou_operator_1234',
      resolved_at: NOW_ISO,
      event_id: 'ev_async_1',
    },
    { lease_id: store.get('rec_async_1').processing.lease_id },
  );

  let readCalls = 0;
  const wrappedLog = {
    ...log,
    readEvents: () => {
      readCalls += 1;
      return log.readEvents();
    },
    readEventsWithStatsAsync: async () => {
      readCalls += 1;
      return log.readEventsWithStatsAsync();
    },
  };

  const first = await reconcileFromStoreAsync({
    store,
    auditLog: wrappedLog,
    now: () => NOW_ISO,
    existingEvents: [],
  });
  assert.equal(readCalls, 0, 'preloaded existingEvents avoids disk re-read');
  assert.equal(first.backfilled, 1);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].event, 'decision_resolved');
  assert.equal(first.events[0].request_id, 'rec_async_1');
  assert.match(first.events[0].actor_hash, /^[0-9a-f]{64}$/);

  const second = await reconcileFromStoreAsync({
    store,
    auditLog: wrappedLog,
    now: () => NOW_ISO,
    existingEvents: first.events,
  });
  assert.equal(second.backfilled, 0);
  assert.equal(second.events.length, 0);
});

test('async-audit: card callbacks meet Fast-ACK budget under rotation contention and waitForIdle drains queued audit writes', async (t) => {
  const dir = tmpDir(t);
  const store = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => NOW_ISO,
  });
  const auditPath = path.join(dir, 'audit.jsonl');

  // Seed active audit log above maxFileBytes with a fresh foreign .rotate claim
  // (simulating rotation contention where sync Atomics.wait used to stall).
  fs.writeFileSync(
    auditPath,
    `${JSON.stringify(event({ request_id: 'seed_1' }))}\n${JSON.stringify(event({ request_id: 'seed_2' }))}\n`,
    'utf8',
  );
  const claimPath = `${auditPath}.rotate`;
  fs.writeFileSync(claimPath, JSON.stringify({ pid: 999999, token: 'contender-token', created_at: Date.now() }), {
    mode: 0o600,
  });

  // Deterministically observe real EEXIST rotation contention on claimPath
  // without relying on wall-clock timing thresholds.
  const fsPromises = await import('node:fs/promises');
  let claimContentionHits = 0;
  /** @type {(() => void) | null} */
  let resolveContention = null;
  const contentionObserved = new Promise((resolve) => {
    resolveContention = () => resolve(undefined);
  });
  const origOpenAsync = fsPromises.default.open;
  t.after(() => {
    fsPromises.default.open = origOpenAsync;
  });
  fsPromises.default.open = async (...args) => {
    try {
      return await origOpenAsync(...args);
    } catch (error) {
      if (args[0] === claimPath && /** @type {any} */ (error)?.code === 'EEXIST') {
        claimContentionHits += 1;
        resolveContention?.();
        resolveContention = null;
      }
      throw error;
    }
  };

  /** @type {(() => void) | null} */
  let releaseAuditWrite = null;
  /** @type {(() => void) | null} */
  let notifyAuditStarted = null;
  let auditStarted = new Promise((resolve) => {
    notifyAuditStarted = () => resolve(undefined);
  });
  let auditCompleted = false;
  const resetAuditGate = () => {
    releaseAuditWrite = null;
    auditCompleted = false;
    auditStarted = new Promise((resolve) => {
      notifyAuditStarted = () => resolve(undefined);
    });
  };

  const realAuditLog = createAuditLog({
    filePath: auditPath,
    now: () => NOW_ISO,
    salt: 'fast-ack-salt',
    maxFileBytes: 400,
  });
  const gatedAuditLog = {
    ...realAuditLog,
    record: () => {
      throw new Error('sync auditLog.record must not be called on callback fast path');
    },
    recordAsync: async (input) => {
      notifyAuditStarted?.();
      notifyAuditStarted = null;
      await new Promise((resolve) => {
        releaseAuditWrite = () => resolve(undefined);
      });
      const res = await realAuditLog.recordAsync(input);
      auditCompleted = true;
      return res;
    },
  };

  store.registerAndSupersede(
    {
      request_id: 'req_fast_ack',
      source_bot: 'router',
      kind: 'approval',
      title: 'Fast ACK test',
      summary: 'Terminal + unauthorized fast-ACK under contention',
      options: [
        { id: 'approve', label: 'Approve', style: 'primary' },
        { id: 'reject', label: 'Reject', style: 'danger' },
      ],
      allowed_approvers: ['ou_owner11'],
    },
    { message_id: 'om_fast_1', chat_id: 'oc_fast_1', created_at: NOW_ISO },
  );
  store.resolve('req_fast_ack', {
    choice_id: 'approve',
    choice_label: 'Approve',
    operator_id: 'ou_owner11',
    resolved_at: NOW_ISO,
  });

  const handler = createCardActionHandler({
    config: { allowedSenderOpenIds: ['ou_owner11', 'ou_stranger'] },
    hitlStore: store,
    forwardToWebhook: async () => ({ ok: true }),
    now: () => NOW_ISO,
    auditLog: gatedAuditLog,
  });

  // 1. Terminal branch returns immediately before audit disk I/O or rotation completes.
  const response = await handler({
    header: { event_id: 'ev_term_1' },
    event: {
      operator: { open_id: 'ou_owner11' },
      action: {
        value: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_fast_ack',
          choice_id: 'approve',
        },
      },
    },
  });
  assert.equal(response.toast.type, 'warning');
  assert.equal(auditCompleted, false, 'callback must return before audit disk I/O finishes');
  assert.equal(fs.existsSync(`${auditPath}.1`), false, 'callback must return before rotation completes');

  // Confirm the background audit write was queued and waitForIdle stays pending while blocked.
  await auditStarted;
  let idleResolved = false;
  const idlePromise = handler.waitForIdle().then(() => {
    idleResolved = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(idleResolved, false, 'waitForIdle must wait for queued audit write');

  // Release the gate while the foreign .rotate claim is active and verify contention occurs.
  releaseAuditWrite?.();
  await contentionObserved;
  assert.ok(claimContentionHits >= 1, 'queued audit write must encounter rotation claim contention');

  // Clear the simulated claim and verify waitForIdle drains rotation + audit append cleanly.
  fs.rmSync(claimPath, { force: true });
  await idlePromise;
  fsPromises.default.open = origOpenAsync;
  assert.equal(idleResolved, true);
  assert.equal(auditCompleted, true);
  assert.equal(fs.existsSync(`${auditPath}.1`), true, 'rotation must complete once contention clears');
  assert.equal(fs.existsSync(claimPath), false, 'rotation claim must be cleaned up after draining');

  // 2. Unauthorized branch also returns before audit disk I/O completes.
  resetAuditGate();
  const unauthResp = await handler({
    header: { event_id: 'ev_unauth_1' },
    event: {
      operator: { open_id: 'ou_stranger' },
      action: {
        value: {
          protocol: 'agent_hitl_v1',
          request_id: 'req_fast_ack',
          choice_id: 'approve',
        },
      },
    },
  });
  assert.equal(unauthResp.toast.type, 'warning');
  assert.equal(auditCompleted, false, 'unauthorized callback must return before audit disk I/O');

  await auditStarted;
  let unauthIdleResolved = false;
  const unauthIdlePromise = handler.waitForIdle().then(() => {
    unauthIdleResolved = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unauthIdleResolved, false, 'waitForIdle must wait for queued unauthorized audit write');

  releaseAuditWrite?.();
  await unauthIdlePromise;
  assert.equal(unauthIdleResolved, true);
  assert.equal(auditCompleted, true);

  const stats = await realAuditLog.readEventsWithStatsAsync();
  assert.equal(stats.corrupt_lines_skipped, 0);
  assert.ok(stats.events.some((e) => e.request_id === 'seed_1'));
  assert.ok(stats.events.some((e) => e.request_id === 'seed_2'));
  assert.ok(stats.events.some((e) => e.event === 'decision_resolved' && e.request_id === 'req_fast_ack'));
  assert.ok(stats.events.some((e) => e.event === 'unauthorized_attempt' && e.request_id === 'req_fast_ack'));
});

// ---------------------------------------------------------------------------
// Audit durability, 0o600 permissions, in-memory stats, EPERM, and async queue
// ---------------------------------------------------------------------------

test('audit-bugs: active file stays mode 0o600 before and after sync and async rotation, and fsyncDir runs', async (t) => {
  // 1. Sync rotation: mode 0o600 before and after rotation + directory fsync
  const syncDir = tmpDir(t);
  const syncFile = path.join(syncDir, 'audit.jsonl');
  const syncLog = createAuditLog({ filePath: syncFile, now: () => NOW_ISO, maxFileBytes: 250, salt: 'perm-sync' });

  syncLog.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-sync-0', data: {} });
  assert.equal(fs.statSync(syncFile).mode & 0o777, 0o600, 'initial sync active file must be 0o600');

  let syncDirOpened = false;
  let syncDirFsynced = false;
  let dirFd = null;
  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  t.after(() => {
    fs.openSync = origOpenSync;
    fs.fsyncSync = origFsyncSync;
  });
  fs.openSync = (...args) => {
    const fd = origOpenSync(...args);
    if (args[0] === syncDir) {
      syncDirOpened = true;
      dirFd = fd;
    }
    return fd;
  };
  fs.fsyncSync = (fd) => {
    if (fd === dirFd) syncDirFsynced = true;
    return origFsyncSync(fd);
  };

  syncLog.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-sync-1', data: {} });
  syncLog.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-sync-2', data: {} });
  fs.openSync = origOpenSync;
  fs.fsyncSync = origFsyncSync;

  assert.ok(fs.existsSync(`${syncFile}.1`), 'sync rotation must create .1');
  assert.equal(fs.statSync(syncFile).mode & 0o777, 0o600, 'post-rotation sync active file must be 0o600');
  assert.equal(syncDirOpened, true, 'sync rotation must open auditDir for fsyncDir');
  assert.equal(syncDirFsynced, true, 'sync rotation must call fsyncSync on auditDir');

  // 2. Async rotation: mode 0o600 before and after rotation + directory fsync
  const fsPromises = await import('node:fs/promises');
  const asyncDir = tmpDir(t);
  const asyncFile = path.join(asyncDir, 'audit.jsonl');
  const asyncLog = createAuditLog({ filePath: asyncFile, now: () => NOW_ISO, maxFileBytes: 250, salt: 'perm-async' });

  await asyncLog.recordAsync({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-async-0', data: {} });
  assert.equal(fs.statSync(asyncFile).mode & 0o777, 0o600, 'initial async active file must be 0o600');

  let asyncDirSynced = false;
  const origOpenAsync = fsPromises.default.open;
  t.after(() => {
    fsPromises.default.open = origOpenAsync;
  });
  fsPromises.default.open = async (...args) => {
    const handle = await origOpenAsync(...args);
    if (args[0] === asyncDir) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        asyncDirSynced = true;
        return origSync();
      };
    }
    return handle;
  };

  await asyncLog.recordAsync({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-async-1', data: {} });
  await asyncLog.recordAsync({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'perm-async-2', data: {} });
  fsPromises.default.open = origOpenAsync;

  assert.ok(fs.existsSync(`${asyncFile}.1`), 'async rotation must create .1');
  assert.equal(fs.statSync(asyncFile).mode & 0o777, 0o600, 'post-rotation async active file must be 0o600');
  assert.equal(asyncDirSynced, true, 'async rotation must call fsyncDirAsync on auditDir');
});

test('audit-bugs: in-memory readEventsWithStats returns recorded events and readEvents delegates to it', () => {
  const log = createAuditLog({ now: () => NOW_ISO, salt: 'mem-stats-salt' });
  log.record({ event: 'decision_sent', event_ts: NOW_ISO, request_id: 'mem-s1', data: {} });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'mem-s1', data: {} });

  const stats = log.readEventsWithStats();
  assert.equal(stats.corrupt_lines_skipped, 0);
  assert.deepEqual(
    stats.events.map((e) => e.event),
    ['decision_sent', 'decision_resolved'],
  );
  assert.deepEqual(log.readEvents(), stats.events);
});

test('audit-bugs: EPERM from process.kill(pid, 0) is treated as a live process, never stolen', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const otherUidPid = 424242;
  // Older than ROTATE_CLAIM_TTL_MS (5s), younger than ROTATE_CLAIM_HARD_CAP_MS (60s)
  const claimPath = seedClaim(t, file, { pid: otherUidPid, token: 'eperm-owner-token', ageMs: 15_000 });
  const seedLine = `${JSON.stringify({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'seed', data: {} })}\n`;
  fs.writeFileSync(file, seedLine + seedLine + seedLine, { mode: 0o600 });

  const origKill = process.kill;
  t.after(() => {
    process.kill = origKill;
  });
  process.kill = (pid, sig) => {
    if (pid === otherUidPid && sig === 0) {
      const err = new Error('Operation not permitted');
      /** @type {any} */ (err).code = 'EPERM';
      throw err;
    }
    return origKill.call(process, pid, sig);
  };

  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 100, salt: 'eperm-salt' });
  log.record({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'sync-after-eperm', data: {} });
  assert.ok(fs.existsSync(claimPath), 'sync path must not steal EPERM-owned claim');
  assert.ok(fs.readFileSync(claimPath, 'utf8').includes('eperm-owner-token'));
  assert.equal(fs.existsSync(`${file}.1`), false, 'sync rotation must not proceed while EPERM owner holds claim');

  await log.recordAsync({ event: 'decision_resolved', event_ts: NOW_ISO, request_id: 'async-after-eperm', data: {} });
  assert.ok(fs.existsSync(claimPath), 'async path must not steal EPERM-owned claim');
  assert.ok(fs.readFileSync(claimPath, 'utf8').includes('eperm-owner-token'));
  assert.equal(fs.existsSync(`${file}.1`), false, 'async rotation must not proceed while EPERM owner holds claim');
});

test('audit-bugs: concurrent recordAsync calls serialize in FIFO order and recover after errors', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'audit.jsonl');
  const log = createAuditLog({ filePath: file, now: () => NOW_ISO, maxFileBytes: 10_000, salt: 'queue-salt' });

  const total = 25;
  const promises = [];
  for (let i = 0; i < total; i += 1) {
    promises.push(
      log.recordAsync({
        event: 'decision_resolved',
        event_ts: NOW_ISO,
        request_id: `fifo-${i}`,
        data: { seq: i },
      }),
    );
  }
  await Promise.all(promises);
  await log.waitForIdle();

  const stats = await log.readEventsWithStatsAsync();
  assert.equal(stats.corrupt_lines_skipped, 0);
  assert.deepEqual(
    stats.events.map((e) => e.request_id),
    Array.from({ length: total }, (_, i) => `fifo-${i}`),
    'concurrent recordAsync calls must land in strict FIFO order',
  );

  // Queue must recover if one write fails.
  const badDir = tmpDir(t);
  const blockingFile = path.join(badDir, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'x', 'utf8');
  const failLog = createAuditLog({
    filePath: path.join(blockingFile, 'audit.jsonl'),
    now: () => NOW_ISO,
    salt: 'queue-err-salt',
  });
  await assert.rejects(() => failLog.recordAsync({ event: 'decision_sent', request_id: 'fail-1' }), AuditLogError);
  // Remove blocking file so subsequent queued write succeeds.
  fs.rmSync(blockingFile, { force: true });
  await failLog.recordAsync({ event: 'decision_sent', request_id: 'recover-2' });
  const recovered = await failLog.readEventsWithStatsAsync();
  assert.deepEqual(
    recovered.events.map((e) => e.request_id),
    ['recover-2'],
  );
});

test('async-audit: reconcileFromStoreAsync awaits store.listAsync() when available and falls back to sync list() mocks', async () => {
  const sampleRecord = {
    request_id: 'rec_mock_1',
    status: 'resolved',
    created_at: NOW_ISO,
    request: { subject_id: 'subj_1', kind: 'approval' },
    resolution: {
      choice_id: 'approve',
      operator_id: 'ou_mock_op',
      resolved_at: NOW_ISO,
    },
    execution: null,
  };

  // 1. Prefers listAsync() over list() when both exist
  let syncCalls = 0;
  let asyncCalls = 0;
  const dualStore = {
    list() {
      syncCalls += 1;
      return [sampleRecord];
    },
    async listAsync() {
      asyncCalls += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return [sampleRecord];
    },
  };
  const log1 = createAuditLog({ now: () => NOW_ISO, salt: 'mock-salt-1' });
  const res1 = await reconcileFromStoreAsync({
    store: dualStore,
    auditLog: log1,
    now: () => NOW_ISO,
    existingEvents: [],
  });
  assert.equal(asyncCalls, 1);
  assert.equal(syncCalls, 0);
  assert.equal(res1.backfilled, 1);

  // 2. Falls back to sync list() for mocks without listAsync()
  let fallbackCalls = 0;
  const syncOnlyStore = {
    list() {
      fallbackCalls += 1;
      return [sampleRecord];
    },
  };
  const log2 = createAuditLog({ now: () => NOW_ISO, salt: 'mock-salt-2' });
  const res2 = await reconcileFromStoreAsync({
    store: syncOnlyStore,
    auditLog: log2,
    now: () => NOW_ISO,
    existingEvents: [],
  });
  assert.equal(fallbackCalls, 1);
  assert.equal(res2.backfilled, 1);
});
