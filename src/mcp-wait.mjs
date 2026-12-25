/**
 * Pure-local, credential-free wait for a decision in `HitlRequestStore`.
 *
 * The MCP `wait_for_decision` tool delegates here. This module performs
 * read-only status polling: it never writes to the store, never creates
 * files or directories, and never performs network I/O.
 */

import path from 'node:path';

import { resolveHitlStorePath } from './config.mjs';
import { HitlRequestStore, redactSensitiveText } from './hitl-store.mjs';
import { createWaitBroker } from './mcp/wait-broker.mjs';

const DEFAULT_WAIT_BROKER = createWaitBroker({ retainStores: false });
const WATCH_FALLBACK_POLL_INTERVAL_MS = 1000;

export const WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS = 30000;
export const WAIT_FOR_DECISION_MAX_TIMEOUT_MS = 600000;
export const WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS = 500;
export const WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS = 10;
export const WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS = 5000;
export const WAIT_TERMINAL_STATUSES = Object.freeze([
  'resolved',
  'applied',
  'failed',
  'cancelled',
  'invalidated',
  'expired',
]);

const TERMINAL_STATUS_SET = new Set(WAIT_TERMINAL_STATUSES);

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (typeof signal?.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    };
    const onAbort = () => finish();
    timer = setTimeout(finish, Math.max(0, ms));
    if (typeof signal?.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function sanitizeWaitError(error) {
  const raw =
    typeof error?.message === 'string' && error.message !== ''
      ? error.message
      : String(error ?? 'decision store error');
  return redactSensitiveText(raw).split(/\r?\n/)[0];
}

function parseExpiresAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nullStatusFields() {
  return {
    status: null,
    decision_resolved: false,
    resolution: null,
    execution: null,
    message_id: null,
    chat_id: null,
    created_at: null,
    expires_at: null,
    updated_at: null,
  };
}

function statusFields(latest) {
  if (!latest || typeof latest !== 'object') return nullStatusFields();
  return {
    status: latest.status ?? null,
    decision_resolved: latest.decision_resolved === true,
    resolution: latest.resolution ?? null,
    execution: latest.execution ?? null,
    message_id: latest.message_id ?? null,
    chat_id: latest.chat_id ?? null,
    created_at: latest.created_at ?? null,
    expires_at: latest.expires_at ?? null,
    updated_at: latest.updated_at ?? null,
  };
}

function terminalPayload({ requestId, latest, effectiveStatus, expired, waitedMs, pollCount }) {
  return {
    ok: true,
    tool: 'wait_for_decision',
    found: true,
    request_id: latest?.request_id ?? requestId,
    ...statusFields(latest),
    status: effectiveStatus,
    timed_out: false,
    expired,
    waited_ms: waitedMs,
    poll_count: pollCount,
  };
}

function timeoutPayload({ requestId, latest, waitedMs, pollCount }) {
  return {
    ok: true,
    timed_out: true,
    code: 'TIMEOUT',
    tool: 'wait_for_decision',
    found: latest?.found === true,
    request_id: latest?.request_id ?? requestId,
    ...statusFields(latest),
    expired: false,
    waited_ms: waitedMs,
    poll_count: pollCount,
  };
}

export function notFoundPayload({ requestId, waitedMs, pollCount }) {
  return {
    ok: false,
    code: 'NOT_FOUND',
    tool: 'wait_for_decision',
    found: false,
    request_id: requestId,
    ...nullStatusFields(),
    timed_out: false,
    expired: false,
    waited_ms: waitedMs,
    poll_count: pollCount,
  };
}

function cancelledPayload({ requestId, latest, waitedMs, pollCount }) {
  return {
    ok: false,
    code: 'CANCELLED',
    tool: 'wait_for_decision',
    found: latest?.found === true,
    request_id: latest?.request_id ?? requestId,
    ...statusFields(latest),
    timed_out: false,
    expired: false,
    waited_ms: waitedMs,
    poll_count: pollCount,
  };
}

export function storeErrorPayload({ requestId, error, waitedMs, pollCount }) {
  return {
    ok: false,
    code: 'STORE_ERROR',
    tool: 'wait_for_decision',
    found: false,
    request_id: requestId,
    ...nullStatusFields(),
    timed_out: false,
    expired: false,
    waited_ms: waitedMs,
    poll_count: pollCount,
    message: sanitizeWaitError(error),
  };
}

export function tooManyWaitersPayload({ requestId, maxConcurrentWaiters, activeWaiters }) {
  return {
    ok: false,
    code: 'TOO_MANY_WAITERS',
    tool: 'wait_for_decision',
    found: false,
    request_id: requestId,
    ...nullStatusFields(),
    timed_out: false,
    expired: false,
    waited_ms: 0,
    poll_count: 0,
    max_concurrent_waiters: maxConcurrentWaiters,
    active_waiters: activeWaiters,
    message: `Too many concurrent wait_for_decision requests (limit: ${maxConcurrentWaiters}).`,
  };
}

/**
 * Poll the shared local store until the request reaches a terminal status,
 * the timeout budget elapses, or `signal` aborts.
 *
 * @param {object} [params]
 * @param {string} [params.requestId]
 * @param {string|null} [params.storePath]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.pollIntervalMs]
 * @param {() => number} [params.now]
 * @param {(ms: number, signal?: AbortSignal) => Promise<void>|void} [params.sleep]
 * @param {AbortSignal} [params.signal]
 * @param {(requestId: string) => object} [params.loadStatus]
 * @param {HitlRequestStore} [params.store]
 * @param {ReturnType<typeof createWaitBroker>} [params.waitBroker]
 * @param {Record<string, string | undefined>} [params.env]
 * @param {string} [params.envFile]
 * @param {string} [params.packageRoot]
 * @param {string} [params.cwd]
 * @param {Function} [params.existsSync]
 * @param {Function} [params.readFileSync]
 * @returns {Promise<Record<string, any>>}
 */
export async function waitForDecision({
  requestId = undefined,
  storePath = null,
  timeoutMs = WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
  pollIntervalMs = WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
  now = () => Date.now(),
  sleep = defaultSleep,
  signal = undefined,
  loadStatus = undefined,
  store = undefined,
  waitBroker = undefined,
  env = undefined,
  envFile = undefined,
  packageRoot = undefined,
  cwd = undefined,
  existsSync = undefined,
  readFileSync = undefined,
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('timeoutMs must be an integer >= 0');
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new TypeError('pollIntervalMs must be a positive integer');
  }

  const started = now();
  const deadline = started + timeoutMs;

  if (signal?.aborted) {
    return cancelledPayload({
      requestId,
      latest: null,
      waitedMs: Math.max(0, now() - started),
      pollCount: 0,
    });
  }

  let readStatus;
  let subscription = null;
  const useCustomSleep = sleep !== defaultSleep;

  if (typeof loadStatus === 'function') {
    readStatus = loadStatus;
  } else if (store && typeof store.getStatusAsync === 'function') {
    readStatus = (id) => store.getStatusAsync(id);
  } else {
    let resolvedStorePath;
    try {
      resolvedStorePath =
        typeof storePath === 'string' && storePath.trim() !== ''
          ? path.resolve(cwd ?? process.cwd(), storePath.trim())
          : resolveHitlStorePath({
              env,
              envFile,
              packageRoot,
              cwd,
              existsSync,
              readFileSync,
            });
      if (useCustomSleep) {
        const targetStore = waitBroker
          ? waitBroker.getStore(resolvedStorePath)
          : new HitlRequestStore({
              filePath: resolvedStorePath,
              now: () => new Date(now()),
            });
        readStatus = (id) => targetStore.getStatusAsync(id);
      } else {
        const broker = waitBroker ?? DEFAULT_WAIT_BROKER;
        subscription = broker.acquire(resolvedStorePath, requestId, { watchDirs: timeoutMs > 0 });
        readStatus = () => subscription.readStatus();
      }
    } catch (error) {
      return storeErrorPayload({
        requestId,
        error,
        waitedMs: Math.max(0, now() - started),
        pollCount: 0,
      });
    }
  }

  let pollCount = 0;
  let latest = null;

  try {
    while (true) {
      if (signal?.aborted) {
        return cancelledPayload({
          requestId,
          latest,
          waitedMs: Math.max(0, now() - started),
          pollCount,
        });
      }

      const seenSeq = subscription ? subscription.eventSeq : 0;
      let read;
      try {
        read = await readStatus(requestId);
      } catch (error) {
        return storeErrorPayload({
          requestId,
          error,
          waitedMs: Math.max(0, now() - started),
          pollCount,
        });
      }
      pollCount += 1;
      latest = read && typeof read === 'object' ? read : { found: false };

      if (latest.found !== true) {
        return notFoundPayload({
          requestId,
          waitedMs: Math.max(0, now() - started),
          pollCount,
        });
      }

      const currentNow = now();
      const currentStatus = latest.status ?? null;

      if (TERMINAL_STATUS_SET.has(currentStatus)) {
        return terminalPayload({
          requestId,
          latest,
          effectiveStatus: currentStatus,
          expired: currentStatus === 'expired',
          waitedMs: Math.max(0, currentNow - started),
          pollCount,
        });
      }

      if (currentStatus === 'pending') {
        const expiresAtMs = parseExpiresAt(latest.expires_at);
        if (expiresAtMs !== null && expiresAtMs <= currentNow) {
          return terminalPayload({
            requestId,
            latest,
            effectiveStatus: 'expired',
            expired: true,
            waitedMs: Math.max(0, currentNow - started),
            pollCount,
          });
        }
      }

      if (currentNow >= deadline) {
        return timeoutPayload({
          requestId,
          latest,
          waitedMs: Math.max(0, currentNow - started),
          pollCount,
        });
      }

      const remaining = deadline - currentNow;
      let waitMs = Math.min(pollIntervalMs, remaining);
      if (subscription?.hasPrimaryWatch) {
        waitMs = Math.min(Math.max(pollIntervalMs, WATCH_FALLBACK_POLL_INTERVAL_MS), remaining);
        if (currentStatus === 'pending') {
          const expiresAtMs = parseExpiresAt(latest.expires_at);
          if (expiresAtMs !== null && expiresAtMs > currentNow) {
            waitMs = Math.min(waitMs, expiresAtMs - currentNow);
          }
        }
      }
      try {
        if (subscription) {
          await subscription.waitForChange(waitMs, signal, seenSeq);
        } else {
          await sleep(waitMs, signal);
        }
      } catch (error) {
        if (signal?.aborted) {
          return cancelledPayload({
            requestId,
            latest,
            waitedMs: Math.max(0, now() - started),
            pollCount,
          });
        }
        return storeErrorPayload({
          requestId,
          error,
          waitedMs: Math.max(0, now() - started),
          pollCount,
        });
      }
      if (signal?.aborted) {
        return cancelledPayload({
          requestId,
          latest,
          waitedMs: Math.max(0, now() - started),
          pollCount,
        });
      }
    }
  } finally {
    if (subscription) {
      subscription.release();
    }
  }
}
