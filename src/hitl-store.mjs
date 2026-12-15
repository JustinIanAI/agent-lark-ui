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
const COMPACT_AFTER_RECORDS = 2000;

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

function statFingerprint(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

export class HitlRequestStore {
  #filePath;
  #now;
  #records = new Map();
  #statSnapshot = null;

  /**
   * @param {object} [options]
   * @param {string|null} [options.filePath] null keeps an in-memory store
   * @param {() => (Date|string|number)} [options.now]
   */
  constructor({ filePath = null, now = () => new Date() } = {}) {
    this.#filePath = filePath ? path.resolve(filePath) : null;
    this.#now = now;
    this.#load();
  }

  get filePath() {
    return this.#filePath;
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
      const localResolved = local.status === 'resolved';
      const diskResolved = diskRecord.status === 'resolved';
      if (localResolved !== diskResolved) {
        if (diskResolved) merged.set(requestId, diskRecord);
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
   * Atomically reserve a request for in-flight webhook delivery.
   *
   * Only one caller can move pending -> processing. Duplicate clicks get
   * `already_processing` without touching the webhook.
   *
   * @param {string} requestId
   * @param {{operator_id?: string, event_id?: string|null, choice_id?: string, choice_label?: string, input_text?: string, started_at?: string}} [processing]
   * @returns {{ok: boolean, reason?: string, record: object|null}}
   */
  beginProcessing(requestId, processing = {}) {
    this.#syncFromDisk();
    const record = this.#records.get(requestId);
    if (!record) return { ok: false, reason: 'not_found', record: null };
    if (record.status === 'resolved') {
      return { ok: false, reason: 'already_resolved', record: structuredClone(record) };
    }
    if (record.status === 'expired' || this.isExpired(record)) {
      if (record.status !== 'expired') {
        record.status = 'expired';
        record.expired_reason = 'expires_at passed before processing';
        record.updated_at = nowIso(this.#now());
        this.#persist();
      }
      return { ok: false, reason: 'expired', record: structuredClone(record) };
    }
    if (record.status === 'processing') {
      return {
        ok: false,
        reason: 'already_processing',
        record: structuredClone(record),
      };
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
        : nowIso(this.#now()),
    };
    record.last_error = null;
    record.updated_at = nowIso(this.#now());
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
    record.status = 'expired';
    record.expired_reason = reason;
    record.updated_at = nowIso(this.#now());
    this.#persist();
    return { ok: true, record: structuredClone(record) };
  }
}
