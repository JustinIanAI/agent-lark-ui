/**
 * File-backed lock-free outbox compensation queue for `agent_hitl_v1`.
 *
 * State lives under `<dirname(filePath)>/<basename(filePath)>.d/` as one
 * immutable file per entry revision:
 * `o-<sha256_hex(identity)>.r<6-digit-revision>.json`.
 * Writers publish by hard-linking a complete, fully written temp file into
 * place (`fs.linkSync`), which the kernel resolves atomically without
 * clobbering an existing revision. There are no mutable files, no
 * `renameSync` overwrites and no lock/claim/reclaim files anywhere: every
 * concurrency conflict is resolved purely by revision CAS + lease fencing.
 *
 * Delivery identity is a canonical JSON array tuple hashed with SHA-256
 * (never delimiter concatenation), kind-separated for webhook vs card_patch.
 *
 * Pure reads (`status`, `list`, `readRevisions`) never write to disk and
 * never mutate module state: corruption counts are computed per scan.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OUTBOX_STORE_VERSION = 1;
export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_LEASE_MS = 120_000;
export const OUTBOX_MAX_ENTRY_BYTES = 256_000;
export const OUTBOX_COMPACT_AFTER_MS = 86_400_000;
export const OUTBOX_RETRY_LIMIT = 8;
export const ORPHAN_TMP_MAX_AGE_MS = 600_000;

const OUTBOX_ENTRY_RE = /^o-([0-9a-f]{64})-r(\d{6})\.json$/;
const TMP_FILE_PREFIX = '.tmp-';

const OUTBOX_STATES = new Set([
  'pending',
  'in_flight',
  'delivered',
  'dead_letter',
  'compacted',
]);
const TERMINAL_STATES = new Set(['delivered', 'dead_letter', 'compacted']);

export class OutboxStoreError extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'OutboxStoreError';
    if (cause !== undefined) this.cause = cause;
  }
}

export class OutboxStoreConflictError extends OutboxStoreError {
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = 'OutboxStoreConflictError';
    this.code = 'CAS_CONFLICT';
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function isoNow(nowValue, fallbackMs = Date.now()) {
  if (nowValue === undefined || nowValue === null) return new Date(fallbackMs).toISOString();
  if (typeof nowValue === 'number' && Number.isFinite(nowValue)) {
    return new Date(nowValue).toISOString();
  }
  if (typeof nowValue === 'string') return nowValue;
  if (nowValue instanceof Date) return nowValue.toISOString();
  return new Date(fallbackMs).toISOString();
}

function isoMs(value, fallbackMs = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (value instanceof Date) return value.getTime();
  return fallbackMs;
}

function entryFileName(outboxId, revision) {
  const identity = outboxId.startsWith('o-') ? outboxId.slice(2) : outboxId;
  return `o-${identity}-r${String(revision).padStart(6, '0')}.json`;
}

function entryPath(storeDir, outboxId, revision) {
  return path.join(storeDir, entryFileName(outboxId, revision));
}

function entryDirName(outboxId) {
  return `o-${outboxId.startsWith('o-') ? outboxId.slice(2) : outboxId}`;
}

function canonicalTuple(kind, identity) {
  if (kind === 'webhook') {
    return JSON.stringify([
      'webhook',
      String(identity.request_id ?? ''),
      identity.execution_id ?? null,
    ]);
  }
  if (kind === 'card_patch') {
    return JSON.stringify([
      'card_patch',
      String(identity.request_id ?? ''),
      String(identity.message_id ?? ''),
      String(identity.target_state ?? ''),
      String(identity.card_revision ?? ''),
    ]);
  }
  throw new OutboxStoreError(`Unknown outbox kind: ${String(kind)}`);
}

function validateIdentity(kind, identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    throw new OutboxStoreError('outbox identity must be an object.');
  }
  if (kind === 'webhook') {
    const requestId = String(identity.request_id ?? '');
    const executionId = identity.execution_id ?? null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) {
      throw new OutboxStoreError(
        'webhook request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    if (executionId !== null && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(String(executionId))) {
      throw new OutboxStoreError(
        'webhook execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric or null.',
      );
    }
    return { request_id: requestId, execution_id: executionId };
  }
  if (kind === 'card_patch') {
    const requestId = String(identity.request_id ?? '');
    const messageId = String(identity.message_id ?? '');
    const targetState = String(identity.target_state ?? '');
    const cardRevision = String(identity.card_revision ?? '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) {
      throw new OutboxStoreError(
        'card_patch request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      );
    }
    if (!/^om_[A-Za-z0-9_-]{1,}$/.test(messageId)) {
      throw new OutboxStoreError('card_patch message_id must start with "om_".');
    }
    if (!['processing', 'retry', 'resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled'].includes(targetState)) {
      throw new OutboxStoreError(`card_patch target_state is invalid: ${targetState}`);
    }
    if (cardRevision === '') {
      throw new OutboxStoreError('card_patch card_revision must be non-empty.');
    }
    return {
      request_id: requestId,
      message_id: messageId,
      target_state: targetState,
      card_revision: cardRevision,
    };
  }
  throw new OutboxStoreError(`Unknown outbox kind: ${String(kind)}`);
}

function defaultScrubber(text) {
  return String(text);
}

export function createOutboxStore({
  filePath = null,
  now = () => new Date().toISOString(),
  scrubber = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  leaseMs = DEFAULT_LEASE_MS,
  backoffMs,
  baseBackoffMs,
  maxBackoffMs,
  auditLog = null,
  readOnly = false,
} = {}) {
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new TypeError('maxAttempts must be a positive integer.');
  }
  if (leaseMs !== undefined && (!Number.isFinite(leaseMs) || leaseMs <= 0)) {
    throw new TypeError('leaseMs must be a positive number.');
  }
  if (baseBackoffMs !== undefined && (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0)) {
    throw new TypeError('baseBackoffMs must be a non-negative number.');
  }
  if (maxBackoffMs !== undefined && (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0)) {
    throw new TypeError('maxBackoffMs must be a non-negative number.');
  }
  const resolvedPath = filePath ? path.resolve(filePath) : null;
  const storeDir = resolvedPath
    ? path.join(path.dirname(resolvedPath), `${path.basename(resolvedPath)}.d`)
    : null;
  const scrub = typeof scrubber === 'function' ? scrubber : defaultScrubber;
  const clock = now;
  const maxAttemptsResolved = maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const leaseMsResolved = leaseMs ?? DEFAULT_LEASE_MS;

  // Worker-style backoff configuration: base * 2^(attempts-1), capped.
  const baseBackoffResolved = baseBackoffMs ?? 1000;
  const maxBackoffResolved = maxBackoffMs ?? 60_000;
  const backoffFn =
    typeof backoffMs === 'function'
      ? backoffMs
      : backoffMs !== undefined
        ? () => backoffMs
        : ((attempts) => Math.min(maxBackoffResolved, baseBackoffResolved * 2 ** Math.max(0, attempts - 1)));

  function auditEvent(kind, data) {
    if (!auditLog || typeof auditLog.record !== 'function') return;
    try {
      auditLog.record({
        event: kind,
        event_ts: clock(),
        // B5/R2: outbox audit events always carry the real request_id at
        // top level (identity first, then payload, then extra) — never null.
        request_id:
          data?.identity?.request_id ??
          data?.request_id ??
          data?.extra?.request_id ??
          data?.data?.request_id ??
          null,
        data: {
          outbox_id: data?.outbox_id ?? null,
          kind: data?.kind ?? null,
          state: data?.state ?? null,
          ...(data?.extra ?? {}),
        },
      });
    } catch {
      // audit is best-effort; never break queue operations
    }
  }

  function ensureStoreDir() {
    if (!storeDir || readOnly) return;
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(storeDir, 0o700);
    } catch {
      // best-effort mode hardening
    }
  }

  function readdirSafe(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new OutboxStoreError(`Unable to read outbox directory (${dir}).`, { cause: error });
    }
  }

  /**
   * Hardened read: O_NOFOLLOW open + lstat/fstat regular-file check + bounded
   * byte cap before JSON.parse. Oversized or non-regular files count as
   * corrupt and are never parsed.
   */
  function readText(file) {
    let fd = null;
    let lstat = null;
    try {
      lstat = fs.lstatSync(file);
      if (!lstat.isFile()) return { text: null, quarantined: true };
      let flags = fs.constants.O_RDONLY;
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        flags |= fs.constants.O_NOFOLLOW;
      }
      fd = fs.openSync(file, flags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { text: null, quarantined: true };
      if (stat.size > OUTBOX_MAX_ENTRY_BYTES) {
        return { text: null, quarantined: true };
      }
      const chunks = [];
      let total = 0;
      while (total < stat.size) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size - total));
        const read = fs.readSync(fd, chunk, 0, chunk.length, total);
        if (read === 0) break;
        chunks.push(chunk.subarray(0, read));
        total += read;
      }
      return { text: Buffer.concat(chunks).toString('utf8'), quarantined: false };
    } catch (error) {
      if (error?.code === 'ENOENT') return { text: null, quarantined: false };
      // ELOOP / ENOENT-on-symlink / permission errors are deterministic
      // corruption: fail closed, never silently skip.
      return { text: null, quarantined: true };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }
  }

  function parseEnvelope(text, file) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new OutboxStoreError(`Outbox entry file is corrupt (${file}); refusing to read.`);
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.store_version !== OUTBOX_STORE_VERSION ||
      !Number.isInteger(parsed.revision) ||
      parsed.revision < 1 ||
      typeof parsed.outbox_id !== 'string' ||
      !parsed.outbox_id.startsWith('o-')
    ) {
      throw new OutboxStoreError(`Outbox entry file is corrupt (${file}); invalid envelope.`);
    }
    if (!OUTBOX_STATES.has(parsed.state)) {
      throw new OutboxStoreError(`Outbox entry file is corrupt (${file}); invalid state.`);
    }
    return parsed;
  }

  /**
   * Re-scan all revision files for one outbox_id, sorted oldest to newest.
   * Pure and deterministic: corrupt files count per scan and are never
   * masked by older valid revisions (fail-closed on the highest raw
   * revision).
   */
  function readRevisions(outboxId) {
    if (!storeDir) return [];
    const names = readdirSafe(storeDir) ?? [];
    const prefix = entryDirName(outboxId);
    const matched = [];
    for (const name of names) {
      if (!name.startsWith(`${prefix}-r`)) continue;
      const revision = Number(name.slice(prefix.length + 2, prefix.length + 8));
      if (!Number.isInteger(revision) || revision < 1) continue;
      matched.push({ name, revision });
    }
    matched.sort((a, b) => a.revision - b.revision);
    const entries = [];
    let corruptCount = 0;
    for (const item of matched) {
      const file = path.join(storeDir, item.name);
      let read;
      try {
        read = readText(file);
      } catch {
        corruptCount += 1;
        continue;
      }
      if (read.quarantined || read.text === null) {
        corruptCount += 1;
        continue;
      }
      try {
        entries.push(parseEnvelope(read.text, file));
      } catch {
        corruptCount += 1;
      }
    }
    if (corruptCount > 0 && entries.length > 0) {
      // Fail closed: a corrupt revision at or above the newest readable
      // one means the entry's live state is unknown.
      return { entries, corruptCount };
    }
    return { entries, corruptCount };
  }

  function highestRevision(outboxId) {
    const scan = readRevisions(outboxId);
    if (scan.corruptCount > 0) {
      // Corrupt revision present: fail closed — the entry is corrupt, the
      // newest readable revision must not be reported as live state.
      return { revision: 0, entry: null, corrupt: true };
    }
    return scan.entries.length
      ? { revision: scan.entries[scan.entries.length - 1].revision, entry: scan.entries[scan.entries.length - 1], corrupt: false }
      : { revision: 0, entry: null, corrupt: false };
  }

  /**
   * wx temp + fsync + linkSync CAS publish. Returns null on EEXIST conflict.
   * fsync failures are NOT swallowed: an unwritten temp must never link.
   */
  function publish(nextRevision, envelope) {
    if (!storeDir || readOnly) {
      return { ok: true, revision: nextRevision };
    }
    ensureStoreDir();
    const target = entryPath(storeDir, envelope.outbox_id, nextRevision);
    const temp = path.join(
      storeDir,
      `${TMP_FILE_PREFIX}${process.pid}-${randomUUID()}`,
    );
    let fd = null;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.linkSync(temp, target);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
      if (error?.code === 'EEXIST') return { ok: false, conflict: true };
      throw new OutboxStoreError(`Unable to publish outbox revision (${target}).`, { cause: error });
    }
    try {
      fs.unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    // Mandatory post-link highest-revision re-scan.
    const state = highestRevision(envelope.outbox_id);
    if (state.entry && state.entry.revision === nextRevision) {
      return { ok: true, revision: nextRevision, entry: state.entry };
    }
    return { ok: true, revision: nextRevision };
  }

  function buildEnvelope(outboxId, kind, state, {
    attempts = 0,
    maxAttempts: bound = maxAttemptsResolved,
    leaseId = null,
    generation = 0,
    nextAttemptAt = null,
    leaseExpiresAt = null,
    payload = {},
    error = null,
    nowMs,
    createdAt = null,
    identity = null,
  }) {
    const stamp = isoNow(clock === undefined ? undefined : clock(nowMs ?? Date.now()));
    return {
      store_version: OUTBOX_STORE_VERSION,
      revision: 0,
      outbox_id: outboxId,
      kind,
      state,
      attempts,
      max_attempts: bound,
      lease_id: leaseId,
      generation,
      next_attempt_at: nextAttemptAt,
      lease_expires_at: leaseExpiresAt,
      created_at: createdAt ?? stamp,
      updated_at: stamp,
      identity: identity ? scrubJson(scrub, identity) : null,
      payload: scrubJson(scrub, payload),
      error: error === null ? null : scrub(error),
    };
  }

  function scrubJson(scrub, value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map((item) => scrubJson(scrub, item));
    if (typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = scrubJson(scrub, item);
      return out;
    }
    return value;
  }

  function enqueueUnique(kind, identity) {
    const valid = validateIdentity(kind, identity);
    const tuple = canonicalTuple(kind, valid);
    const outboxId = `o-${sha256Hex(tuple)}`;
    const existing = highestRevision(outboxId);
    if (existing.entry) {
      return { ...existing.entry, outbox_id: outboxId, already_enqueued: true };
    }
    // Custom per-entry maxAttempts (from identity or payload) overrides store default.
    const entryMaxAttempts =
      Number.isInteger(identity?.maxAttempts) && identity.maxAttempts >= 1
        ? identity.maxAttempts
        : Number.isInteger(identity?.payload?.maxAttempts) && identity.payload.maxAttempts >= 1
          ? identity.payload.maxAttempts
          : undefined;
    const envelope = buildEnvelope(outboxId, kind, 'pending', {
      attempts: 0,
      maxAttempts: entryMaxAttempts,
      nextAttemptAt: isoNow(clock()),
      // B5: persist the delivery identity verbatim so enqueued entries
      // carry (request_id, message_id, target_state, card_revision).
      identity: valid,
      payload: identity?.payload ?? {},
    });
    envelope.revision = 1;
    const published = publish(1, envelope);
    if (!published.ok) {
      const current = highestRevision(outboxId);
      if (current.entry) return { ...current.entry, outbox_id: outboxId, already_enqueued: true };
      throw new OutboxStoreConflictError(
        `Outbox entry ${outboxId} was concurrently published.`,
      );
    }
    const current = highestRevision(outboxId);
    auditEvent('outbox_enqueued', { outbox_id: outboxId, kind, state: 'pending', extra: { request_id: valid.request_id } });
    return { ...(current.entry ?? envelope), outbox_id: outboxId, revision: 1, already_enqueued: false };
  }

  function claimNext(nowValue, opts = {}) {
    if (!storeDir) return null;
    if (
      opts?.leaseMs !== undefined &&
      (!Number.isFinite(opts.leaseMs) || opts.leaseMs <= 0)
    ) {
      throw new TypeError('leaseMs must be a positive number.');
    }
    const effectiveLeaseMs = opts?.leaseMs ?? leaseMsResolved;
    const names = readdirSafe(storeDir) ?? [];
    const groups = new Map();
    for (const name of names) {
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      if (!groups.has(outboxId)) groups.set(outboxId, []);
      groups.get(outboxId).push({ name, revision: Number(match[2]) });
    }
    const claimable = [];
    for (const [outboxId, items] of groups.entries()) {
      items.sort((a, b) => a.revision - b.revision);
      const latest = items[items.length - 1];
      const file = path.join(storeDir, latest.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      let entry;
      try {
        entry = parseEnvelope(read.text, file);
      } catch {
        continue;
      }
      if (entry.state !== 'pending') continue;
      if (isoMs(entry.next_attempt_at, 0) > isoMs(nowValue, Date.now())) continue;
      // B-02 lock: bound enforcement BEFORE claiming. An entry that has
      // already exhausted its attempts is dead-lettered directly; the
      // return value is null (never the dead_letter entry as work).
      if (entry.attempts >= entry.max_attempts) {
        const dead = buildEnvelope(outboxId, entry.kind, 'dead_letter', {
          attempts: entry.attempts,
          maxAttempts: entry.max_attempts,
          error: 'max_attempts_exceeded_before_claim',
          payload: entry.payload,
          identity: entry.identity,
          nowMs: isoMs(nowValue, Date.now()),
          createdAt: entry.created_at,
        });
        dead.revision = entry.revision + 1;
        const published = publish(dead.revision, dead);
        if (!published.ok) continue;
        auditEvent('outbox_dead_letter', { outbox_id: outboxId, kind: entry.kind, state: 'dead_letter', request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null });
        continue;
      }
      claimable.push({ entry, outboxId, revision: entry.revision });
    }
    if (claimable.length === 0) return null;
    claimable.sort((a, b) => a.entry.next_attempt_at.localeCompare(b.entry.next_attempt_at));
    const winner = claimable[0];
    const nowIso = isoNow(nowValue);
    const next = buildEnvelope(winner.outboxId, winner.entry.kind, 'in_flight', {
      attempts: winner.entry.attempts + 1,
      maxAttempts: winner.entry.max_attempts,
      leaseId: randomUUID(),
      generation: winner.entry.generation + 1,
      nextAttemptAt: winner.entry.next_attempt_at,
      leaseExpiresAt: new Date(isoMs(nowValue, Date.now()) + effectiveLeaseMs).toISOString(),
      payload: winner.entry.payload,
      identity: winner.entry.identity,
      nowMs: isoMs(nowValue, Date.now()),
      createdAt: winner.entry.created_at,
    });
    next.revision = winner.revision + 1;
    const published = publish(next.revision, next);
    if (!published.ok) {
      return null;
    }
    const current = highestRevision(winner.outboxId);
    return current.entry ?? next;
  }

  function fencedMark(outboxId, leaseId, { generation, now: nowValue, maxAttempts } = {}, build) {
    const current = highestRevision(outboxId);
    const entry = current.entry;
    if (!entry) {
      throw new OutboxStoreError(`Outbox entry not found: ${outboxId}`, { cause: null });
    }
    // R2-B1: when a caller (worker) tightens the bound, the effective bound
    // is min(entry.max_attempts, workerMaxAttempts).
    const effectiveMaxAttempts =
      Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts < entry.max_attempts
        ? maxAttempts
        : entry.max_attempts;
    if (entry.state !== 'in_flight') {
      const error = new OutboxStoreError(
        `Outbox entry ${outboxId} is ${entry.state}, not in_flight.`,
      );
      error.code = 'ALREADY_TERMINAL';
      throw error;
    }
    if (entry.lease_id !== leaseId) {
      const error = new OutboxStoreError(
        `Outbox entry ${outboxId} completion rejected: stale lease.`,
      );
      error.code = 'STALE_LEASE';
      throw error;
    }
    if (generation !== undefined && generation !== null && entry.generation !== generation) {
      const error = new OutboxStoreError(
        `Outbox entry ${outboxId} completion rejected: generation mismatch.`,
      );
      error.code = 'STALE_LEASE';
      throw error;
    }
    // Lease expiry fence: an expired lease can never complete.
    if (isoMs(entry.lease_expires_at, NaN) <= isoMs(nowValue ?? clock(), Date.now())) {
      const error = new OutboxStoreError(
        `Outbox entry ${outboxId} completion rejected: lease expired.`,
      );
      error.code = 'STALE_LEASE';
      throw error;
    }
    const next = build(entry, effectiveMaxAttempts);
    next.revision = entry.revision + 1;
    const published = publish(next.revision, next);
    if (!published.ok) {
      // CAS conflict: re-read and fail closed — never return a silent success.
      const fresh = highestRevision(outboxId);
      if (!fresh.entry) {
        const error = new OutboxStoreError(
          `Outbox entry ${outboxId} completion lost a CAS race.`,
        );
        error.code = 'CAS_CONFLICT';
        throw error;
      }
      if (fresh.entry.state !== entry.state || fresh.entry.lease_id !== leaseId) {
        const error = fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId
          ? new OutboxStoreError(
              `Outbox entry ${outboxId} completion rejected: stale lease.`,
            )
          : new OutboxStoreError(
              `Outbox entry ${outboxId} completion lost a CAS race.`,
            );
        error.code =
          fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId
            ? 'STALE_LEASE'
            : 'CAS_CONFLICT';
        throw error;
      }
      const error = new OutboxStoreError(
        `Outbox entry ${outboxId} completion lost a CAS race.`,
      );
      error.code = 'CAS_CONFLICT';
      throw error;
    }
    const fresh = highestRevision(outboxId);
    // B5/R2: terminal audit events are emitted ONLY for terminal states —
    // a temporary failure (pending retry) emits NO terminal event.
    if (next.state === 'delivered') {
      auditEvent('outbox_delivered', {
        outbox_id: outboxId,
        kind: next.kind,
        state: next.state,
        request_id: next.identity?.request_id ?? next.payload?.request_id ?? null,
      });
    } else if (next.state === 'dead_letter') {
      auditEvent('outbox_dead_letter', {
        outbox_id: outboxId,
        kind: next.kind,
        state: next.state,
        request_id: next.identity?.request_id ?? next.payload?.request_id ?? null,
      });
    }
    return fresh.entry ?? next;
  }

  function markDelivered(outboxId, leaseId, opts = {}) {
    return fencedMark(
      outboxId,
      leaseId,
      opts,
      (entry, effectiveMaxAttempts) =>
        buildEnvelope(outboxId, entry.kind, 'delivered', {
          attempts: entry.attempts,
          maxAttempts: effectiveMaxAttempts,
          leaseId: null,
          generation: entry.generation,
          payload: entry.payload,
          identity: entry.identity,
          nowMs: isoMs(opts.now ?? entry.updated_at, Date.now()),
          createdAt: entry.created_at,
        }),
    );
  }

  function markFailed(outboxId, leaseId, error, opts = {}) {
    return fencedMark(
      outboxId,
      leaseId,
      opts,
      (entry, effectiveMaxAttempts) => {
        const errorText = error === undefined || error === null ? null : String(error);
        const failNowMs = isoMs(opts.now ?? clock(), Date.now());
        if (entry.attempts >= effectiveMaxAttempts) {
          return buildEnvelope(outboxId, entry.kind, 'dead_letter', {
            attempts: entry.attempts,
            maxAttempts: effectiveMaxAttempts,
            error: errorText,
            payload: entry.payload,
            identity: entry.identity,
            nowMs: failNowMs,
            createdAt: entry.created_at,
          });
        }
        const backoff =
          typeof opts.backoffMs === 'function'
            ? opts.backoffMs(entry.attempts)
            : opts.backoffMs !== undefined
              ? opts.backoffMs
              : opts.baseBackoffMs !== undefined || opts.maxBackoffMs !== undefined
                ? Math.min(
                    opts.maxBackoffMs ?? maxBackoffResolved,
                    (opts.baseBackoffMs ?? baseBackoffResolved) * 2 ** Math.max(0, entry.attempts - 1),
                  )
                : backoffFn(entry.attempts);
        if (!Number.isFinite(backoff) || backoff < 0) {
          throw new TypeError('backoffMs must resolve to a non-negative finite number.');
        }
        return buildEnvelope(outboxId, entry.kind, 'pending', {
          attempts: entry.attempts,
          maxAttempts: entry.max_attempts,
          nextAttemptAt: new Date(failNowMs + backoff).toISOString(),
          error: errorText,
          payload: entry.payload,
          identity: entry.identity,
          nowMs: failNowMs,
          createdAt: entry.created_at,
        });
      },
    );
  }

  function reclaimExpiredLease(outboxId, nowValue) {
    const current = highestRevision(outboxId);
    const entry = current.entry;
    if (!entry) {
      throw new OutboxStoreError(`Outbox entry not found: ${outboxId}`);
    }
    if (entry.state !== 'in_flight') return entry;
    if (isoMs(entry.lease_expires_at, NaN) > isoMs(nowValue, Date.now())) return entry;
    const next = buildEnvelope(outboxId, entry.kind, 'pending', {
      attempts: entry.attempts,
      maxAttempts: entry.max_attempts,
      generation: entry.generation,
      nextAttemptAt: entry.next_attempt_at,
      payload: entry.payload,
      identity: entry.identity,
      nowMs: isoMs(nowValue, Date.now()),
      createdAt: entry.created_at,
    });
    next.revision = entry.revision + 1;
    const published = publish(next.revision, next);
    if (!published.ok) {
      const fresh = highestRevision(outboxId);
      return fresh.entry ?? entry;
    }
    return highestRevision(outboxId).entry ?? next;
  }

  function recover(nowValue) {
    if (!storeDir) return { recovered: 0, dead_lettered: 0 };
    // Bounded orphan temp cleanup: only stale temp files (older than
    // ORPHAN_TMP_MAX_AGE_MS) are removed — fresh temps from a live writer
    // are preserved.
    const nowMs = isoMs(nowValue, Date.now());
    const names = readdirSafe(storeDir) ?? [];
    for (const name of names) {
      if (!name.startsWith(TMP_FILE_PREFIX)) continue;
      try {
        const stat = fs.statSync(path.join(storeDir, name));
        if (stat.mtimeMs >= nowMs - ORPHAN_TMP_MAX_AGE_MS) continue;
        fs.unlinkSync(path.join(storeDir, name));
      } catch {
        // best-effort
      }
    }
    const groups = new Map();
    for (const name of names) {
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      if (!groups.has(outboxId)) groups.set(outboxId, []);
      groups.get(outboxId).push({ name, revision: Number(match[2]) });
    }
    let recovered = 0;
    let deadLettered = 0;
    for (const [outboxId, items] of groups.entries()) {
      items.sort((a, b) => a.revision - b.revision);
      const latest = items[items.length - 1];
      const file = path.join(storeDir, latest.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      let entry;
      try {
        entry = parseEnvelope(read.text, file);
      } catch {
        continue;
      }
      if (entry.state !== 'in_flight') continue;
      if (isoMs(entry.lease_expires_at, NaN) <= nowMs) {
        if (entry.attempts >= entry.max_attempts) {
          // B-02 lock: expired lease at the bound dead-letters directly.
          const dead = buildEnvelope(outboxId, entry.kind, 'dead_letter', {
            attempts: entry.attempts,
            maxAttempts: entry.max_attempts,
            error: 'max_attempts_exceeded_after_crash',
            payload: entry.payload,
            identity: entry.identity,
            nowMs,
            createdAt: entry.created_at,
          });
          dead.revision = entry.revision + 1;
          publish(dead.revision, dead);
          auditEvent('outbox_dead_letter', { outbox_id: outboxId, kind: entry.kind, state: 'dead_letter', request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null });
          deadLettered += 1;
        } else {
          const next = buildEnvelope(outboxId, entry.kind, 'pending', {
            attempts: entry.attempts,
            maxAttempts: entry.max_attempts,
            generation: entry.generation,
            nextAttemptAt: entry.next_attempt_at,
            payload: entry.payload,
            identity: entry.identity,
            nowMs,
            createdAt: entry.created_at,
          });
          next.revision = entry.revision + 1;
          publish(next.revision, next);
          recovered += 1;
        }
      }
    }
    return { recovered, dead_lettered: deadLettered };
  }

  function compact(nowValue) {
    if (!storeDir) return { compacted: 0 };
    const names = readdirSafe(storeDir) ?? [];
    const groups = new Map();
    for (const name of names) {
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      if (!groups.has(outboxId)) groups.set(outboxId, []);
      groups.get(outboxId).push({ name, revision: Number(match[2]) });
    }
    const nowMs = isoMs(nowValue, Date.now());
    let compacted = 0;
    for (const [outboxId, items] of groups.entries()) {
      items.sort((a, b) => a.revision - b.revision);
      const highest = items[items.length - 1];
      const file = path.join(storeDir, highest.name);
      let read;
      try {
        read = readText(file);
      } catch {
        continue;
      }
      if (read.quarantined || read.text === null) continue;
      let entry;
      try {
        entry = parseEnvelope(read.text, file);
      } catch {
        continue;
      }
      if (!TERMINAL_STATES.has(entry.state)) continue;
      if (entry.state === 'compacted') continue;
      if (isoMs(entry.updated_at, NaN) > nowMs - OUTBOX_COMPACT_AFTER_MS) continue;
      // Tombstone fence FIRST: a concurrent completion gets EEXIST and aborts.
      const tombstone = buildEnvelope(outboxId, entry.kind, 'compacted', {
        attempts: entry.attempts,
        maxAttempts: entry.max_attempts,
        payload: {},
        identity: entry.identity,
        nowMs,
        createdAt: entry.created_at,
      });
      tombstone.revision = entry.revision + 1;
      const published = publish(tombstone.revision, tombstone);
      if (!published.ok) continue;
      const hash = `${entryDirName(outboxId)}-r`;
      for (let revision = 1; revision <= entry.revision; revision += 1) {
        const oldPath = path.join(
          storeDir,
          `o-${outboxId.slice(2)}-r${String(revision).padStart(6, '0')}.json`,
        );
        try {
          fs.unlinkSync(oldPath);
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            // best-effort exact-enumerated cleanup
          }
        }
      }
      compacted += 1;
    }
    return { compacted };
  }

  function status() {
    const counts = {
      pending: 0,
      in_flight: 0,
      delivered: 0,
      dead_letter: 0,
      compacted: 0,
      corrupt: 0,
    };
    if (!storeDir) return counts;
    const names = readdirSafe(storeDir) ?? [];
    const seen = new Set();
    for (const name of names) {
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      if (seen.has(outboxId)) continue;
      seen.add(outboxId);
      const scan = readRevisions(outboxId);
      if (scan.corruptCount > 0) {
        counts.corrupt += 1;
        continue;
      }
      const entry = scan.entries[scan.entries.length - 1];
      if (!entry) {
        counts.corrupt += 1;
        continue;
      }
      if (counts[entry.state] !== undefined) counts[entry.state] += 1;
    }
    return counts;
  }

  function list({ state = null, limit = 100 } = {}) {
    if (!storeDir) return [];
    const names = readdirSafe(storeDir) ?? [];
    const groups = new Map();
    for (const name of names) {
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      if (!groups.has(outboxId)) groups.set(outboxId, []);
      groups.get(outboxId).push({ name, revision: Number(match[2]) });
    }
    const out = [];
    for (const [outboxId, items] of groups.entries()) {
      items.sort((a, b) => a.revision - b.revision);
      const scan = readRevisions(outboxId);
      if (scan.corruptCount > 0) continue;
      const entry = scan.entries[scan.entries.length - 1];
      if (!entry) continue;
      if (state !== null && entry.state !== state) continue;
      out.push({ ...entry, outbox_id: outboxId });
    }
    out.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
    return out.slice(0, limit);
  }

  // Recovery runs on open (unless read-only): expired in_flight leases
  // return to pending (attempts intact) unless the bound is reached, in
  // which case the entry dead-letters directly (B-02 lock at both
  // recovery points).
  if (!readOnly) recover(clock());

  return {
    enqueueUnique,
    claimNext,
    markDelivered,
    markFailed,
    reclaimExpiredLease,
    compact,
    recover,
    status,
    list,
    get filePath() {
      return resolvedPath;
    },
  };
}
