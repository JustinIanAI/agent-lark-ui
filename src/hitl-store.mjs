/**
 * Durable, atomic request state for `agent_hitl_v1`.
 *
 * A single JSON file holds every decision request. Writes go to a sibling
 * temporary file and are renamed into place, so a crash can never leave a
 * half-written store. All mutations are synchronous, which makes
 * register/resolve atomic within the bridge process (Node's single thread).
 */

import fs from 'node:fs';
import path from 'node:path';

export const STORE_VERSION = 1;
export const DEFAULT_PROCESSING_LEASE_MS = 120_000;
const COMPACT_AFTER_RECORDS = 2000;
const TERMINAL_STATUSES = new Set(['resolved', 'invalidated', 'cancelled']);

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

function cleanReason(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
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
   * A local active `processing` reservation always wins over disk state so a
   * background delivery can never lose its in-flight claim; otherwise a
   * terminal `resolved` record wins, and remaining conflicts resolve by newer
   * `updated_at`.
   */
  #syncFromDisk() {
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
      if (local.status === 'processing') continue;
      const localTerminal = TERMINAL_STATUSES.has(local.status);
      const diskTerminal = TERMINAL_STATUSES.has(diskRecord.status);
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
    const temporary = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(temporary, this.#filePath);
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
  register(request, meta = {}) {
    this.#syncFromDisk();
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
  }

  get(requestId) {
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    return record ? structuredClone(record) : null;
  }

  list() {
    this.#syncFromDisk();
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
  resolve(requestId, resolution) {
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    if (!record) return { ok: false, reason: 'not_found', record: null };

    if (record.status === 'resolved') {
      return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
    }
    if (record.status === 'invalidated' || record.status === 'cancelled') {
      return { ok: false, reason: record.status, record: structuredClone(record) };
    }

    if (this.isExpired(record)) {
      if (record.status !== 'expired') {
        record.status = 'expired';
        record.expired_reason = 'expires_at passed before resolution';
        record.updated_at = nowIso(this.#now());
        this.#persist();
      }
      return { ok: false, reason: 'expired', record: structuredClone(record) };
    }

    record.status = 'resolved';
    record.resolution = resolution ?? null;
    record.updated_at = nowIso(this.#now());
    this.#persist();
    return { ok: true, record: structuredClone(record) };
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
    return nowMs - startedAt > lease;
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
    this.#syncFromDisk();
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
  }

  /**
   * Invalidate a pending (or stale processing) request. Never overwrites a
   * resolved decision; idempotent when already invalidated.
   *
   * @param {string} requestId
   * @param {{reason?: string, superseded_by?: string|null, now?: Date|string|number}} [options]
   */
  invalidate(requestId, { reason, superseded_by: supersededBy, now } = {}) {
    return this.#lockWithStatus(requestId, 'invalidated', {
      reason,
      supersededBy,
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
    return this.#lockWithStatus(requestId, 'cancelled', {
      reason,
      supersededBy: null,
      now,
    });
  }

  #lockWithStatus(requestId, targetStatus, { reason, supersededBy, now }) {
    this.#syncFromDisk();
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
    const at = now ?? this.#now();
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
      record.invalidated_reason = cleanReason(reason);
      record.superseded_by = cleanReason(supersededBy);
    } else {
      record.cancelled_at = nowIso(at);
      record.cancelled_reason = cleanReason(reason);
    }
    record.updated_at = nowIso(at);
    this.#persist();
    return { ok: true, record: structuredClone(record) };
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
    this.#syncFromDisk();
    if (typeof subjectId !== 'string' || subjectId.trim() === '') return [];
    if (typeof currentRevision !== 'string' || currentRevision.trim() === '') {
      return [];
    }
    const subject = subjectId.trim();
    const revision = currentRevision.trim();
    const at = now ?? this.#now();
    const atIso = nowIso(at);
    const supersededByValue = cleanReason(supersededBy);
    const reasonValue = cleanReason(reason, 'superseded');
    const invalidated = [];
    let changed = false;

    for (const [requestId, record] of this.#records.entries()) {
      if (!record || typeof record !== 'object') continue;
      if (supersededByValue && requestId === supersededByValue) continue;
      if (record.request?.subject_id !== subject) continue;
      const recordRevision =
        typeof record.request?.subject_revision === 'string'
          ? record.request.subject_revision.trim()
          : null;
      if (recordRevision === revision) continue;
      if (record.status !== 'pending' && record.status !== 'processing') {
        continue;
      }
      if (record.status === 'processing' && !this.isProcessingStale(record, at)) {
        continue;
      }
      record.status = 'invalidated';
      record.processing = null;
      record.invalidated_at = atIso;
      record.invalidated_reason = reasonValue;
      record.superseded_by = supersededByValue;
      record.updated_at = atIso;
      changed = true;
      invalidated.push({
        request_id: requestId,
        message_id: record.message_id ?? null,
        chat_id: record.chat_id ?? null,
        request: structuredClone(record.request),
        record: structuredClone(record),
      });
    }
    if (changed) this.#persist();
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
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    if (!record) return { ok: false, reason: 'not_found', record: null };
    if (record.status === 'resolved') {
      return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
    }
    if (record.status === 'invalidated' || record.status === 'cancelled') {
      return { ok: false, reason: record.status, record: structuredClone(record) };
    }
    if (record.status === 'expired' || this.isExpired(record, now)) {
      if (record.status !== 'expired') {
        record.status = 'expired';
        record.expired_reason = 'expires_at passed before processing';
        record.updated_at = nowIso(this.#now());
        this.#persist();
      }
      return { ok: false, reason: 'expired', record: structuredClone(record) };
    }
    if (record.status === 'processing') {
      if (this.isProcessingStale(record, now)) {
        record.status = 'pending';
        record.processing = null;
        record.last_recovered_at = nowIso(now);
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
      operator_id: processing.operator_id ?? null,
      event_id: processing.event_id ?? null,
      choice_id: processing.choice_id ?? null,
      choice_label: processing.choice_label ?? null,
      input_text: processing.input_text ?? '',
      started_at: processing.started_at
        ? nowIso(processing.started_at)
        : nowIso(now),
    };
    record.last_error = null;
    record.updated_at = nowIso(now);
    this.#persist();
    return { ok: true, record: structuredClone(record) };
  }

  /**
   * Atomically finalize an in-flight request after the webhook confirmed
   * delivery. Only `processing` can become `resolved`.
   *
   * @param {string} requestId
   * @param {object} resolution
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  commitResolved(requestId, resolution) {
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    if (!record) return { ok: false, reason: 'not_found', record: null };
    if (record.status === 'resolved') {
      return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
    }
    if (record.status !== 'processing') {
      return { ok: false, reason: 'not_processing', record: structuredClone(record) };
    }

    record.status = 'resolved';
    record.resolution = resolution ?? null;
    record.processing = null;
    record.updated_at = nowIso(this.#now());
    this.#persist();
    return { ok: true, record: structuredClone(record) };
  }

  /**
   * Atomically roll an in-flight request back to `pending` after a failed
   * webhook delivery so the operator can click again safely.
   *
   * @param {string} requestId
   * @param {{reason?: string}} [options]
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  rollbackPending(requestId, { reason = null } = {}) {
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    if (!record) return { ok: false, reason: 'not_found', record: null };
    if (record.status === 'resolved') {
      return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
    }
    if (record.status !== 'processing') {
      return { ok: false, reason: 'not_processing', record: structuredClone(record) };
    }

    record.status = 'pending';
    record.processing = null;
    record.last_error = reason;
    record.updated_at = nowIso(this.#now());
    this.#persist();
    return { ok: true, record: structuredClone(record) };
  }

  /**
   * Lock a pending request without a user decision.
   *
   * @param {string} requestId
   * @param {string} [reason]
   */
  markExpired(requestId, reason = 'expired') {
    this.#syncFromDisk();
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
    record.updated_at = nowIso(this.#now());
    this.#persist();
    return { ok: true, record: structuredClone(record) };
  }
}
