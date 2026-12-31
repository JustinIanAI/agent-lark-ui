/**
 * Outbox worker state machine: deterministic backoff, drain loop, dead-letter.
 *
 * Pure orchestration over an `createOutboxStore` instance: `deliver` is the
 * injected Feishu call. No wall-clock reads outside the injected `now`.
 * Worker backoff configuration (baseBackoffMs / maxBackoffMs / backoffMs /
 * clock) is passed straight into `store.markFailed(...)` so it genuinely
 * governs the scheduled `next_attempt_at`.
 */

export const DEFAULT_OUTBOX_CONCURRENCY = 4;
const MAX_DRAIN_CLAIMS = 10_000;
const DEFAULT_SYNC_METHOD_SYMBOL = Symbol.for('agent-lark-ui.outbox.defaultSyncMethod');

function shouldUseAsyncMethod(store, syncName, asyncName) {
  if (typeof store?.[asyncName] !== 'function') return false;
  const syncFn = store?.[syncName];
  if (typeof syncFn === 'function' && !syncFn[DEFAULT_SYNC_METHOD_SYMBOL]) {
    return false;
  }
  return true;
}

export class OutboxWorkerError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OutboxWorkerError';
  }
}

/**
 * @param {{
 *   store?: any,
 *   deliver?: (entry: any, ctx?: any) => Promise<any>,
 *   now?: () => string,
 *   nowMs?: () => number,
 *   maxAttempts?: number,
 *   maxDefers?: number,
 *   baseBackoffMs?: number,
 *   maxBackoffMs?: number,
 *   leaseMs?: number,
 *   backoffMs?: (attempt: number) => number,
 *   concurrency?: number,
 *   auditLog?: any,
 * }} [options]
 */
export function createOutboxWorker({
  store,
  deliver,
  now = () => new Date().toISOString(),
  maxAttempts = 8,
  maxDefers = undefined,
  baseBackoffMs = 1000,
  maxBackoffMs = 60_000,
  leaseMs,
  backoffMs: backoffOverride,
  concurrency = DEFAULT_OUTBOX_CONCURRENCY,
  auditLog: _auditLog = null,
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
  if (maxDefers !== undefined && (!Number.isInteger(maxDefers) || maxDefers < 1)) {
    throw new OutboxWorkerError('maxDefers must be a positive integer.');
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
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new OutboxWorkerError('concurrency must be a positive integer.');
  }

  const FENCED_ERROR_CODES = new Set(['STALE_LEASE', 'CAS_CONFLICT', 'ALREADY_TERMINAL']);
  function isFencedError(error) {
    return Boolean(error && typeof error.code === 'string' && FENCED_ERROR_CODES.has(error.code));
  }

  const nowFn = now;

  const backoffFn =
    typeof backoffOverride === 'function'
      ? backoffOverride
      : typeof backoffOverride === 'number'
        ? () => backoffOverride
        : (attempts) => Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, attempts - 1));

  function backoffMs(attempts) {
    return backoffFn(attempts);
  }

  async function claimNextEntry(nowValue, claimOpts) {
    if (shouldUseAsyncMethod(store, 'claimNext', 'claimNextAsync')) {
      return await store.claimNextAsync(nowValue, claimOpts);
    }
    return store.claimNext(nowValue, claimOpts);
  }

  async function markEntryDelivered(outboxId, leaseId, opts) {
    if (shouldUseAsyncMethod(store, 'markDelivered', 'markDeliveredAsync')) {
      return await store.markDeliveredAsync(outboxId, leaseId, opts);
    }
    return store.markDelivered(outboxId, leaseId, opts);
  }

  async function markEntryFailed(outboxId, leaseId, error, opts) {
    if (shouldUseAsyncMethod(store, 'markFailed', 'markFailedAsync')) {
      return await store.markFailedAsync(outboxId, leaseId, error, opts);
    }
    return store.markFailed(outboxId, leaseId, error, opts);
  }

  async function deferEntry(outboxId, leaseId, opts) {
    if (shouldUseAsyncMethod(store, 'defer', 'deferAsync')) {
      return await store.deferAsync(outboxId, leaseId, opts);
    }
    return store.defer(outboxId, leaseId, opts);
  }

  /**
   * @param {any} entry
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function deliverEntry(entry, { signal } = {}) {
    let delivered = false;
    let deferred = false;
    let deferReason = null;
    /** @type {number | undefined} */
    let deferDelayMs;
    /** @type {string | null} */
    let deferWebhookDeliveredAt = null;
    let failureError = null;
    try {
      const result = signal !== undefined ? await deliver(entry, { signal }) : await deliver(entry);
      if (result && result.ok === true) {
        delivered = true;
      } else if (result && result.deferred === true) {
        deferred = true;
        deferReason = result.reason ?? result.error ?? 'deferred';
        if (typeof result.delayMs === 'number' && Number.isFinite(result.delayMs) && result.delayMs >= 0) {
          deferDelayMs = result.delayMs;
        }
        if (typeof result.webhookDeliveredAt === 'string' && result.webhookDeliveredAt.trim() !== '') {
          deferWebhookDeliveredAt = result.webhookDeliveredAt;
        }
      } else {
        failureError = result?.error ?? 'delivery failed';
        if (typeof result?.webhookDeliveredAt === 'string' && result.webhookDeliveredAt.trim() !== '') {
          deferWebhookDeliveredAt = result.webhookDeliveredAt;
        }
      }
    } catch (error) {
      failureError = error?.message ?? String(error);
    }

    if (delivered) {
      try {
        // R2-B1: pass the claimed entry's generation and worker clock so
        // completion fencing is strict (never completes on a superseded
        // generation or expired lease).
        await markEntryDelivered(entry.outbox_id, entry.lease_id, {
          generation: entry.generation,
          now: nowFn(),
        });
        return 'delivered';
      } catch (error) {
        if (isFencedError(error)) return 'fenced';
        throw error;
      }
    }

    if (deferred) {
      const resolvedDelayMs =
        deferDelayMs !== undefined ? deferDelayMs : backoffOverride !== undefined ? backoffMs(1) : baseBackoffMs;
      try {
        if (typeof store.defer === 'function' || typeof store.deferAsync === 'function') {
          const updated = await deferEntry(entry.outbox_id, entry.lease_id, {
            generation: entry.generation,
            now: nowFn(),
            delayMs: resolvedDelayMs,
            reason: deferReason,
            ...(maxDefers !== undefined ? { maxDefers } : {}),
            ...(deferWebhookDeliveredAt !== null ? { webhookDeliveredAt: deferWebhookDeliveredAt } : {}),
          });
          return updated?.state === 'dead_letter' ? 'dead_lettered' : 'deferred';
        }
        const updated = await markEntryFailed(entry.outbox_id, entry.lease_id, deferReason, {
          generation: entry.generation,
          now: nowFn(),
          baseBackoffMs,
          maxBackoffMs,
          ...(resolvedDelayMs !== undefined ? { backoffMs: resolvedDelayMs } : {}),
          maxAttempts: maxAttempts === undefined ? undefined : maxAttempts,
          ...(deferWebhookDeliveredAt !== null ? { webhookDeliveredAt: deferWebhookDeliveredAt } : {}),
        });
        return updated?.state === 'dead_letter' ? 'dead_lettered' : 'deferred';
      } catch (error) {
        if (isFencedError(error)) return 'fenced';
        throw error;
      }
    }

    const resolvedBackoffMs = backoffOverride !== undefined ? backoffMs(entry.attempts) : undefined;
    try {
      const updated = await markEntryFailed(entry.outbox_id, entry.lease_id, failureError, {
        generation: entry.generation,
        now: nowFn(),
        baseBackoffMs,
        maxBackoffMs,
        ...(resolvedBackoffMs !== undefined ? { backoffMs: resolvedBackoffMs } : {}),
        // R2-B1: worker maxAttempts tightens the effective bound —
        // min(entry.max_attempts, workerMaxAttempts).
        maxAttempts: maxAttempts === undefined ? undefined : maxAttempts,
        ...(deferWebhookDeliveredAt !== null ? { webhookDeliveredAt: deferWebhookDeliveredAt } : {}),
      });
      return updated?.state === 'dead_letter' ? 'dead_lettered' : 'failed';
    } catch (error) {
      if (isFencedError(error)) return 'fenced';
      throw error;
    }
  }

  /**
   * @param {{ claimStats?: any, signal?: AbortSignal }} [options]
   * @returns {Promise<{ claimed: number, delivered: number, failed: number, dead_lettered: number, fenced: number, deferred?: number, outbox_id?: string }>}
   */
  async function drainOnce({ claimStats = null, signal } = {}) {
    const stats = claimStats ?? { deadLettered: 0, skippedFuture: null };
    const claimOpts = {
      ...(leaseMs !== undefined ? { leaseMs } : {}),
      stats,
    };
    const claimed = await claimNextEntry(nowFn(), claimOpts);
    // B1 guard: never deliver a terminal (dead_letter) entry.
    if (claimed?.state !== 'in_flight') {
      return {
        claimed: 0,
        delivered: 0,
        failed: 0,
        dead_lettered: stats.deadLettered,
        fenced: 0,
      };
    }
    const outcome = await deliverEntry(claimed, { signal });
    return {
      claimed: 1,
      delivered: outcome === 'delivered' ? 1 : 0,
      failed: outcome === 'failed' || outcome === 'dead_lettered' ? 1 : 0,
      dead_lettered: stats.deadLettered + (outcome === 'dead_lettered' ? 1 : 0),
      fenced: outcome === 'fenced' ? 1 : 0,
      ...(outcome === 'deferred' ? { deferred: 1 } : {}),
      outbox_id: claimed.outbox_id,
    };
  }

  /**
   * @param {{ signal?: AbortSignal }} [options]
   */
  async function drainAll({ signal } = {}) {
    /** @type {{ claimed: number, delivered: number, failed: number, dead_lettered: number, skipped_future: number, cancelled: boolean, deferred?: number, fenced?: number }} */
    const summary = {
      claimed: 0,
      delivered: 0,
      failed: 0,
      dead_lettered: 0,
      skipped_future: 0,
      cancelled: false,
    };

    if (signal?.aborted) {
      summary.cancelled = true;
      return summary;
    }

    const activeRequestIds = new Set();
    const deferredRequestIds = new Set();
    let hitSafetyValve = false;
    let firstError = null;
    let lastSkippedFuture = null;
    let claimingCount = 0;

    const runSlot = async () => {
      for (;;) {
        if (signal?.aborted) {
          summary.cancelled = true;
          return;
        }
        if (firstError !== null) {
          return;
        }
        if (summary.claimed + claimingCount >= MAX_DRAIN_CLAIMS) {
          hitSafetyValve = true;
          return;
        }
        claimingCount += 1;
        let claimed = null;
        const claimStats = { deadLettered: 0, skippedFuture: null };
        try {
          const claimOpts = { stats: claimStats };
          if (leaseMs !== undefined) claimOpts.leaseMs = leaseMs;
          if (activeRequestIds.size > 0 || deferredRequestIds.size > 0 || concurrency > 1) {
            claimOpts.excludeRequestIds =
              deferredRequestIds.size === 0 ? activeRequestIds : new Set([...activeRequestIds, ...deferredRequestIds]);
          }
          claimed = await claimNextEntry(nowFn(), claimOpts);
        } catch (error) {
          if (firstError === null) firstError = error;
          return;
        } finally {
          claimingCount -= 1;
        }
        summary.dead_lettered += claimStats.deadLettered;
        // B1 guard: never deliver a terminal (dead_letter) entry.
        if (claimed?.state !== 'in_flight') {
          lastSkippedFuture = claimStats.skippedFuture;
          return;
        }
        const requestId = claimed.identity?.request_id ?? claimed.payload?.request_id ?? null;
        const hasRequestId = typeof requestId === 'string' && requestId !== '';
        if (hasRequestId) {
          activeRequestIds.add(requestId);
        }
        summary.claimed += 1;
        try {
          const outcome = await deliverEntry(claimed, { signal });
          if (outcome === 'delivered') {
            summary.delivered += 1;
          } else if (outcome === 'deferred') {
            summary.deferred = (summary.deferred ?? 0) + 1;
            if (hasRequestId) {
              deferredRequestIds.add(requestId);
            }
          } else if (outcome === 'failed') {
            summary.failed += 1;
          } else if (outcome === 'dead_lettered') {
            summary.failed += 1;
            summary.dead_lettered += 1;
          } else if (outcome === 'fenced') {
            summary.fenced = (summary.fenced ?? 0) + 1;
          }
        } catch (error) {
          if (firstError === null) firstError = error;
          return;
        } finally {
          if (hasRequestId) {
            activeRequestIds.delete(requestId);
          }
        }
      }
    };

    const slots = Array.from({ length: concurrency }, () => runSlot());
    await Promise.all(slots);

    if (firstError !== null) {
      throw firstError;
    }

    if (!summary.cancelled && !hitSafetyValve) {
      summary.skipped_future =
        lastSkippedFuture !== null
          ? lastSkippedFuture
          : typeof store.status === 'function'
            ? store.status().pending
            : 0;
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
