/**
 * Pure-local, credential-free wait for a decision in `HitlRequestStore`.
 *
 * The MCP `wait_for_decision` tool delegates here. This module performs
 * read-only status polling: it never writes to the store, never creates
 * files or directories, and never performs network I/O.
 */

import fs from 'node:fs';
import path from 'node:path';

import { resolveHitlStorePath } from './config.mjs';
import { HitlRequestStore, redactSensitiveText } from './hitl-store.mjs';
import { sha256Hex } from './internal/utils.mjs';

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
const REVISION_FILE_RE = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/;
const DEFAULT_WATCH_DEBOUNCE_MS = 10;
const DEFAULT_WATCH_FALLBACK_POLL_MS = 2000;
const DEFAULT_DEGRADED_POLL_MS = 50;
const MAX_SHARED_COORDINATORS = 64;

const sharedCoordinators = new Map();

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

/**
 * Shared per-store watch-backed coordinator for concurrent `wait_for_decision`
 * callers. Reuses one `HitlRequestStore`, coalesces in-flight `getStatusAsync`
 * reads per `request_id`, ref-counts shard-level `fs.watch` handles, and falls
 * back to low-frequency async polling when watchers fail or drop events.
 */
export class DecisionWaitCoordinator {
  #storePath;
  #storeDirPath;
  #store;
  #watchFn;
  #debounceMs;
  #fallbackPollMs;
  #degradedPollMs;
  #requests = new Map();
  #hashToRequests = new Map();
  #watchers = new Map();

  /**
   * @param {object} [options]
   * @param {string|null} [options.storePath]
   * @param {HitlRequestStore|null} [options.store]
   * @param {Function} [options.watchFn]
   * @param {number} [options.debounceMs]
   * @param {number} [options.fallbackPollMs]
   * @param {number} [options.degradedPollMs]
   */
  constructor({
    storePath = null,
    store = null,
    watchFn = fs.watch,
    debounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
    fallbackPollMs = DEFAULT_WATCH_FALLBACK_POLL_MS,
    degradedPollMs = DEFAULT_DEGRADED_POLL_MS,
  } = {}) {
    this.#storePath = typeof storePath === 'string' && storePath.trim() !== '' ? path.resolve(storePath.trim()) : null;
    this.#storeDirPath = this.#storePath
      ? path.join(path.dirname(this.#storePath), `${path.basename(this.#storePath)}.d`)
      : null;
    this.#store = store;
    this.#watchFn = typeof watchFn === 'function' ? watchFn : fs.watch;
    this.#debounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : DEFAULT_WATCH_DEBOUNCE_MS;
    this.#fallbackPollMs =
      Number.isFinite(fallbackPollMs) && fallbackPollMs > 0 ? fallbackPollMs : DEFAULT_WATCH_FALLBACK_POLL_MS;
    this.#degradedPollMs =
      Number.isFinite(degradedPollMs) && degradedPollMs > 0 ? degradedPollMs : DEFAULT_DEGRADED_POLL_MS;
  }

  get storePath() {
    return this.#storePath;
  }

  get activeWatcherCount() {
    return this.#watchers.size;
  }

  get activeWaiterCount() {
    let total = 0;
    for (const entry of this.#requests.values()) {
      total += entry.waiters.size;
    }
    return total;
  }

  get activeTimerCount() {
    let total = 0;
    for (const entry of this.#requests.values()) {
      if (entry.debounceTimer !== null) total += 1;
      if (entry.fallbackTimer !== null) total += 1;
      for (const waiter of entry.waiters) {
        if (waiter.timeoutTimer !== null) total += 1;
        if (waiter.expiryTimer !== null) total += 1;
      }
    }
    return total;
  }

  getStore() {
    if (!this.#store) {
      this.#store = new HitlRequestStore({ filePath: this.#storePath });
    }
    return this.#store;
  }

  close() {
    for (const entry of [...this.#requests.values()]) {
      for (const waiter of [...entry.waiters]) {
        waiter.cancel();
      }
    }
    for (const record of this.#watchers.values()) {
      try {
        record.watcher.close();
      } catch {
        // ignore close failure
      }
    }
    this.#watchers.clear();
  }

  #getOrCreateEntry(requestId) {
    let entry = this.#requests.get(requestId);
    if (entry) return entry;
    const hash = typeof requestId === 'string' && requestId !== '' ? sha256Hex(requestId) : null;
    entry = {
      requestId,
      hash,
      shard: hash ? hash.slice(0, 2) : null,
      waiters: new Set(),
      inFlight: null,
      dirty: false,
      debounceTimer: null,
      fallbackTimer: null,
      watchersAttached: false,
      watchedDirs: new Set(),
      watchDegraded: false,
    };
    this.#requests.set(requestId, entry);
    if (hash) {
      let bucket = this.#hashToRequests.get(hash);
      if (!bucket) {
        bucket = new Set();
        this.#hashToRequests.set(hash, bucket);
      }
      bucket.add(entry);
    }
    return entry;
  }

  #cleanupEntryIfEmpty(entry) {
    if (entry.waiters.size > 0) return;
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.fallbackTimer !== null) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
    this.#releaseWatchers(entry);
    this.#requests.delete(entry.requestId);
    if (entry.hash) {
      const bucket = this.#hashToRequests.get(entry.hash);
      if (bucket) {
        bucket.delete(entry);
        if (bucket.size === 0) {
          this.#hashToRequests.delete(entry.hash);
        }
      }
    }
  }

  #acquireDirWatcher(dir, entry) {
    const existing = this.#watchers.get(dir);
    if (existing) {
      if (!entry.watchedDirs.has(dir)) {
        existing.refCount += 1;
        existing.requests.add(entry);
        entry.watchedDirs.add(dir);
      }
      return { ok: true, code: null };
    }
    let watcher;
    try {
      watcher = this.#watchFn(dir, { persistent: false }, (_eventType, filename) => {
        this.#onWatchEvent(dir, filename);
      });
    } catch (error) {
      return { ok: false, code: error?.code ?? 'WATCH_ERROR' };
    }
    const record = {
      watcher,
      refCount: 1,
      requests: new Set([entry]),
    };
    if (typeof watcher?.on === 'function') {
      watcher.on('error', () => {
        this.#onWatchError(dir);
      });
    }
    this.#watchers.set(dir, record);
    entry.watchedDirs.add(dir);
    return { ok: true, code: null };
  }

  #attachWatchers(entry) {
    if (entry.watchersAttached) return;
    entry.watchersAttached = true;
    if (!this.#storeDirPath || !entry.shard) {
      entry.watchDegraded = true;
      return;
    }
    const activeDir = path.join(this.#storeDirPath, 'active', entry.shard);
    const tombstoneDir = path.join(this.#storeDirPath, 'tombstones', entry.shard);
    const rootDir = this.#storeDirPath;

    const activeRes = this.#acquireDirWatcher(activeDir, entry);
    const tombRes = this.#acquireDirWatcher(tombstoneDir, entry);
    const rootRes = this.#acquireDirWatcher(rootDir, entry);

    if (!activeRes.ok) {
      entry.watchDegraded = true;
    } else if ((!tombRes.ok && tombRes.code !== 'ENOENT') || (!rootRes.ok && rootRes.code !== 'ENOENT')) {
      entry.watchDegraded = true;
    }
  }

  #releaseWatchers(entry) {
    if (!entry.watchersAttached) return;
    entry.watchersAttached = false;
    for (const dir of entry.watchedDirs) {
      const record = this.#watchers.get(dir);
      if (!record) continue;
      record.requests.delete(entry);
      record.refCount -= 1;
      if (record.refCount <= 0) {
        this.#watchers.delete(dir);
        try {
          record.watcher.close();
        } catch {
          // ignore close failure
        }
      }
    }
    entry.watchedDirs.clear();
  }

  #onWatchEvent(dir, filename) {
    const record = this.#watchers.get(dir);
    if (!record) return;
    if (typeof filename === 'string' && filename.length > 0) {
      if (filename.startsWith('.tmp-')) return;
      const match = REVISION_FILE_RE.exec(filename);
      if (match) {
        const matchingEntries = this.#hashToRequests.get(match[1]);
        if (matchingEntries) {
          for (const entry of matchingEntries) {
            this.#scheduleDebouncedRead(entry);
          }
        }
        return;
      }
      return;
    }
    for (const entry of record.requests) {
      this.#scheduleDebouncedRead(entry);
    }
  }

  #onWatchError(dir) {
    const record = this.#watchers.get(dir);
    if (!record) return;
    this.#watchers.delete(dir);
    try {
      record.watcher.close();
    } catch {
      // ignore close failure
    }
    for (const entry of record.requests) {
      entry.watchedDirs.delete(dir);
      entry.watchDegraded = true;
      this.#rescheduleFallback(entry);
    }
  }

  #scheduleDebouncedRead(entry) {
    if (entry.waiters.size === 0) return;
    if (entry.debounceTimer !== null) return;
    if (this.#debounceMs <= 0) {
      this.#triggerRead(entry);
      return;
    }
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null;
      this.#triggerRead(entry);
    }, this.#debounceMs);
  }

  #effectiveFallbackMs(entry) {
    let minPoll = Infinity;
    for (const waiter of entry.waiters) {
      if (waiter.timeoutMs > 0 && waiter.pollIntervalMs < minPoll) {
        minPoll = waiter.pollIntervalMs;
      }
    }
    if (!Number.isFinite(minPoll)) return null;
    const floor = entry.watchDegraded ? this.#degradedPollMs : this.#fallbackPollMs;
    return Math.max(minPoll, floor);
  }

  #rescheduleFallback(entry) {
    if (entry.fallbackTimer !== null) {
      clearTimeout(entry.fallbackTimer);
      entry.fallbackTimer = null;
    }
    const interval = this.#effectiveFallbackMs(entry);
    if (interval === null) return;
    const jitter = interval >= 100 ? Math.floor(Math.random() * Math.min(interval * 0.5, 1000)) : 0;
    entry.fallbackTimer = setTimeout(() => {
      entry.fallbackTimer = null;
      if (entry.waiters.size === 0) return;
      this.#triggerRead(entry);
      this.#rescheduleFallback(entry);
    }, interval + jitter);
  }

  #broadcastSnapshot(entry, snapshot) {
    for (const waiter of [...entry.waiters]) {
      waiter.onSnapshot(snapshot);
    }
  }

  #broadcastError(entry, error) {
    for (const waiter of [...entry.waiters]) {
      waiter.onError(error);
    }
  }

  #triggerRead(entry) {
    if (entry.waiters.size === 0) return;
    if (entry.inFlight !== null) {
      entry.dirty = true;
      return;
    }
    let store;
    try {
      store = this.getStore();
    } catch (error) {
      this.#broadcastError(entry, error);
      return;
    }
    entry.dirty = false;
    entry.inFlight = Promise.resolve()
      .then(() => store.getStatusAsync(entry.requestId))
      .then(
        (snapshot) => {
          entry.inFlight = null;
          this.#broadcastSnapshot(entry, snapshot);
          if (entry.waiters.size > 0 && entry.dirty) {
            entry.dirty = false;
            this.#triggerRead(entry);
          }
        },
        (error) => {
          entry.inFlight = null;
          this.#broadcastError(entry, error);
        },
      );
  }

  /**
   * Wait for `requestId` to reach a terminal status, expire, time out, or abort.
   */
  wait({
    requestId,
    timeoutMs = WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS,
    pollIntervalMs = WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS,
    now = () => Date.now(),
    signal = undefined,
  }) {
    const started = now();
    if (signal?.aborted) {
      return Promise.resolve(
        cancelledPayload({
          requestId,
          latest: null,
          waitedMs: Math.max(0, now() - started),
          pollCount: 0,
        }),
      );
    }

    const deadline = started + timeoutMs;
    const entry = this.#getOrCreateEntry(requestId);

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        pollCount: 0,
        latest: null,
        timeoutMs,
        pollIntervalMs,
        timeoutTimer: null,
        expiryTimer: null,
        onSnapshot: () => {},
        onError: () => {},
        cancel: () => {},
      };

      const clearWaiterTimers = () => {
        if (waiter.timeoutTimer !== null) {
          clearTimeout(waiter.timeoutTimer);
          waiter.timeoutTimer = null;
        }
        if (waiter.expiryTimer !== null) {
          clearTimeout(waiter.expiryTimer);
          waiter.expiryTimer = null;
        }
      };

      const finish = (payload) => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearWaiterTimers();
        if (typeof signal?.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0) {
          this.#cleanupEntryIfEmpty(entry);
        } else if (timeoutMs > 0) {
          this.#rescheduleFallback(entry);
        }
        resolve(payload);
      };

      const onAbort = () => {
        finish(
          cancelledPayload({
            requestId,
            latest: waiter.latest,
            waitedMs: Math.max(0, now() - started),
            pollCount: waiter.pollCount,
          }),
        );
      };

      waiter.cancel = onAbort;

      waiter.onSnapshot = (read) => {
        if (waiter.settled) return;
        waiter.pollCount += 1;
        waiter.latest = read && typeof read === 'object' ? read : { found: false };

        if (waiter.latest.found !== true) {
          finish(
            notFoundPayload({
              requestId,
              waitedMs: Math.max(0, now() - started),
              pollCount: waiter.pollCount,
            }),
          );
          return;
        }

        const currentNow = now();
        const currentStatus = waiter.latest.status ?? null;

        if (TERMINAL_STATUS_SET.has(currentStatus)) {
          finish(
            terminalPayload({
              requestId,
              latest: waiter.latest,
              effectiveStatus: currentStatus,
              expired: currentStatus === 'expired',
              waitedMs: Math.max(0, currentNow - started),
              pollCount: waiter.pollCount,
            }),
          );
          return;
        }

        if (currentStatus === 'pending') {
          const expiresAtMs = parseExpiresAt(waiter.latest.expires_at);
          if (expiresAtMs !== null && expiresAtMs <= currentNow) {
            finish(
              terminalPayload({
                requestId,
                latest: waiter.latest,
                effectiveStatus: 'expired',
                expired: true,
                waitedMs: Math.max(0, currentNow - started),
                pollCount: waiter.pollCount,
              }),
            );
            return;
          }
          if (waiter.expiryTimer !== null) {
            clearTimeout(waiter.expiryTimer);
            waiter.expiryTimer = null;
          }
          if (expiresAtMs !== null && expiresAtMs > currentNow && expiresAtMs < deadline) {
            waiter.expiryTimer = setTimeout(
              () => {
                waiter.expiryTimer = null;
                if (!waiter.settled) {
                  this.#triggerRead(entry);
                }
              },
              Math.max(1, expiresAtMs - currentNow),
            );
          }
        } else if (waiter.expiryTimer !== null) {
          clearTimeout(waiter.expiryTimer);
          waiter.expiryTimer = null;
        }

        if (currentNow >= deadline) {
          finish(
            timeoutPayload({
              requestId,
              latest: waiter.latest,
              waitedMs: Math.max(0, currentNow - started),
              pollCount: waiter.pollCount,
            }),
          );
        }
      };

      waiter.onError = (error) => {
        if (waiter.settled) return;
        finish(
          storeErrorPayload({
            requestId,
            error,
            waitedMs: Math.max(0, now() - started),
            pollCount: waiter.pollCount,
          }),
        );
      };

      entry.waiters.add(waiter);

      if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        waiter.timeoutTimer = setTimeout(() => {
          waiter.timeoutTimer = null;
          finish(
            timeoutPayload({
              requestId,
              latest: waiter.latest,
              waitedMs: Math.max(0, now() - started),
              pollCount: waiter.pollCount,
            }),
          );
        }, timeoutMs);
        this.#attachWatchers(entry);
        this.#rescheduleFallback(entry);
      }

      if (entry.inFlight === null) {
        this.#triggerRead(entry);
      }
    });
  }
}

/**
 * Return the shared `DecisionWaitCoordinator` keyed by resolved `storePath`.
 * Evicts the oldest idle coordinator if the registry exceeds the bounded cap.
 */
export function getDecisionWaitCoordinator(storePath) {
  const key = path.resolve(storePath);
  let coordinator = sharedCoordinators.get(key);
  if (coordinator) {
    // Refresh insertion order for LRU eviction.
    sharedCoordinators.delete(key);
    sharedCoordinators.set(key, coordinator);
    return coordinator;
  }
  if (sharedCoordinators.size >= MAX_SHARED_COORDINATORS) {
    for (const [candidateKey, candidate] of sharedCoordinators.entries()) {
      if (candidate.activeWaiterCount === 0) {
        candidate.close();
        sharedCoordinators.delete(candidateKey);
        break;
      }
    }
  }
  coordinator = new DecisionWaitCoordinator({ storePath: key });
  sharedCoordinators.set(key, coordinator);
  return coordinator;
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
 * @param {(requestId: string) => object|Promise<object>} [params.loadStatus]
 * @param {DecisionWaitCoordinator} [params.coordinator]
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
  sleep = undefined,
  signal = undefined,
  loadStatus = undefined,
  coordinator = undefined,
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
  const useCustomLoop = typeof loadStatus === 'function' || typeof sleep === 'function';

  if (!useCustomLoop) {
    let activeCoordinator = coordinator ?? null;
    if (!activeCoordinator) {
      try {
        const resolvedStorePath =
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
        activeCoordinator = getDecisionWaitCoordinator(resolvedStorePath);
      } catch (error) {
        return storeErrorPayload({
          requestId,
          error,
          waitedMs: Math.max(0, now() - started),
          pollCount: 0,
        });
      }
    }
    return activeCoordinator.wait({
      requestId,
      timeoutMs,
      pollIntervalMs,
      now,
      signal,
    });
  }

  const deadline = started + timeoutMs;
  const sleepFn = sleep ?? defaultSleep;
  let readStatus;

  if (typeof loadStatus === 'function') {
    readStatus = loadStatus;
  } else {
    try {
      const resolvedStorePath =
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
      const activeCoordinator = coordinator ?? getDecisionWaitCoordinator(resolvedStorePath);
      const store = activeCoordinator.getStore();
      readStatus = (id) => store.getStatusAsync(id);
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

  while (true) {
    if (signal?.aborted) {
      return cancelledPayload({
        requestId,
        latest,
        waitedMs: Math.max(0, now() - started),
        pollCount,
      });
    }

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
    const waitMs = Math.min(pollIntervalMs, remaining);
    try {
      await sleepFn(waitMs, signal);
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
}
