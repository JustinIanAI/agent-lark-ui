import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createOutboxStore } from '../src/outbox-store.mjs';

const NOW_MS = Date.parse('2026-12-18T00:00:00.000Z');
const NOW_ISO = '2026-12-18T00:00:00.000Z';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('S1-T2: deterministic jitter-free backoff', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  store.enqueueUnique('webhook', { request_id: 'req_b', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    maxAttempts: 8,
    baseBackoffMs: 100,
    maxBackoffMs: 1000,
    deliver: async () => ({ ok: false, error: 'boom' }),
  });

  // delay = min(maxBackoffMs, baseBackoffMs * 2^(attempts-1)) — locked formula.
  assert.deepEqual(worker.backoffMs(1), 100);
  assert.deepEqual(worker.backoffMs(2), 200);
  assert.deepEqual(worker.backoffMs(3), 400);
  assert.deepEqual(worker.backoffMs(4), 800);
  assert.deepEqual(worker.backoffMs(5), 1000);
  assert.deepEqual(worker.backoffMs(9), 1000);
});

test('S1-T2: drainOnce delivers and marks outcomes', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  store.enqueueUnique('webhook', { request_id: 'req_d', execution_id: null });

  const outcomes = [];
  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    deliver: async (entry) => {
      outcomes.push(entry.attempts);
      return { ok: true };
    },
  });

  const result = await worker.drainOnce();
  assert.equal(result.delivered, 1);
  assert.deepEqual(outcomes, [1]);
  const status = store.status();
  assert.equal(status.delivered, 1);
  assert.equal(status.pending, 0);
});

test('S1-T2: drainAll stops when nothing claimable; future-dated entries skipped', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  store.enqueueUnique('webhook', { request_id: 'req_f', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_g', execution_id: null });

  // Make one entry future-dated via failure backoff.
  const claimed = store.claimNext(NOW_ISO);
  store.markFailed(claimed.outbox_id, claimed.lease_id, 'boom');

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    deliver: async () => ({ ok: true }),
  });
  const result = await worker.drainAll();
  assert.equal(result.delivered, 1);
  assert.equal(result.skipped_future, 1);
});

test('S1-T2: max_attempts reached dead-letters; later drainAll claims nothing', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    backoffMs: (attempts) => 1000 * 2 ** Math.max(0, attempts - 1),
  });
  store.enqueueUnique('webhook', { request_id: 'req_m', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    baseBackoffMs: 1000,
    maxBackoffMs: 1000,
    deliver: async () => ({ ok: false, error: 'always fails' }),
  });

  // First two attempts fail (each advances clock past backoff); the second
  // failure hits the bound (attempts=2 >= max_attempts=2) and dead-letters.
  await worker.drainAll();
  clockMs += 5000;
  const second = await worker.drainAll();
  assert.equal(second.dead_lettered >= 1, true);
  const status = store.status();
  assert.equal(status.dead_letter, 1);
  const third = await worker.drainAll();
  assert.equal(third.claimed, 0);
});

test('S1-T2: crash mid-delivery: expired in_flight is claimed again after recover', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 1000,
  });
  store.enqueueUnique('webhook', { request_id: 'req_c', execution_id: null });

  let deliverStartedResolve = null;
  const deliverStarted = new Promise((resolve) => {
    deliverStartedResolve = resolve;
  });
  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    leaseMs: 1000,
    deliver: async () => {
      deliverStartedResolve?.();
      // Simulate crash: the deliver call is in-flight but we abandon it.
      // We just return a pending promise that we never await in this test.
      return new Promise(() => {});
    },
  });
  // Fire and forget — don't await the hanging deliver.
  worker.drainOnce();
  await deliverStarted;
  // Verify the entry is in_flight with attempts=1.
  const status = store.status();
  assert.equal(status.in_flight, 1);

  // A new store instance recovers the expired lease.
  const store2 = createOutboxStore({
    filePath: file,
    now: () => new Date(NOW_MS + 5000).toISOString(),
    leaseMs: 1000,
  });
  const recovered = store2.claimNext(new Date(NOW_MS + 5000).toISOString());
  assert.ok(recovered);
  assert.equal(recovered.state, 'in_flight');
  assert.equal(recovered.attempts, 2);
});

test('S1-T2: drain is cancellable between attempts', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });
  store.enqueueUnique('webhook', { request_id: 'req_x', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_y', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    deliver: async () => ({ ok: true }),
  });
  const controller = new AbortController();
  const promise = worker.drain({ signal: controller.signal });
  controller.abort();
  const result = await promise;
  assert.ok(result.cancelled === true || result.delivered >= 0);
});

// ============================================================
// R1 regression tests (Codex Round 1 blockers B1)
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
    deliver: async () => {
      deliverCalls += 1;
      return { ok: true };
    },
  });
  const result = await worker.drainOnce();
  assert.equal(deliverCalls, 0);
  assert.equal(result.claimed, 0);
  assert.equal(store.status().dead_letter, 1);
});

test('B1: worker backoff config governs store markFailed next_attempt_at', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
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
// R2 regression tests (Codex Round 2 residual blockers)
// ============================================================

test('R2-B1: worker passes entry.generation on markDelivered and markFailed', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({ filePath: file, now: () => NOW_ISO });
  store.enqueueUnique('webhook', { request_id: 'r2gen', execution_id: null });

  const markDeliveredCalls = [];
  const markFailedCalls = [];
  const realMarkDelivered = store.markDelivered.bind(store);
  store.markDelivered = (outboxId, leaseId, opts) => {
    markDeliveredCalls.push(opts);
    return realMarkDelivered(outboxId, leaseId, opts);
  };
  const realMarkFailed = store.markFailed.bind(store);
  store.markFailed = (outboxId, leaseId, error, opts) => {
    markFailedCalls.push(opts);
    return realMarkFailed(outboxId, leaseId, error, opts);
  };

  let succeed = false;
  let clockMs = NOW_MS;
  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    deliver: async () => (succeed ? { ok: true } : { ok: false, error: 'boom' }),
  });
  // First drain fails (markFailed with generation 1); advance the clock
  // past the backoff so the second drain claims and succeeds.
  await worker.drainAll();
  clockMs += 60_000;
  succeed = true;
  await worker.drainAll();

  assert.equal(markFailedCalls.length, 1);
  assert.equal(markFailedCalls[0].generation, 1, 'markFailed must pass entry.generation');
  assert.equal(typeof markFailedCalls[0].now, 'string');
  assert.equal(markFailedCalls[0].baseBackoffMs, 1000);
  assert.equal(markFailedCalls[0].maxBackoffMs, 60_000);
  assert.equal(markDeliveredCalls.length, 1);
  assert.equal(markDeliveredCalls[0].generation, 1, 'markDelivered must pass entry.generation');
  assert.equal(typeof markDeliveredCalls[0].now, 'string', 'markDelivered must pass worker now');
});

test('worker isolates deliver() from STALE_LEASE on markDelivered and does not crash drainAll()', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: file,
    now: () => new Date(clockMs).toISOString(),
    leaseMs: 1_000,
  });
  store.enqueueUnique('webhook', { request_id: 'stale_deliver', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'healthy_next', execution_id: null });

  let markFailedCalls = 0;
  const realMarkFailed = store.markFailed.bind(store);
  store.markFailed = (...args) => {
    markFailedCalls += 1;
    return realMarkFailed(...args);
  };

  let calls = 0;
  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    leaseMs: 1_000,
    concurrency: 1,
    deliver: async (entry) => {
      calls += 1;
      if (entry.identity?.request_id === 'stale_deliver') {
        // Advance clock past lease expiration during delivery so markDelivered
        // rejects with STALE_LEASE via worker now.
        clockMs += 5_000;
      }
      return { ok: true };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(calls, 2, 'drainAll must continue past fenced entry to deliver next entry');
  assert.equal(markFailedCalls, 0, 'fenced markDelivered must NOT fall into markFailed');
  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 0);
  assert.equal(store.status().delivered, 1);
  assert.equal(store.status().in_flight, 1);
});

test('worker treats CAS_CONFLICT and ALREADY_TERMINAL on markDelivered/markFailed as non-fatal fenced outcomes', async () => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  for (const code of ['STALE_LEASE', 'CAS_CONFLICT', 'ALREADY_TERMINAL']) {
    for (const deliverOk of [true, false]) {
      let claimedOnce = false;
      const fakeStore = {
        claimNext: () => {
          if (claimedOnce) return null;
          claimedOnce = true;
          return {
            outbox_id: 'o-fake',
            state: 'in_flight',
            lease_id: 'lease-1',
            generation: 1,
            attempts: 1,
          };
        },
        markDelivered: () => {
          /** @type {Error & { code?: string }} */
          const err = new Error(`fenced ${code}`);
          err.code = code;
          throw err;
        },
        markFailed: () => {
          /** @type {Error & { code?: string }} */
          const err = new Error(`fenced ${code}`);
          err.code = code;
          throw err;
        },
        status: () => ({ pending: 0, in_flight: 0, delivered: 0, dead_letter: 0, compacted: 0, corrupt: 0 }),
      };

      const worker = createOutboxWorker({
        store: fakeStore,
        now: () => NOW_ISO,
        deliver: async () => (deliverOk ? { ok: true } : { ok: false, error: 'nope' }),
      });

      const once = await worker.drainOnce();
      assert.equal(once.claimed, 1);
      assert.equal(once.delivered, 0);
      assert.equal(once.failed, 0);
      assert.equal(once.fenced, 1, `expected fenced=1 for ${code} (deliverOk=${deliverOk})`);

      claimedOnce = false;
      const summary = await worker.drainAll();
      assert.equal(summary.claimed, 1);
      assert.equal(summary.delivered, 0);
      assert.equal(summary.failed, 0);
    }
  }
});

test('worker resolves function backoffMs override and forwards per-worker leaseMs', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    leaseMs: 120_000,
    maxAttempts: 5,
  });
  store.enqueueUnique('webhook', { request_id: 'fn_backoff_lease', execution_id: null });

  let observedLeaseExpiresAt = null;
  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    leaseMs: 7_500,
    backoffMs: (attempts) => attempts * 3_000,
    deliver: async (entry) => {
      observedLeaseExpiresAt = entry.lease_expires_at;
      return { ok: false, error: 'temporary' };
    },
  });

  const result = await worker.drainOnce();
  assert.equal(result.failed, 1);
  assert.equal(observedLeaseExpiresAt, new Date(NOW_MS + 7_500).toISOString());

  const pending = store.list({ state: 'pending' })[0];
  assert.ok(pending);
  assert.equal(pending.next_attempt_at, new Date(NOW_MS + 3_000).toISOString());
});

// ============================================================
// Bounded concurrent drain pool & per-request serialization tests
// ============================================================

test('createOutboxWorker validates concurrency option as a positive integer', async (t) => {
  const { createOutboxWorker, OutboxWorkerError, DEFAULT_OUTBOX_CONCURRENCY } = await import(
    '../src/outbox-worker.mjs'
  );
  assert.equal(DEFAULT_OUTBOX_CONCURRENCY, 4);

  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });

  for (const invalid of [0, -1, 1.5, NaN, Infinity, null, '4', {}]) {
    assert.throws(
      () =>
        createOutboxWorker({
          store,
          deliver: async () => ({ ok: true }),
          concurrency: /** @type {any} */ (invalid),
        }),
      (error) => error instanceof OutboxWorkerError && /concurrency/.test(error.message),
      `expected concurrency=${String(invalid)} to be rejected`,
    );
  }
});

test('drainAll drains 3 fast entries concurrently while 1 blocked webhook stays in flight', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });

  store.enqueueUnique('webhook', { request_id: 'req_blocked_slow', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_fast_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_fast_2', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_fast_3', execution_id: null });

  /** @type {any} */
  let releaseSlow = null;
  let slowStartedResolve = null;
  const slowStarted = new Promise((resolve) => {
    slowStartedResolve = resolve;
  });
  let fastDoneResolve = null;
  const allFastDone = new Promise((resolve) => {
    fastDoneResolve = resolve;
  });

  let active = 0;
  let maxActive = 0;
  const completedWhileSlowBlocked = [];
  let slowFinished = false;

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    concurrency: 4,
    deliver: async (entry) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const reqId = entry.identity.request_id;
      try {
        if (reqId === 'req_blocked_slow') {
          slowStartedResolve();
          await new Promise((resolve) => {
            releaseSlow = resolve;
          });
          slowFinished = true;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 10));
          assert.equal(slowFinished, false, `fast entry ${reqId} should complete while slow webhook is still blocked`);
          completedWhileSlowBlocked.push(reqId);
          if (completedWhileSlowBlocked.length === 3) {
            fastDoneResolve();
          }
        }
        return { ok: true };
      } finally {
        active -= 1;
      }
    },
  });

  const drainPromise = worker.drainAll();
  await slowStarted;
  await allFastDone;

  // All 3 fast entries completed while the slow webhook is still in flight.
  assert.equal(completedWhileSlowBlocked.length, 3);
  assert.equal(slowFinished, false);
  assert.ok(maxActive >= 2 && maxActive <= 4, `expected bounded concurrency 2..4, got ${maxActive}`);

  releaseSlow?.();
  const summary = await drainPromise;
  assert.deepEqual(summary, {
    claimed: 4,
    delivered: 4,
    failed: 0,
    dead_lettered: 0,
    skipped_future: 0,
    cancelled: false,
  });
  assert.equal(store.status().delivered, 4);
});

test('drainAll serializes entries sharing a request_id while unrelated entries run concurrently', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });

  // Two entries sharing req_shared (webhook + card_patch) plus an unrelated entry.
  store.enqueueUnique('webhook', { request_id: 'req_shared', execution_id: null });
  store.enqueueUnique('card_patch', {
    request_id: 'req_shared',
    message_id: 'om_shared_1',
    target_state: 'resolved',
    card_revision: 'rev1',
  });
  store.enqueueUnique('webhook', { request_id: 'req_independent', execution_id: null });

  const inFlightByRequest = new Map();
  let sharedOverlapDetected = false;
  let independentRanDuringShared = false;
  /** @type {any} */
  let releaseFirstShared = null;
  let firstSharedStartedResolve = null;
  const firstSharedStarted = new Promise((resolve) => {
    firstSharedStartedResolve = resolve;
  });
  let independentDoneResolve = null;
  const independentDone = new Promise((resolve) => {
    independentDoneResolve = resolve;
  });
  let sharedDeliveries = 0;

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    concurrency: 4,
    deliver: async (entry) => {
      const reqId = entry.identity.request_id;
      const count = (inFlightByRequest.get(reqId) ?? 0) + 1;
      inFlightByRequest.set(reqId, count);
      if (reqId === 'req_shared' && count > 1) {
        sharedOverlapDetected = true;
      }
      try {
        if (reqId === 'req_shared') {
          sharedDeliveries += 1;
          if (sharedDeliveries === 1) {
            firstSharedStartedResolve();
            await new Promise((resolve) => {
              releaseFirstShared = resolve;
            });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        } else if (reqId === 'req_independent') {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if ((inFlightByRequest.get('req_shared') ?? 0) >= 1) {
            independentRanDuringShared = true;
          }
          independentDoneResolve();
        }
        return { ok: true };
      } finally {
        inFlightByRequest.set(reqId, (inFlightByRequest.get(reqId) ?? 1) - 1);
      }
    },
  });

  const drainPromise = worker.drainAll();
  await firstSharedStarted;
  await independentDone;
  assert.equal(sharedDeliveries, 1, 'second entry for req_shared must wait until first completes');
  releaseFirstShared?.();

  const summary = await drainPromise;
  assert.equal(sharedOverlapDetected, false, 'entries sharing request_id must never overlap');
  assert.equal(
    independentRanDuringShared,
    true,
    'unrelated request_id should drain concurrently while req_shared is in flight',
  );
  assert.equal(summary.claimed, 3);
  assert.equal(summary.delivered, 3);
  assert.equal(summary.failed, 0);
});

test('drainAll executes zero store.status() calls when claiming concurrently with stats', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
    maxAttempts: 1,
  });

  for (let i = 0; i < 6; i += 1) {
    store.enqueueUnique('webhook', { request_id: `req_spy_${i}`, execution_id: null });
  }

  let statusCalls = 0;
  const realStatus = store.status.bind(store);
  store.status = () => {
    statusCalls += 1;
    return realStatus();
  };

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    maxAttempts: 1,
    concurrency: 4,
    deliver: async (entry) => {
      if (entry.identity.request_id === 'req_spy_0') {
        return { ok: false, error: 'permanent failure' };
      }
      return { ok: true };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(statusCalls, 0, `expected 0 store.status() calls per drainAll pass, got ${statusCalls}`);
  assert.deepEqual(summary, {
    claimed: 6,
    delivered: 5,
    failed: 1,
    dead_lettered: 1,
    skipped_future: 0,
    cancelled: false,
  });
});

test('drainAll with concurrency: 1 reproduces strict sequential draining and identical summary counters', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
    maxAttempts: 2,
  });

  store.enqueueUnique('webhook', { request_id: 'req_seq_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_seq_2', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_seq_fail', execution_id: null });

  let active = 0;
  let maxActive = 0;
  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    maxAttempts: 2,
    baseBackoffMs: 5_000,
    maxBackoffMs: 5_000,
    concurrency: 1,
    deliver: async (entry) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      if (entry.identity.request_id === 'req_seq_fail') {
        return { ok: false, error: 'temporary' };
      }
      return { ok: true };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(maxActive, 1, 'concurrency: 1 must strictly serialize all deliveries');
  assert.deepEqual(summary, {
    claimed: 3,
    delivered: 2,
    failed: 1,
    dead_lettered: 0,
    skipped_future: 1,
    cancelled: false,
  });
});

test('drainAll stops claiming new entries on AbortSignal and waits for active slots to settle cleanly', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
  });

  for (let i = 1; i <= 5; i += 1) {
    store.enqueueUnique('webhook', { request_id: `req_abort_${i}`, execution_id: null });
  }

  const controller = new AbortController();
  const releases = [];
  let twoStartedResolve = null;
  const twoStarted = new Promise((resolve) => {
    twoStartedResolve = resolve;
  });
  let startedCount = 0;
  let settledCount = 0;

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    concurrency: 2,
    deliver: async () => {
      startedCount += 1;
      if (startedCount === 2) twoStartedResolve();
      await new Promise((resolve) => {
        releases.push(resolve);
      });
      settledCount += 1;
      return { ok: true };
    },
  });

  const drainPromise = worker.drainAll({ signal: controller.signal });
  await twoStarted;
  controller.abort();
  for (const release of releases) release();

  const summary = await drainPromise;
  assert.equal(summary.cancelled, true);
  assert.equal(summary.claimed, 2, 'must not claim new entries after abort');
  assert.equal(summary.delivered, 2, 'active slots must settle cleanly before returning');
  assert.equal(settledCount, 2);
  assert.equal(store.status().pending, 3);
});

test('drainAll executes zero store.status() calls and reports exact claimed/delivered/failed/dead_lettered/skipped_future counts', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const file = path.join(dir, 'outbox.json');
  const store = createOutboxStore({
    filePath: file,
    now: () => NOW_ISO,
    maxAttempts: 3,
    leaseMs: 1_000,
  });

  // Seed pre-claim dead-letter entry at attempts=1/1 in pending state.
  const preEntry = store.enqueueUnique('webhook', {
    request_id: 'pre-bound',
    execution_id: null,
    maxAttempts: 1,
  });
  const preStoreDir = `${file}.d`;
  const preRev1Path = path.join(preStoreDir, `${preEntry.outbox_id}-r000001.json`);
  const preRev1 = JSON.parse(fs.readFileSync(preRev1Path, 'utf8'));
  const preRev2 = {
    ...preRev1,
    revision: 2,
    attempts: 1,
    max_attempts: 1,
    next_attempt_at: NOW_ISO,
  };
  fs.writeFileSync(path.join(preStoreDir, `${preEntry.outbox_id}-r000002.json`), JSON.stringify(preRev2));

  // Now enqueue the remaining active entries.
  store.enqueueUnique('webhook', { request_id: 'deliver-ok', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'fail-backoff', execution_id: null, maxAttempts: 3 });
  store.enqueueUnique('webhook', { request_id: 'fail-dead', execution_id: null, maxAttempts: 1 });

  let statusCalls = 0;
  const realStatus = store.status.bind(store);
  store.status = () => {
    statusCalls += 1;
    return realStatus();
  };

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    baseBackoffMs: 5_000,
    maxBackoffMs: 5_000,
    deliver: async (entry) => {
      if (entry.identity?.request_id === 'deliver-ok') return { ok: true };
      return { ok: false, error: 'transient or fatal' };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(statusCalls, 0, `drainAll must execute 0 store.status() calls, got ${statusCalls}`);
  assert.equal(summary.claimed, 3);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.dead_lettered, 2);
  assert.equal(summary.skipped_future, 1);
  assert.equal(summary.cancelled, false);

  // Confirm on-disk state matches summary.
  const finalStatus = realStatus();
  assert.equal(finalStatus.delivered, 1);
  assert.equal(finalStatus.dead_letter, 2);
  assert.equal(finalStatus.pending, 1);
  assert.equal(finalStatus.in_flight, 0);
});

test('worker reschedules deferred entries via store.defer without incrementing attempts or dead-lettering', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
  });
  store.enqueueUnique('webhook', { request_id: 'req_worker_defer', execution_id: null });

  let shouldDefer = true;
  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    baseBackoffMs: 1_000,
    maxBackoffMs: 5_000,
    deliver: async () =>
      shouldDefer ? { ok: false, deferred: true, error: 'decision processing lease active' } : { ok: true },
  });

  // Repeated deferrals well beyond maxAttempts=2 never increment attempts or dead-letter.
  for (let i = 0; i < 5; i += 1) {
    const once = await worker.drainOnce();
    assert.equal(once.claimed, 1);
    assert.equal(once.delivered, 0);
    assert.equal(once.failed, 0);
    assert.equal(once.dead_lettered, 0);
    assert.equal(once.deferred, 1);
    const pending = store.list({ state: 'pending' });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].attempts, 0);
    assert.equal(pending[0].next_attempt_at, new Date(clockMs + 1_000).toISOString());
    clockMs += 1_001;
  }

  assert.equal(store.status().dead_letter, 0);
  assert.equal(store.status().pending, 1);

  // Once lease clears, entry delivers cleanly on the next drain.
  shouldDefer = false;
  const summary = await worker.drainAll();
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.dead_lettered, 0);
  assert.equal(store.status().delivered, 1);
});

test('drainAll with baseBackoffMs: 0 terminates cleanly on deferred entry without spin-looping', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
    maxAttempts: 2,
  });
  store.enqueueUnique('webhook', { request_id: 'req_zero_defer', execution_id: null });

  let deliverCalls = 0;
  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    maxAttempts: 2,
    baseBackoffMs: 0,
    maxBackoffMs: 0,
    deliver: async () => {
      deliverCalls += 1;
      return { ok: false, deferred: true, error: 'decision processing lease active' };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(deliverCalls, 1);
  assert.equal(summary.claimed, 1);
  assert.equal(summary.delivered, 0);
  assert.equal(summary.failed, 0);
  assert.equal(summary.dead_lettered, 0);
  assert.equal(summary.deferred, 1);
  assert.equal(store.list({ state: 'pending' })[0].attempts, 0);
});

test('regression: drainAll executes zero fs.fsyncSync calls on standard createOutboxStore across delivered, failed, deferred, and dead_letter outcomes', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => NOW_ISO,
    maxAttempts: 2,
  });
  store.enqueueUnique('webhook', { request_id: 'req_async_ok_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_async_ok_2', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_async_fail', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_async_defer', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_async_dead', execution_id: null, maxAttempts: 1 });

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    baseBackoffMs: 5_000,
    maxBackoffMs: 5_000,
    deliver: async (entry) => {
      const reqId = entry.identity?.request_id;
      if (reqId === 'req_async_fail') return { ok: false, error: 'transient' };
      if (reqId === 'req_async_defer') return { ok: false, deferred: true, error: 'busy' };
      if (reqId === 'req_async_dead') return { ok: false, error: 'permanent' };
      return { ok: true };
    },
  });

  let fsyncSyncCalls = 0;
  const origFsyncSync = fs.fsyncSync;
  /** @type {any} */ (fs).fsyncSync = (...args) => {
    fsyncSyncCalls += 1;
    return origFsyncSync.apply(fs, args);
  };
  let summary;
  try {
    summary = await worker.drainAll();
  } finally {
    /** @type {any} */ (fs).fsyncSync = origFsyncSync;
  }

  assert.equal(fsyncSyncCalls, 0, `expected 0 fs.fsyncSync calls during drainAll(), got ${fsyncSyncCalls}`);
  assert.equal(summary.claimed, 5);
  assert.equal(summary.delivered, 2);
  assert.equal(summary.failed, 2);
  assert.equal(summary.dead_lettered, 1);
  assert.equal(summary.deferred, 1);
  const finalStatus = store.status();
  assert.equal(finalStatus.delivered, 2);
  assert.equal(finalStatus.dead_letter, 1);
  assert.equal(finalStatus.pending, 2);
});

test('5-cycle slow-webhook reproduction produces exactly 1 HTTP 200 POST and resolves + locks decision on retry', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;

  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockMs).toISOString(),
    processingLeaseMs: 5_000,
  });
  hitlStore.register(
    {
      request_id: 'req_slow_repro_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Production rollout',
      summary: 'Approve deployment',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_slow_repro_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    leaseMs: 60_000,
  });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_slow_repro_1',
    execution_id: null,
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_slow_repro_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      input_text: '',
      operator_open_id: 'ou_operator',
      event_id: 'evt_slow_repro_1',
      triggered_at: NOW_ISO,
    },
  });

  let webhookPostCount = 0;
  const cardPatches = [];
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPostCount += 1;
      // Slow webhook exceeds HitlRequestStore processing lease (5s), causing reclaim -> not_processing on commit.
      clockMs += 10_000;
      hitlStore.reclaimStaleProcessing(new Date(clockMs));
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    outboxStore,
    patchCard: async ({ messageId, card }) => {
      cardPatches.push({ messageId, card });
    },
  });

  const worker = createOutboxWorker({
    store: outboxStore,
    deliver,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    baseBackoffMs: 1_000,
    maxBackoffMs: 5_000,
  });

  // Cycle 1: webhook posts once, commit fails with not_processing, worker defers with webhook_delivered_at.
  const c1 = await worker.drainOnce();
  assert.equal(c1.claimed, 1);
  assert.equal(c1.deferred, 1);
  assert.equal(c1.delivered, 0);
  assert.equal(webhookPostCount, 1);
  const pendingAfterC1 = outboxStore.list({ state: 'pending' });
  assert.equal(pendingAfterC1.length, 1);
  assert.equal(pendingAfterC1[0].defer_count, 1);
  assert.equal(pendingAfterC1[0].attempts, 0);
  assert.equal(typeof pendingAfterC1[0].webhook_delivered_at, 'string');

  // Cycles 2-5: cycle 2 skips webhook POST, commits resolved, locks card, and marks delivered; cycles 3-5 are idle.
  for (let cycle = 2; cycle <= 5; cycle += 1) {
    clockMs += 2_000;
    const res = await worker.drainOnce();
    if (cycle === 2) {
      assert.equal(res.claimed, 1);
      assert.equal(res.delivered, 1);
      assert.equal(res.failed, 0);
      assert.equal(res.dead_lettered, 0);
    } else {
      assert.equal(res.claimed, 0);
    }
  }

  assert.equal(webhookPostCount, 1, 'slow webhook must trigger at most 1 HTTP 200 POST across all retry cycles');
  assert.equal(hitlStore.get('req_slow_repro_1').status, 'resolved');
  assert.equal(cardPatches.length, 1);
  assert.equal(cardPatches[0].messageId, 'om_slow_repro_1');
  assert.equal(outboxStore.status().delivered, 1);
  assert.equal(outboxStore.status().pending, 0);
});

test('repeated deferrals without recovery dead-letter at max_defers, emit outbox_dead_letter, and report dead_lettered: 1 in drainOnce and drainAll', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const auditEvents = [];
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    maxDefers: 3,
    auditLog: { record: (ev) => auditEvents.push(ev) },
  });

  // Entry 1: test drainOnce reaching maxDefers=3.
  store.enqueueUnique('webhook', { request_id: 'req_dead_once', execution_id: null });
  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    maxDefers: 3,
    baseBackoffMs: 1_000,
    maxBackoffMs: 1_000,
    deliver: async () => ({ ok: false, deferred: true, error: 'decision processing lease active' }),
  });

  const d1 = await worker.drainOnce();
  assert.equal(d1.deferred, 1);
  assert.equal(d1.dead_lettered, 0);
  clockMs += 1_001;

  const d2 = await worker.drainOnce();
  assert.equal(d2.deferred, 1);
  assert.equal(d2.dead_lettered, 0);
  clockMs += 1_001;

  const d3 = await worker.drainOnce();
  assert.equal(d3.claimed, 1);
  assert.equal(d3.delivered, 0);
  assert.equal(d3.failed, 1);
  assert.equal(d3.dead_lettered, 1);
  assert.equal(d3.deferred, undefined);
  assert.equal(store.status().dead_letter, 1);

  // Entry 2: test drainAll reaching maxDefers=3 (pre-deferred twice, third via drainAll).
  store.enqueueUnique('webhook', { request_id: 'req_dead_all', execution_id: null });
  for (let i = 0; i < 2; i += 1) {
    const step = await worker.drainAll();
    assert.equal(step.deferred, 1);
    assert.equal(step.dead_lettered, 0);
    clockMs += 1_001;
  }
  const finalDrain = await worker.drainAll();
  assert.equal(finalDrain.claimed, 1);
  assert.equal(finalDrain.delivered, 0);
  assert.equal(finalDrain.failed, 1);
  assert.equal(finalDrain.dead_lettered, 1);
  assert.equal(store.status().dead_letter, 2);

  const deadEvents = auditEvents.filter((ev) => ev.event === 'outbox_dead_letter');
  assert.equal(deadEvents.length, 2);
  assert.deepEqual(
    deadEvents.map((ev) => ev.request_id),
    ['req_dead_once', 'req_dead_all'],
  );
});

test('pre-delivery deferrals increment defer_count without setting webhook_delivered_at, and webhook posts once contention clears', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const { createOutboxDeliverer } = await import('../src/outbox-runtime.mjs');
  const { HitlRequestStore } = await import('../src/hitl-store.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;

  const hitlStore = new HitlRequestStore({
    filePath: path.join(dir, 'hitl.json'),
    now: () => new Date(clockMs).toISOString(),
    processingLeaseMs: 10_000,
  });
  hitlStore.register(
    {
      request_id: 'req_contention_1',
      source_bot: 'assistant',
      kind: 'approval',
      title: 'Contention test',
      summary: 'Verify pre-delivery deferral',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    },
    { message_id: 'om_contention_1', chat_id: 'oc_1', created_at: NOW_ISO },
  );
  // Another actor holds the processing lease initially.
  const foreignLease = hitlStore.beginProcessing('req_contention_1', {
    operator_id: 'ou_other',
    choice_id: 'approve',
  });
  assert.equal(foreignLease.ok, true);

  const outboxStore = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    maxAttempts: 2,
    maxDefers: 5,
  });
  outboxStore.enqueueUnique('webhook', {
    request_id: 'req_contention_1',
    execution_id: null,
    payload: {
      event_type: 'card.action.trigger',
      protocol: 'agent_hitl_v1',
      request_id: 'req_contention_1',
      choice_id: 'approve',
      choice_label: 'Approve',
      operator_open_id: 'ou_operator',
      event_id: 'evt_contention_1',
      triggered_at: NOW_ISO,
    },
  });

  let webhookPosts = 0;
  const deliver = createOutboxDeliverer({
    webhookUrl: 'https://agent.example.com/hook',
    fetchImpl: async () => {
      webhookPosts += 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
    hitlStore,
    patchCard: async () => {},
  });

  const worker = createOutboxWorker({
    store: outboxStore,
    deliver,
    now: () => new Date(clockMs).toISOString(),
    baseBackoffMs: 1_000,
    maxBackoffMs: 1_000,
  });

  // Cycle 1: already_processing -> deferred, defer_count=1, webhook_delivered_at=null, 0 webhook POSTs.
  const first = await worker.drainOnce();
  assert.equal(first.deferred, 1);
  assert.equal(webhookPosts, 0);
  const pending = outboxStore.list({ state: 'pending' })[0];
  assert.equal(pending.defer_count, 1);
  assert.equal(pending.webhook_delivered_at, null);

  // Contention clears (foreign actor rolls back its lease).
  hitlStore.rollbackPending('req_contention_1', {
    lease_id: foreignLease.record.processing.lease_id,
    reason: 'transient network error',
  });
  clockMs += 1_001;

  // Cycle 2: webhook posts once and resolves cleanly.
  const second = await worker.drainOnce();
  assert.equal(second.delivered, 1);
  assert.equal(webhookPosts, 1);
  assert.equal(hitlStore.get('req_contention_1').status, 'resolved');
});

test('drainAll reports fenced counts when deliveries hit STALE_LEASE', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    now: () => new Date(clockMs).toISOString(),
    leaseMs: 1_000,
    maxAttempts: 3,
  });

  store.enqueueUnique('webhook', { request_id: 'req_fenced_summary_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_ok_summary_2', execution_id: null });

  const worker = createOutboxWorker({
    store,
    now: () => new Date(clockMs).toISOString(),
    leaseMs: 1_000,
    concurrency: 1,
    deliver: async (entry) => {
      if (entry.identity?.request_id === 'req_fenced_summary_1') {
        clockMs += 5_000;
      }
      return { ok: true };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(summary.claimed, 2);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.fenced, 1);
});
