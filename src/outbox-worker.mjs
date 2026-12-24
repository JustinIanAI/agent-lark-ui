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
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OutboxWorkerError';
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
  if (leaseMs !== undefined && (!Number.isFinite(leaseMs) || leaseMs <= 0)) {
    throw new OutboxWorkerError('leaseMs must be a positive number.');
  }
  if (
    backoffOverride !== undefined &&
    typeof backoffOverride !== 'function' &&
    (!Number.isFinite(backoffOverride) || backoffOverride < 0)
  ) {
    throw new OutboxWorkerError('backoffMs must be a function or a non-negative number.');
  }

  const FENCED_ERROR_CODES = new Set(['STALE_LEASE', 'CAS_CONFLICT', 'ALREADY_TERMINAL']);
  function isFencedError(error) {
    return Boolean(error && typeof error.code === 'string' && FENCED_ERROR_CODES.has(error.code));
  }

  const nowFn = now;
  const nowMsFn =
    nowMs ??
    (() => {
      const value = nowFn();
      return typeof value === 'number' ? value : Date.parse(value);
    });

  const backoffFn =
    typeof backoffOverride === 'function'
      ? backoffOverride
      : typeof backoffOverride === 'number'
        ? () => backoffOverride
        : ((attempts) => Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, attempts - 1)));

  function backoffMs(attempts) {
    return backoffFn(attempts);
  }

  async function deliverEntry(entry) {
    let delivered = false;
    let failureError = null;
    try {
      const result = await deliver(entry);
      if (result && result.ok === true) {
        delivered = true;
      } else {
        failureError = result?.error ?? 'delivery failed';
      }
    } catch (error) {
      failureError = error?.message ?? String(error);
    }

    if (delivered) {
      try {
        // R2-B1: pass the claimed entry's generation and worker clock so
        // completion fencing is strict (never completes on a superseded
        // generation or expired lease).
        store.markDelivered(entry.outbox_id, entry.lease_id, {
          generation: entry.generation,
          now: nowFn(),
        });
        return 'delivered';
      } catch (error) {
        if (isFencedError(error)) return 'fenced';
        throw error;
      }
    }

    const resolvedBackoffMs =
      backoffOverride !== undefined ? backoffMs(entry.attempts) : undefined;
    try {
      const updated = store.markFailed(
        entry.outbox_id,
        entry.lease_id,
        failureError,
        {
          generation: entry.generation,
          now: nowFn(),
          baseBackoffMs,
          maxBackoffMs,
          ...(resolvedBackoffMs !== undefined ? { backoffMs: resolvedBackoffMs } : {}),
          // R2-B1: worker maxAttempts tightens the effective bound —
          // min(entry.max_attempts, workerMaxAttempts).
          maxAttempts: maxAttempts === undefined ? undefined : maxAttempts,
        },
      );
      return updated?.state === 'dead_letter' ? 'dead_lettered' : 'failed';
    } catch (error) {
      if (isFencedError(error)) return 'fenced';
      throw error;
    }
  }

  async function drainOnce({ claimStats = null } = {}) {
    const stats = claimStats ?? { deadLettered: 0, skippedFuture: null };
    const claimOpts = {
      ...(leaseMs !== undefined ? { leaseMs } : {}),
      stats,
    };
    const claimed = store.claimNext(nowFn(), claimOpts);
    // B1 guard: never deliver a terminal (dead_letter) entry.
    if (!claimed || claimed.state !== 'in_flight') {
      return {
        claimed: 0,
        delivered: 0,
        failed: 0,
        dead_lettered: stats.deadLettered,
        fenced: 0,
      };
    }
    const outcome = await deliverEntry(claimed);
    return {
      claimed: 1,
      delivered: outcome === 'delivered' ? 1 : 0,
      failed: outcome === 'failed' || outcome === 'dead_lettered' ? 1 : 0,
      dead_lettered: stats.deadLettered + (outcome === 'dead_lettered' ? 1 : 0),
      fenced: outcome === 'fenced' ? 1 : 0,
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
      const claimStats = { deadLettered: 0, skippedFuture: null };
      const attempt = await drainOnce({ claimStats });
      summary.dead_lettered += attempt.dead_lettered;
      if (attempt.claimed === 0) {
        // Entries still pending but not claimable = future-dated (backoff).
        summary.skipped_future =
          claimStats.skippedFuture !== null
            ? claimStats.skippedFuture
            : typeof store.status === 'function'
              ? store.status().pending
              : 0;
        break;
      }
      summary.claimed += attempt.claimed;
      summary.delivered += attempt.delivered;
      summary.failed += attempt.failed;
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
