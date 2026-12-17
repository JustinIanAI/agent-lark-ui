/**
 * Durable, atomic request state for `agent_hitl_v1`.
 *
 * A single JSON file holds every decision request. Writes go to a sibling
 * temporary file and are renamed into place, so a crash can never leave a
 * half-written store. All mutations are synchronous, which makes
 * register/resolve atomic within the bridge process (Node's single thread).
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STORE_VERSION = 1;
export const DEFAULT_PROCESSING_LEASE_MS = 120_000;
const COMPACT_AFTER_RECORDS = 2000;
const TERMINAL_STATUSES = new Set([
  'resolved',
  'invalidated',
  'cancelled',
  'expired',
]);
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LOCK_RETRY_MS = 5;
const LOCK_TIMEOUT_MS = 2000;
const RELEASE_RECLAIM_TIMEOUT_MS = 500;
const LOCK_STALE_MS = 10_000;
const LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(LOCK_SLEEP_ARRAY, 0, 0, ms);
}

export class HitlStoreError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'HitlStoreError';
    if (cause) this.cause = cause;
  }
}

function nowIso(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return new Date().toISOString();
}

function isoMs(value, fallback = NaN) {
  if (value === null || value === undefined) return fallback;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function validateLeaseMs(value) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    throw new HitlStoreError(
      'processingLeaseMs must be a positive finite integer.',
    );
  }
  return value;
}

function cleanSingleLine(value, field, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new HitlStoreError(`${field} must be a string.`);
  }
  if (SINGLE_LINE_CONTROL_RE.test(value)) {
    throw new HitlStoreError(
      `${field} must not contain C0/C1 control characters.`,
    );
  }
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

function leaseIdFrom(options) {
  if (typeof options === 'string') return options;
  if (
    options &&
    typeof options === 'object' &&
    Object.prototype.hasOwnProperty.call(options, 'lease_id')
  ) {
    return options.lease_id;
  }
  return undefined;
}

function statFingerprint(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

export class HitlRequestStore {
  #filePath;
  #now;
  #processingLeaseMs;
  #records = new Map();
  #statSnapshot = null;

  /**
   * @param {object} [options]
   * @param {string|null} [options.filePath] null keeps an in-memory store
   * @param {() => (Date|string|number)} [options.now]
   * @param {number} [options.processingLeaseMs] positive integer lease for processing reservations
   */
  constructor({
    filePath = null,
    now = () => new Date(),
    processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
  } = {}) {
    this.#filePath = filePath ? path.resolve(filePath) : null;
    this.#now = now;
    this.#processingLeaseMs = validateLeaseMs(processingLeaseMs);
    this.#load();
  }

  get filePath() {
    return this.#filePath;
  }

  get processingLeaseMs() {
    return this.#processingLeaseMs;
  }

  /**
   * Synchronous, dependency-free cross-process write lock. Writers create a
   * sibling `<store>.lock` with O_EXCL (`wx`) and retry briefly; a lock older
   * than LOCK_STALE_MS (by mtime or recorded acquisition time) is reclaimed
   * only under the shared `<lock>.reclaim` O_EXCL mutex. Both normal release
   * and stale reclaim hold that mutex across their stat/inode/token check and
   * unlink, so a successor process's fresh lock can never be deleted.
   */
  #tryCreateLockFile(lockPath) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code === 'EEXIST') return null;
      throw new HitlStoreError(
        `Unable to acquire HITL request store lock (${lockPath}).`,
        { cause: error },
      );
    }
    const token = randomUUID();
    let ino;
    try {
      ino = fs.fstatSync(fd).ino;
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        ino,
        inode: ino,
        acquired_at: new Date().toISOString(),
      });
      fs.writeSync(fd, payload, null, 'utf8');
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore unlink failure
      }
      throw new HitlStoreError(
        `Unable to initialize HITL request store lock (${lockPath}).`,
        { cause: error },
      );
    }
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure after the lock is recorded
    }
    return { lockPath, token, ino };
  }

  #readLockPayload(lockPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  #isFileLockStale(lockPath, stat, nowMs = Date.now()) {
    if (nowMs - stat.mtimeMs >= LOCK_STALE_MS) return true;
    const parsed = this.#readLockPayload(lockPath);
    if (!parsed) return false;
    const raw = parsed.acquired_at ?? parsed.created_at ?? parsed.timestamp;
    const acquired =
      typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    return Number.isFinite(acquired) && nowMs - acquired >= LOCK_STALE_MS;
  }

  /**
   * true: owner pid is alive; false: process.kill(pid, 0) confirmed ESRCH;
   * null: payload has no usable pid.
   */
  #lockOwnerIsAlive(lockPath) {
    const parsed = this.#readLockPayload(lockPath);
    if (!parsed) return null;
    const pid = parsed.pid;
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      return true;
    }
  }

  #unlinkOwnedLock(lock) {
    if (!lock) return false;
    let parsed;
    let stat;
    try {
      parsed = JSON.parse(fs.readFileSync(lock.lockPath, 'utf8'));
      stat = fs.statSync(lock.lockPath);
    } catch {
      // Missing or unreadable: never unlink a path we cannot prove we own.
      return false;
    }
    if (stat.ino !== lock.ino || parsed?.token !== lock.token) return false;
    try {
      fs.unlinkSync(lock.lockPath);
      return true;
    } catch {
      return false;
    }
  }

  #tryClearStaleReclaimLock(reclaimPath) {
    let stat;
    try {
      stat = fs.statSync(reclaimPath);
    } catch {
      return false;
    }
    if (!this.#isFileLockStale(reclaimPath, stat)) return false;
    // Only reclaim a dead reclaim mutex on an explicit ESRCH for a valid pid.
    if (this.#lockOwnerIsAlive(reclaimPath) !== false) return false;
    const payload = this.#readLockPayload(reclaimPath);
    const token = typeof payload?.token === 'string' ? payload.token : null;
    let recheck;
    try {
      recheck = fs.statSync(reclaimPath);
    } catch {
      return false;
    }
    if (recheck.ino !== stat.ino) return false;
    if (token !== null) {
      const fresh = this.#readLockPayload(reclaimPath);
      if ((typeof fresh?.token === 'string' ? fresh.token : null) !== token) {
        return false;
      }
    }
    try {
      fs.unlinkSync(reclaimPath);
      return true;
    } catch {
      return false;
    }
  }

  #acquireReclaimLock(lockPath, timeoutMs = LOCK_TIMEOUT_MS) {
    const reclaimPath = `${lockPath}.reclaim`;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const reclaimLock = this.#tryCreateLockFile(reclaimPath);
      if (reclaimLock) return { ...reclaimLock, reclaim: true };
      if (this.#tryClearStaleReclaimLock(reclaimPath)) continue;
      if (Date.now() >= deadline) return null;
      sleepSync(LOCK_RETRY_MS);
    }
  }

  #acquireFileLock() {
    fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
    const lockPath = `${this.#filePath}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      const lock = this.#tryCreateLockFile(lockPath);
      if (lock) return lock;
      if (this.#reclaimStaleFileLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new HitlStoreError(
          `Timed out waiting for HITL request store lock (${lockPath}).`,
        );
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }

  #reclaimStaleFileLock(lockPath) {
    let initialStat;
    try {
      initialStat = fs.statSync(lockPath);
    } catch (error) {
      return error?.code === 'ENOENT';
    }
    if (!this.#isFileLockStale(lockPath, initialStat)) return false;
    // Missing, empty, partial or non-positive-integer pids are never "dead":
    // a freshly O_EXCL-created lock may not have written its payload yet.
    if (this.#lockOwnerIsAlive(lockPath) !== false) return false;
    const observedIno = initialStat.ino;
    const initialPayload = this.#readLockPayload(lockPath);
    const observedToken =
      typeof initialPayload?.token === 'string' ? initialPayload.token : null;

    const reclaimLock = this.#acquireReclaimLock(lockPath, 0);
    if (!reclaimLock) return false;

    try {
      let freshStat;
      try {
        freshStat = fs.statSync(lockPath);
      } catch (error) {
        return error?.code === 'ENOENT';
      }
      if (freshStat.ino !== observedIno) return false;
      if (!this.#isFileLockStale(lockPath, freshStat)) return false;
      if (this.#lockOwnerIsAlive(lockPath) !== false) return false;
      if (observedToken !== null) {
        const freshPayload = this.#readLockPayload(lockPath);
        const freshToken =
          typeof freshPayload?.token === 'string' ? freshPayload.token : null;
        if (freshToken !== observedToken) return false;
      }
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch (error) {
        return error?.code === 'ENOENT';
      }
    } finally {
      this.#unlinkOwnedLock(reclaimLock);
    }
  }

  #releaseFileLock(lock) {
    if (!lock) return;
    if (lock.reclaim) {
      this.#unlinkOwnedLock(lock);
      return;
    }
    let reclaimLock = null;
    try {
      // Retry briefly for the shared reclaim mutex; a dead expired .reclaim
      // owned by a confirmed ESRCH pid is reclaimed by #acquireReclaimLock.
      reclaimLock = this.#acquireReclaimLock(
        lock.lockPath,
        RELEASE_RECLAIM_TIMEOUT_MS,
      );
    } catch {
      reclaimLock = null;
    }
    if (!reclaimLock) {
      // If .reclaim remains unavailable after bounded retries (external
      // anomaly), still release our own main lock after verifying that its
      // inode and token still match this acquisition. Never throw from a
      // finally release path and never leave a live process self-deadlocked.
      this.#unlinkOwnedLock(lock);
      return;
    }
    try {
      this.#unlinkOwnedLock(lock);
    } finally {
      this.#unlinkOwnedLock(reclaimLock);
    }
  }

  /**
   * Run a write operation as a single critical section:
   * lock -> #syncFromDisk(now) -> snapshot -> mutate/persist -> unlock.
   * If persistence throws, the in-memory map and stat snapshot are restored so
   * memory never diverges from the unchanged on-disk store.
   */
  #withWriteLock(now, fn) {
    const run = () => {
      const operationNow = now ?? this.#now();
      this.#syncFromDisk(operationNow);
      const snapshot = new Map();
      for (const [requestId, record] of this.#records.entries()) {
        snapshot.set(requestId, structuredClone(record));
      }
      const statSnapshot = this.#statSnapshot;
      try {
        return fn(operationNow);
      } catch (error) {
        this.#records = snapshot;
        this.#statSnapshot = statSnapshot;
        throw error;
      }
    };
    if (!this.#filePath) return run();
    const lock = this.#acquireFileLock();
    try {
      return run();
    } finally {
      this.#releaseFileLock(lock);
    }
  }

  #leaseMatches(record, expectedLeaseId) {
    const currentLeaseId = record?.processing?.lease_id;
    if (currentLeaseId !== undefined && currentLeaseId !== null) {
      return expectedLeaseId === currentLeaseId;
    }
    // Historical v0.5.1 records have no lease_id; only omission is accepted.
    return expectedLeaseId === undefined;
  }

  #parseStore(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new HitlStoreError(
        `HITL request store is corrupt (${this.#filePath}); refusing to start.`,
        { cause: error },
      );
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.requests !== 'object') {
      throw new HitlStoreError(
        `HITL request store is corrupt (${this.#filePath}); expected {"requests": {...}}.`,
      );
    }
    return parsed.requests;
  }

  #load() {
    if (!this.#filePath) return;
    let stat;
    try {
      stat = fs.statSync(this.#filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    const requests = this.#parseStore(fs.readFileSync(this.#filePath, 'utf8'));
    for (const [requestId, record] of Object.entries(requests)) {
      if (!record || typeof record !== 'object') continue;
      this.#records.set(requestId, record);
    }
    this.#statSnapshot = statFingerprint(stat);
  }

  /**
   * Hot-sync the in-memory map with the shared store file.
   *
   * The bridge daemon and one-shot senders (agent-lark-send CLI, custom producers)
   * each hold a store instance pointing at the same file. A cheap stat check
   * (inode/size/mtime) skips I/O when nothing changed; when the file was
   * created or rewritten by another process, new request_ids are merged in.
   * A local processing reservation that is still within its lease wins over
   * non-terminal disk state so a background delivery cannot lose its claim;
   * however terminal disk states (resolved/invalidated/cancelled/expired) and
   * expired local processing leases always adopt the disk record. Remaining
   * conflicts resolve by terminal precedence and newer `updated_at`.
   */
  #syncFromDisk(now = this.#now()) {
    if (!this.#filePath) return;
    let stat;
    try {
      stat = fs.statSync(this.#filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new HitlStoreError(
        `Unable to stat HITL request store (${this.#filePath}).`,
        { cause: error },
      );
    }
    const fingerprint = statFingerprint(stat);
    if (fingerprint === this.#statSnapshot) return;

    let requests;
    try {
      requests = this.#parseStore(fs.readFileSync(this.#filePath, 'utf8'));
    } catch (error) {
      if (error instanceof HitlStoreError) throw error;
      throw new HitlStoreError(
        `HITL request store is corrupt (${this.#filePath}); refusing to sync.`,
        { cause: error },
      );
    }

    const merged = new Map(this.#records);
    for (const [requestId, diskRecord] of Object.entries(requests)) {
      if (!diskRecord || typeof diskRecord !== 'object') continue;
      const local = merged.get(requestId);
      if (!local) {
        merged.set(requestId, diskRecord);
        continue;
      }
      const diskTerminal = TERMINAL_STATUSES.has(diskRecord.status);
      if (local.status === 'processing') {
        if (diskTerminal || this.isProcessingStale(local, now)) {
          merged.set(requestId, diskRecord);
        }
        continue;
      }
      const localTerminal = TERMINAL_STATUSES.has(local.status);
      if (localTerminal !== diskTerminal) {
        if (diskTerminal) merged.set(requestId, diskRecord);
        continue;
      }
      const diskMs = isoMs(diskRecord.updated_at, -Infinity);
      const localMs = isoMs(local.updated_at, -Infinity);
      if (diskMs >= localMs) merged.set(requestId, diskRecord);
    }
    this.#records = merged;
    this.#statSnapshot = fingerprint;
  }

  #persist() {
    if (!this.#filePath) return;
    const directory = path.dirname(this.#filePath);
    fs.mkdirSync(directory, { recursive: true });
    const payload = {
      version: STORE_VERSION,
      updated_at: nowIso(this.#now()),
      requests: Object.fromEntries(
        [...this.#records.entries()].sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    };
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(temporary, this.#filePath);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // ignore temporary cleanup failure
      }
      throw error;
    }
    try {
      this.#statSnapshot = statFingerprint(fs.statSync(this.#filePath));
    } catch {
      this.#statSnapshot = null;
    }
    this.#compactIfNeeded();
  }

  #compactIfNeeded() {
    if (this.#records.size <= COMPACT_AFTER_RECORDS) return;
    const ordered = [...this.#records.entries()].sort(
      ([, left], [, right]) =>
        isoMs(right.created_at, 0) - isoMs(left.created_at, 0),
    );
    const keep = ordered.slice(0, COMPACT_AFTER_RECORDS);
    this.#records = new Map(keep);
  }

  /**
   * Record a freshly sent request. Re-registering the same request_id is
   * idempotent and never overwrites an existing message_id or resolution.
   *
   * @param {object} request normalized DecisionRequest
   * @param {{message_id?: string, chat_id?: string, created_at?: string}} [meta]
   */
  register(request, meta = {}, options = {}) {
    return this.#withWriteLock(options?.now, () => {
      const requestId = request?.request_id;
      if (typeof requestId !== 'string' || requestId === '') {
        throw new HitlStoreError('register requires a request with a request_id.');
      }
      const existing = this.#records.get(requestId);
      if (existing) return { ok: true, created: false, record: existing };

      const createdAt = meta.created_at ? nowIso(meta.created_at) : nowIso(this.#now());
      const record = {
        request_id: requestId,
        status: 'pending',
        request,
        message_id: meta.message_id ?? null,
        chat_id: meta.chat_id ?? null,
        created_at: createdAt,
        expires_at: request.expires_at ?? null,
        resolution: null,
        updated_at: createdAt,
      };
      this.#records.set(requestId, record);
      this.#persist();
      return { ok: true, created: true, record };
    });
  }

  /**
   * Atomically register a new request and invalidate older pending revisions
   * of the same subject in a single persist (one temp-file rename). Prevents a
   * crash between the two writes from leaving two pending cards for one subject.
   *
   * @param {object} request normalized DecisionRequest
   * @param {{message_id?: string, chat_id?: string, created_at?: string}} [meta]
   * @param {{now?: Date|string|number, reason?: string}} [options]
   * @returns {{ok: boolean, created: boolean, record: object, superseded: object[]}}
   */
  registerAndSupersede(request, meta = {}, options = {}) {
    const { now, reason } = options ?? {};
    return this.#withWriteLock(now, () => {
      const requestId = request?.request_id;
      if (typeof requestId !== 'string' || requestId === '') {
        throw new HitlStoreError('register requires a request with a request_id.');
      }
      const existing = this.#records.get(requestId);
      if (existing) {
        return {
          ok: true,
          created: false,
          record: existing,
          superseded: [],
        };
      }
      const createdAt = meta.created_at
        ? nowIso(meta.created_at)
        : nowIso(this.#now());
      const at = now ?? createdAt;
      const reasonValue = cleanSingleLine(reason, 'reason', '对象版本已更新');
      const subject = cleanSingleLine(
        request.subject_id,
        'subject_id',
      );
      const revision = cleanSingleLine(
        request.subject_revision,
        'subject_revision',
      );
      let superseded = [];
      if (subject !== null && revision !== null) {
        superseded = this.#applySuperseding({
          subject,
          revision,
          supersededBy: requestId,
          reason: reasonValue,
          atIso: nowIso(at),
          excludeId: requestId,
        });
      }
      const record = {
        request_id: requestId,
        status: 'pending',
        request,
        message_id: meta.message_id ?? null,
        chat_id: meta.chat_id ?? null,
        created_at: createdAt,
        expires_at: request.expires_at ?? null,
        resolution: null,
        updated_at: createdAt,
      };
      this.#records.set(requestId, record);
      this.#persist();
      return { ok: true, created: true, record, superseded };
    });
  }

  get(requestId) {
    this.#syncFromDisk(this.#now());
    const record = this.#records.get(requestId);
    return record ? structuredClone(record) : null;
  }

  list() {
    this.#syncFromDisk(this.#now());
    return [...this.#records.values()].map((record) => structuredClone(record));
  }

  /**
   * @param {object|null} record
   * @param {Date|string|number} [now]
   */
  isExpired(record, now = this.#now()) {
    if (!record || typeof record !== 'object') return true;
    if (record.status === 'expired') return true;
    if (record.expires_at === null || record.expires_at === undefined) return false;
    const expiresAt = isoMs(record.expires_at);
    if (!Number.isFinite(expiresAt)) return true;
    return expiresAt <= isoMs(now, Date.now());
  }

  /**
   * Idempotent pending -> resolved (or pending -> expired) transition.
   *
   * @param {string} requestId
   * @param {object} resolution
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  resolve(requestId, resolution, now = this.#now()) {
    return this.#withWriteLock(now, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };

      if (record.status === 'resolved') {
        return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
      }
      if (record.status === 'invalidated' || record.status === 'cancelled') {
        return { ok: false, reason: record.status, record: structuredClone(record) };
      }

      if (this.isExpired(record, operationNow)) {
        if (record.status !== 'expired') {
          record.status = 'expired';
          record.expired_reason = 'expires_at passed before resolution';
          record.updated_at = nowIso(operationNow);
          this.#persist();
        }
        return { ok: false, reason: 'expired', record: structuredClone(record) };
      }

      record.status = 'resolved';
      record.resolution = resolution ?? null;
      record.updated_at = nowIso(operationNow);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }

  /**
   * A `processing` record is stale when its reservation lease has expired or
   * its `started_at` is missing/invalid (e.g. after a bridge crash/restart).
   *
   * @param {object|null} record
   * @param {Date|string|number} [now]
   * @param {number} [leaseMs]
   */
  isProcessingStale(
    record,
    now = this.#now(),
    leaseMs = this.#processingLeaseMs,
  ) {
    const lease = validateLeaseMs(leaseMs);
    if (!record || typeof record !== 'object') return false;
    if (record.status !== 'processing') return false;
    const startedAt = isoMs(record.processing?.started_at);
    if (!Number.isFinite(startedAt)) return true;
    const nowMs = isoMs(now, Date.now());
    if (!Number.isFinite(nowMs)) return true;
    return nowMs - startedAt >= lease;
  }

  /**
   * Move every stale `processing` reservation back to `pending`, persist once
   * and return the reclaimed request ids. Active reservations stay untouched.
   *
   * @param {Date|string|number} [now]
   * @param {{leaseMs?: number}} [options]
   * @returns {string[]}
   */
  reclaimStaleProcessing(now = this.#now(), { leaseMs } = {}) {
    const lease =
      leaseMs === undefined ? this.#processingLeaseMs : validateLeaseMs(leaseMs);
    return this.#withWriteLock(now, () => {
      const at = nowIso(now);
      const reclaimed = [];
      for (const [requestId, record] of this.#records.entries()) {
        if (!record || record.status !== 'processing') continue;
        if (!this.isProcessingStale(record, now, lease)) continue;
        record.status = 'pending';
        record.processing = null;
        record.last_recovered_at = at;
        record.updated_at = at;
        reclaimed.push(requestId);
      }
      if (reclaimed.length > 0) this.#persist();
      return reclaimed;
    });
  }

  /**
   * Invalidate a pending (or stale processing) request. Never overwrites a
   * resolved decision; idempotent when already invalidated.
   *
   * @param {string} requestId
   * @param {{reason?: string, superseded_by?: string|null, now?: Date|string|number}} [options]
   */
  invalidate(requestId, { reason, superseded_by: supersededBy, now } = {}) {
    const reasonValue = cleanSingleLine(reason, 'reason');
    const supersededByValue = cleanSingleLine(
      supersededBy,
      'superseded_by',
    );
    return this.#lockWithStatus(requestId, 'invalidated', {
      reason: reasonValue,
      supersededBy: supersededByValue,
      now,
    });
  }

  /**
   * Cancel a pending (or stale processing) request. Never overwrites a
   * resolved decision; idempotent when already cancelled.
   *
   * @param {string} requestId
   * @param {{reason?: string, now?: Date|string|number}} [options]
   */
  cancel(requestId, { reason, now } = {}) {
    const reasonValue = cleanSingleLine(reason, 'reason');
    return this.#lockWithStatus(requestId, 'cancelled', {
      reason: reasonValue,
      supersededBy: null,
      now,
    });
  }

  #lockWithStatus(requestId, targetStatus, { reason, supersededBy, now }) {
    return this.#withWriteLock(now, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };
      if (record.status === 'resolved') {
        return {
          ok: false,
          reason: 'already_resolved',
          record: structuredClone(record),
        };
      }
      if (record.status === targetStatus) {
        return { ok: true, record: structuredClone(record) };
      }
      if (
        record.status === 'invalidated' ||
        record.status === 'cancelled' ||
        record.status === 'expired'
      ) {
        return {
          ok: false,
          reason: record.status,
          record: structuredClone(record),
        };
      }
      const at = operationNow;
      if (record.status === 'processing' && !this.isProcessingStale(record, at)) {
        return {
          ok: false,
          reason: 'processing',
          record: structuredClone(record),
        };
      }

      record.status = targetStatus;
      record.processing = null;
      if (targetStatus === 'invalidated') {
        record.invalidated_at = nowIso(at);
        record.invalidated_reason = reason;
        record.superseded_by = supersededBy;
      } else {
        record.cancelled_at = nowIso(at);
        record.cancelled_reason = reason;
      }
      record.updated_at = nowIso(at);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }

  /**
   * Invalidate every pending (or stale processing) request that targets the
   * same subject but an older/different revision. Persists once atomically.
   *
   * @param {string} subjectId
   * @param {string} currentRevision
   * @param {{superseded_by?: string|null, reason?: string, now?: Date|string|number}} [options]
   * @returns {Array<{request_id: string, message_id: string|null, chat_id: string|null, request: object, record: object}>}
   */
  invalidateSuperseded(
    subjectId,
    currentRevision,
    { superseded_by: supersededBy, reason, now } = {},
  ) {
    return this.#withWriteLock(now, () => {
      const reasonValue = cleanSingleLine(reason, 'reason', 'superseded');
      const supersededByValue = cleanSingleLine(
        supersededBy,
        'superseded_by',
      );
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return [];
      if (typeof currentRevision !== 'string' || currentRevision.trim() === '') {
        return [];
      }
      const subject = subjectId.trim();
      const revision = currentRevision.trim();
      const at = now ?? this.#now();
      const invalidated = this.#applySuperseding({
        subject,
        revision,
        supersededBy: supersededByValue,
        reason: reasonValue,
        atIso: nowIso(at),
        excludeId: supersededByValue,
      });
      if (invalidated.length > 0) this.#persist();
      return invalidated;
    });
  }

  #applySuperseding({
    subject,
    revision,
    supersededBy,
    reason,
    atIso,
    excludeId = null,
  }) {
    const invalidated = [];
    for (const [requestId, record] of this.#records.entries()) {
      if (!record || typeof record !== 'object') continue;
      if (excludeId && requestId === excludeId) continue;
      if (supersededBy && requestId === supersededBy) continue;
      if (record.request?.subject_id !== subject) continue;
      const recordRevision =
        typeof record.request?.subject_revision === 'string'
          ? record.request.subject_revision.trim()
          : null;
      if (recordRevision === revision) continue;
      if (record.status !== 'pending' && record.status !== 'processing') {
        continue;
      }
      if (
        record.status === 'processing' &&
        !this.isProcessingStale(record, atIso)
      ) {
        continue;
      }
      record.status = 'invalidated';
      record.processing = null;
      record.invalidated_at = atIso;
      record.invalidated_reason = reason;
      record.superseded_by = supersededBy;
      record.updated_at = atIso;
      invalidated.push({
        request_id: requestId,
        message_id: record.message_id ?? null,
        chat_id: record.chat_id ?? null,
        request: structuredClone(record.request),
        record: structuredClone(record),
      });
    }
    return invalidated;
  }

  /**
   * Atomically reserve a request for in-flight webhook delivery.
   *
   * Only one caller can move pending -> processing. Duplicate clicks get
   * `already_processing` without touching the webhook.
   *
   * @param {string} requestId
   * @param {{operator_id?: string, event_id?: string|null, choice_id?: string, choice_label?: string, input_text?: string, started_at?: string}} [processing]
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  beginProcessing(requestId, processing = {}, now = this.#now()) {
    return this.#withWriteLock(now, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };
      if (record.status === 'resolved') {
        return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
      }
      if (record.status === 'invalidated' || record.status === 'cancelled') {
        return { ok: false, reason: record.status, record: structuredClone(record) };
      }
      if (record.status === 'expired' || this.isExpired(record, operationNow)) {
        if (record.status !== 'expired') {
          record.status = 'expired';
          record.expired_reason = 'expires_at passed before processing';
          record.updated_at = nowIso(operationNow);
          this.#persist();
        }
        return { ok: false, reason: 'expired', record: structuredClone(record) };
      }
      if (record.status === 'processing') {
        if (this.isProcessingStale(record, operationNow)) {
          record.status = 'pending';
          record.processing = null;
          record.last_recovered_at = nowIso(operationNow);
        } else {
          return {
            ok: false,
            reason: 'already_processing',
            record: structuredClone(record),
          };
        }
      }

      record.status = 'processing';
      record.processing = {
        lease_id: randomUUID(),
        operator_id: processing.operator_id ?? null,
        event_id: processing.event_id ?? null,
        choice_id: processing.choice_id ?? null,
        choice_label: processing.choice_label ?? null,
        input_text: processing.input_text ?? '',
        started_at: processing.started_at
          ? nowIso(processing.started_at)
          : nowIso(operationNow),
      };
      record.last_error = null;
      record.updated_at = nowIso(operationNow);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }

  /**
   * Atomically finalize an in-flight request after the webhook confirmed
   * delivery. Only `processing` can become `resolved`. When the record carries
   * `processing.lease_id`, callers must pass the matching lease id; missing or
   * mismatched ids fail closed with `lease_mismatch` and zero writes.
   *
   * @param {string} requestId
   * @param {object} resolution
   * @param {{lease_id?: string, now?: Date|string|number}|string} [options]
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  commitResolved(requestId, resolution, options = {}) {
    const expectedLeaseId = leaseIdFrom(options);
    const optionNow =
      options && typeof options === 'object' ? options.now : undefined;
    return this.#withWriteLock(optionNow, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };
      if (!this.#leaseMatches(record, expectedLeaseId)) {
        return {
          ok: false,
          reason: 'lease_mismatch',
          record: structuredClone(record),
        };
      }
      if (record.status === 'resolved') {
        return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
      }
      if (record.status !== 'processing') {
        return { ok: false, reason: 'not_processing', record: structuredClone(record) };
      }

      record.status = 'resolved';
      record.resolution = resolution ?? null;
      record.processing = null;
      record.updated_at = nowIso(optionNow ?? operationNow);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }

  /**
   * Atomically roll an in-flight request back to `pending` after a failed
   * webhook delivery so the operator can click again safely. Lease fencing
   * matches `commitResolved`: a record carrying `processing.lease_id` requires
   * the matching `lease_id`.
   *
   * @param {string} requestId
   * @param {{reason?: string, lease_id?: string, now?: Date|string|number}|string} [options]
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  rollbackPending(requestId, options = {}, extra = {}) {
    let reason = null;
    let expectedLeaseId;
    let optionNow;
    if (typeof options === 'string') {
      expectedLeaseId = options;
      reason = extra?.reason ?? null;
      optionNow = extra?.now;
    } else {
      const normalized = options ?? {};
      reason = normalized.reason ?? null;
      optionNow = normalized.now;
      if (Object.prototype.hasOwnProperty.call(normalized, 'lease_id')) {
        expectedLeaseId = normalized.lease_id;
      } else if (typeof extra === 'string') {
        expectedLeaseId = extra;
      } else if (
        extra &&
        typeof extra === 'object' &&
        Object.prototype.hasOwnProperty.call(extra, 'lease_id')
      ) {
        expectedLeaseId = extra.lease_id;
      }
    }
    return this.#withWriteLock(optionNow, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };
      if (!this.#leaseMatches(record, expectedLeaseId)) {
        return {
          ok: false,
          reason: 'lease_mismatch',
          record: structuredClone(record),
        };
      }
      if (record.status === 'resolved') {
        return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
      }
      if (record.status !== 'processing') {
        return { ok: false, reason: 'not_processing', record: structuredClone(record) };
      }

      record.status = 'pending';
      record.processing = null;
      record.last_error = reason;
      record.updated_at = nowIso(optionNow ?? operationNow);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }

  /**
   * Lock a pending request without a user decision.
   *
   * @param {string} requestId
   * @param {string} [reason]
   */
  markExpired(requestId, reason = 'expired', now = this.#now()) {
    return this.#withWriteLock(now, (operationNow) => {
      const record = this.#records.get(requestId);
      if (!record) return { ok: false, reason: 'not_found', record: null };
      if (record.status === 'resolved') {
        return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
      }
      if (
        record.status === 'invalidated' ||
        record.status === 'cancelled' ||
        record.status === 'expired'
      ) {
        return {
          ok: false,
          reason:
            record.status === 'expired' ? 'already_expired' : record.status,
          record: structuredClone(record),
        };
      }
      record.status = 'expired';
      record.expired_reason = reason;
      record.updated_at = nowIso(operationNow);
      this.#persist();
      return { ok: true, record: structuredClone(record) };
    });
  }
}
