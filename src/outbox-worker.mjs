/**
 * Outbox worker state machine: deterministic backoff, drain loop, dead-letter.
 *
 * Pure orchestration over an `createOutboxStore` instance: `deliver` is the
 * injected Feishu call. No wall-clock reads outside the injected `now`.
 * Worker backoff configuration (baseBackoffMs / maxBackoffMs / backoffMs /
 * clock) is passed straight into `store.markFailed(...)` so it genuinely
 * governs the scheduled `next_attempt_at`.
 */

export class OutboxWorkerError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'OutboxWorkerError';
    if (cause !== undefined) this.cause = cause;
  }
}

export function createOutboxWorker({
  store,
  deliver,
  now = () => new Date().toISOString(),
  nowMs,
  maxAttempts = 8,
  baseBackoffMs = 1000,
  maxBackoffMs = 60_000,
  leaseMs,
  backoffMs: backoffOverride,
  auditLog = null,
} = {}) {
  if (!store || typeof store.claimNext !== 'function') {
    throw new OutboxWorkerError('store must expose claimNext().');
  }
  if (typeof deliver !== 'function') {
    throw new OutboxWorkerError('deliver must be a function.');
  }
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new OutboxWorkerError('maxAttempts must be a positive integer.');
  }
  if (baseBackoffMs !== undefined && (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0)) {
    throw new OutboxWorkerError('baseBackoffMs must be a non-negative number.');
  }
  if (maxBackoffMs !== undefined && (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0)) {
    throw new OutboxWorkerError('maxBackoffMs must be a non-negative number.');
  }

  const nowFn = now;
  const nowMsFn =
    nowMs ??
    (() => {
      const value = nowFn();
      return typeof value === 'number' ? value : Date.parse(value);
    });

  const backoffFn = backoffOverride ?? ((attempts) => Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, attempts - 1)));

  function backoffMs(attempts) {
    return backoffFn(attempts);
  }

  async function deliverEntry(entry) {
    try {
      const result = await deliver(entry);
      if (result && result.ok === true) {
        // R2-B1: pass the claimed entry's generation so completion fencing
        // is strict (never completes on a superseded generation).
        store.markDelivered(entry.outbox_id, entry.lease_id, { generation: entry.generation });
        return 'delivered';
      }
      const error = result?.error ?? 'delivery failed';
      store.markFailed(
        entry.outbox_id,
        entry.lease_id,
        error,
        {
          generation: entry.generation,
          now: nowFn(),
          baseBackoffMs,
          maxBackoffMs,
          backoffMs: backoffOverride,
          // R2-B1: worker maxAttempts tightens the effective bound —
          // min(entry.max_attempts, workerMaxAttempts).
          maxAttempts: maxAttempts === undefined ? undefined : maxAttempts,
        },
      );
      return 'failed';
    } catch (error) {
      store.markFailed(
        entry.outbox_id,
        entry.lease_id,
        error?.message ?? String(error),
        {
          generation: entry.generation,
          now: nowFn(),
          baseBackoffMs,
          maxBackoffMs,
          backoffMs: backoffOverride,
          maxAttempts: maxAttempts === undefined ? undefined : maxAttempts,
        },
      );
      return 'failed';
    }
  }

  async function drainOnce() {
    const claimed = store.claimNext(nowFn());
    // B1 guard: never deliver a terminal (dead_letter) entry.
    if (!claimed || claimed.state !== 'in_flight') {
      return { claimed: 0, delivered: 0, failed: 0 };
    }
    const outcome = await deliverEntry(claimed);
    return {
      claimed: 1,
      delivered: outcome === 'delivered' ? 1 : 0,
      failed: outcome === 'failed' ? 1 : 0,
      outbox_id: claimed.outbox_id,
    };
  }

  async function drainAll({ signal } = {}) {
    const summary = { claimed: 0, delivered: 0, failed: 0, dead_lettered: 0, skipped_future: 0, cancelled: false };
    for (;;) {
      if (signal?.aborted) {
        summary.cancelled = true;
        break;
      }
      const before = store.status();
      const attempt = await drainOnce();
      if (attempt.claimed === 0) {
        // Entries still pending but not claimable = future-dated (backoff).
        summary.skipped_future = before.pending;
        break;
      }
      summary.claimed += attempt.claimed;
      summary.delivered += attempt.delivered;
      summary.failed += attempt.failed;
      // Dead-letters are visible via status(); detect transitions.
      const after = store.status();
      if (after.dead_letter > before.dead_letter) {
        summary.dead_lettered += after.dead_letter - before.dead_letter;
      }
      if (signal?.aborted) {
        summary.cancelled = true;
        break;
      }
      // Safety valve: never loop forever on a store that keeps re-claiming.
      if (summary.claimed > 10_000) break;
    }
    return summary;
  }

  return {
    drainOnce,
    drainAll,
    drain: drainAll,
    backoffMs,
  };
}
