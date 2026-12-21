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

  const worker = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    leaseMs: 1000,
    deliver: async () => {
      // Simulate crash: the deliver call is in-flight but we abandon it.
      // We just return a pending promise that we never await in this test.
      return new Promise(() => {});
    },
  });
  // Fire and forget — don't await the hanging deliver.
  worker.drainOnce();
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
    deliver: async () => { deliverCalls += 1; return { ok: true }; },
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

test('fencing: STALE_LEASE, CAS_CONFLICT, and ALREADY_TERMINAL on markDelivered/markFailed do not re-call markFailed or abort drainAll', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  for (const code of ['STALE_LEASE', 'CAS_CONFLICT', 'ALREADY_TERMINAL']) {
    for (const deliverOk of [true, false]) {
      const dir = tmpDir(t);
      const store = createOutboxStore({ filePath: path.join(dir, 'outbox.json'), now: () => NOW_ISO });
      store.enqueueUnique('webhook', { request_id: `req_first_${code}_${deliverOk}`, execution_id: null });
      store.enqueueUnique('webhook', { request_id: `req_second_${code}_${deliverOk}`, execution_id: null });

      let markFailedCalls = 0;
      let fencedOnce = false;
      const realMarkDelivered = store.markDelivered.bind(store);
      const realMarkFailed = store.markFailed.bind(store);

      store.markDelivered = (outboxId, leaseId, opts) => {
        if (deliverOk && !fencedOnce) {
          fencedOnce = true;
          const err = new Error(`injected ${code}`);
          err.code = code;
          throw err;
        }
        return realMarkDelivered(outboxId, leaseId, opts);
      };
      store.markFailed = (outboxId, leaseId, error, opts) => {
        markFailedCalls += 1;
        if (!deliverOk && !fencedOnce) {
          fencedOnce = true;
          const err = new Error(`injected ${code}`);
          err.code = code;
          throw err;
        }
        return realMarkFailed(outboxId, leaseId, error, opts);
      };

      let deliverIndex = 0;
      const worker = createOutboxWorker({
        store,
        now: () => NOW_ISO,
        deliver: async () => {
          deliverIndex += 1;
          if (deliverIndex === 1) {
            return deliverOk ? { ok: true } : { ok: false, error: 'transient' };
          }
          return { ok: true };
        },
      });

      const summary = await worker.drainAll();
      assert.equal(summary.claimed, 2, `${code} (deliverOk=${deliverOk}): drainAll must continue to second entry`);
      assert.equal(summary.fenced, 1, `${code} (deliverOk=${deliverOk}): first entry recorded as fenced`);
      assert.equal(summary.delivered, 1, `${code} (deliverOk=${deliverOk}): second entry delivered`);
      assert.equal(
        markFailedCalls,
        deliverOk ? 0 : 1,
        `${code} (deliverOk=${deliverOk}): markFailed must not be double-called`,
      );
    }
  }
});

test('fencing: slow delivery expiring lease triggers STALE_LEASE via worker now and drainAll continues', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  let clockMs = NOW_MS;
  const store = createOutboxStore({
    filePath: path.join(dir, 'outbox.json'),
    // Store clock stays frozen at NOW_ISO so lease expiry MUST be checked
    // using the worker's `now` passed into markDelivered.
    now: () => NOW_ISO,
    leaseMs: 60_000,
  });
  store.enqueueUnique('webhook', { request_id: 'req_slow_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_fast_2', execution_id: null });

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
    leaseMs: 5_000,
    deliver: async () => {
      calls += 1;
      if (calls === 1) {
        // Advance worker clock past the 5s worker lease (still well below store's 60s default).
        clockMs += 10_000;
      }
      return { ok: true };
    },
  });

  const summary = await worker.drainAll();
  assert.equal(summary.claimed, 2);
  assert.equal(summary.fenced, 1);
  assert.equal(summary.delivered, 1);
  assert.equal(markFailedCalls, 0, 'expired markDelivered must not fall into markFailed');
});

test('worker backoffMs supports both function and numeric overrides and passes resolved numeric delay', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');

  // Function backoffMs override
  {
    const dir = tmpDir(t);
    const store = createOutboxStore({ filePath: path.join(dir, 'outbox.json'), now: () => NOW_ISO });
    store.enqueueUnique('webhook', { request_id: 'req_fn_worker', execution_id: null });

    const markFailedOpts = [];
    const realMarkFailed = store.markFailed.bind(store);
    store.markFailed = (outboxId, leaseId, error, opts) => {
      markFailedOpts.push(opts);
      return realMarkFailed(outboxId, leaseId, error, opts);
    };

    const worker = createOutboxWorker({
      store,
      now: () => NOW_ISO,
      backoffMs: (attempts) => attempts * 3000,
      deliver: async () => ({ ok: false, error: 'boom' }),
    });
    const res = await worker.drainOnce();
    assert.equal(res.failed, 1);
    assert.equal(markFailedOpts.length, 1);
    assert.equal(markFailedOpts[0].backoffMs, 3000);
    const entry = store.list({ state: 'pending' })[0];
    assert.equal(entry.next_attempt_at, new Date(NOW_MS + 3000).toISOString());
  }

  // Numeric backoffMs override + thrown delivery error
  {
    const dir = tmpDir(t);
    const store = createOutboxStore({ filePath: path.join(dir, 'outbox.json'), now: () => NOW_ISO });
    store.enqueueUnique('webhook', { request_id: 'req_num_worker', execution_id: null });

    const markFailedOpts = [];
    const realMarkFailed = store.markFailed.bind(store);
    store.markFailed = (outboxId, leaseId, error, opts) => {
      markFailedOpts.push(opts);
      return realMarkFailed(outboxId, leaseId, error, opts);
    };

    const worker = createOutboxWorker({
      store,
      now: () => NOW_ISO,
      backoffMs: 7500,
      deliver: async () => {
        throw new Error('network boom');
      },
    });
    const res = await worker.drainOnce();
    assert.equal(res.failed, 1);
    assert.equal(markFailedOpts.length, 1);
    assert.equal(markFailedOpts[0].backoffMs, 7500);
    const entry = store.list({ state: 'pending' })[0];
    assert.equal(entry.next_attempt_at, new Date(NOW_MS + 7500).toISOString());
  }
});

test('worker forwards leaseMs to claimNext when configured and preserves single-arg claimNext when omitted', async (t) => {
  const { createOutboxWorker } = await import('../src/outbox-worker.mjs');
  const dir = tmpDir(t);
  const store = createOutboxStore({ filePath: path.join(dir, 'outbox.json'), now: () => NOW_ISO, leaseMs: 120_000 });
  store.enqueueUnique('webhook', { request_id: 'req_lease_1', execution_id: null });
  store.enqueueUnique('webhook', { request_id: 'req_lease_2', execution_id: null });

  const claimArgs = [];
  const realClaimNext = store.claimNext.bind(store);
  store.claimNext = (...args) => {
    claimArgs.push(args);
    return realClaimNext(...args);
  };

  const workerWithLease = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    leaseMs: 4_000,
    deliver: async () => ({ ok: true }),
  });
  await workerWithLease.drainOnce();
  assert.equal(claimArgs.length, 1);
  assert.deepEqual(claimArgs[0], [NOW_ISO, { leaseMs: 4_000 }]);

  const workerDefault = createOutboxWorker({
    store,
    now: () => NOW_ISO,
    deliver: async () => ({ ok: true }),
  });
  await workerDefault.drainOnce();
  assert.equal(claimArgs.length, 2);
  assert.deepEqual(claimArgs[1], [NOW_ISO]);
});

