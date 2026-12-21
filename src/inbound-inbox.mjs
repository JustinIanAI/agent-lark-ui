/**
 * Zero-dependency durable local inbound inbox for `agent-lark-ui`
 * (`v0.9.1` reliable-inbound-delivery, ADR-RID-002/003/008/009/010).
 *
 * State lives under `<inboxDir>` as one IMMUTABLE revision file per state
 * change: `i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`
 * (mode 0600) plus per-chat sweep cursors
 * `<inboxDir>/watermarks/<sha256_hex(chat_id)>.json`. Writers publish by
 * hard-linking a complete, fully written temp file into place
 * (`fs.linkSync`) — the kernel-atomic primitive: if the target already
 * exists the call fails with EEXIST and NOTHING is clobbered, so two
 * concurrent writers can never overwrite each other. There is no
 * `renameSync` anywhere: rename is an UNCONDITIONAL replace (last-writer-
 * wins masquerading as CAS).
 *
 * Delivery states: `received` → `in_flight` → `dispatched` → `acked` plus
 * terminal `dead_letter`. Enrichment is a separate fenced lease
 * (`pending` → `claimed` → `done` | `failed`) that never touches the
 * delivery state.
 *
 * The scrubber is REQUIRED at construction and is applied to the ENTIRE
 * serialized envelope before every write, so no configured service secret
 * (webhook URL / appSecret / appId) ever lands in an inbox file.
 *
 * Pure reads (`recordFor`, `listByChat`, `status`, cursor read) never
 * write; every timestamp comes from the injected `now`.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  deriveContextHintFromRecord,
  normalizeContextHint,
} from './context-hint.mjs';

export const INBOUND_INBOX_VERSION = 1;
export const INBOUND_MAX_RECORD_BYTES = 256_000;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_ACK_TIMEOUT_MS = 60_000;
export const DEFAULT_COALESCE_MS = 1_500;
export const DEFAULT_RETENTION_MS = 86_400_000;
export const ORPHAN_TMP_MAX_AGE_MS = 600_000;
export const DEFAULT_MAX_REVISIONS_PER_RECORD = 2;
export const MAX_REVISIONS_PER_RECORD_LIMIT = 100;
/** Record lease window; defaults to the ack timeout when it is positive. */
const DEFAULT_LEASE_MS = 120_000;
export const PEEK_UNACKED_DEFAULT_LIMIT = 50;
export const PEEK_UNACKED_MAX_LIMIT = 500;

const RECORD_RE = /^i-([0-9a-f]{64})\.r(\d{6})\.json$/;
const TMP_FILE_PREFIX = '.tmp-';

const DELIVERY_STATES = new Set([
  'received',
  'in_flight',
  'dispatched',
  'acked',
  'dead_letter',
]);
const ENRICHMENT_STATES = new Set(['pending', 'claimed', 'done', 'failed']);
const DEAD_LETTER_FROM = new Set(['received', 'in_flight', 'dispatched']);
const DISPATCHABLE_ENRICHMENT = new Set(['done', 'failed']);

export class InboundInboxError extends Error {
  constructor(code, message, { cause, conflict, record } = {}) {
    super(message);
    this.name = 'InboundInboxError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
    if (conflict !== undefined) this.conflict = conflict;
    if (record !== undefined) this.record = record;
  }
}

function inboxError(code, message, extra) {
  return new InboundInboxError(code, message, extra);
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * Canonical JSON array tuple hashed with SHA-256 (never delimiter
 * concatenation) — the repo's identity discipline (outbox store).
 */
function canonicalTuple(items) {
  return JSON.stringify(items);
}

/**
 * Derive the stable batch identity of an EXACT membership:
 * `sha256_hex(canonicalJSON([chat_id, ...sorted message_ids]))` — the locked
 * `batch_id` formula (REQ-RID-002/008). Never caller-supplied, so a
 * full-batch retry re-derives the SAME batch_id and a partially-ACKed batch
 * derives a FRESH batch_id for its smaller payload.
 */
export function deriveBatchId(chatId, messageIds) {
  const ids = [...messageIds].sort();
  return sha256Hex(canonicalTuple([chatId, ...ids]));
}

/**
 * Derive the stable topic batch identity of an EXACT membership inside one
 * thread: `sha256_hex(canonicalJSON([chat_id, 'root', root_id, ...sorted ids]))`.
 * Only used when opt-in topic batching is enabled and root_id is non-empty.
 */
export function deriveTopicBatchId(chatId, rootId, messageIds) {
  const ids = [...messageIds].sort();
  return sha256Hex(canonicalTuple([chatId, 'root', rootId, ...ids]));
}

function trimmedRootId(record) {
  return typeof record?.root_id === 'string' ? record.root_id.trim() : '';
}

/**
 * The per-payload `Idempotency-Key` sent to the webhook for an EXACT
 * membership: `inbound:<batch_id>`.
 */
export function deriveBatchKey(chatId, messageIds) {
  return `inbound:${deriveBatchId(chatId, messageIds)}`;
}

function validateMessageId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    return false;
  }
  // Control characters (incl. NUL and C1) are rejected before hashing — no
  // id can ever produce a reserved name (`watermark.json`, `watermarks/`,
  // `.tmp-*`).
  return !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function isDispatchable(entry) {
  return entry?.state === 'received' && DISPATCHABLE_ENRICHMENT.has(entry.enrichment);
}

export function createInboundInbox({
  dir,
  // The clock is injected everywhere (zero wall-clock reads in this module);
  // 0 is a loud sentinel default, never a hidden wall-clock read.
  now = () => 0,
  scrubber,
  maxRetries = DEFAULT_MAX_RETRIES,
  ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
  coalesceMs = DEFAULT_COALESCE_MS,
  retentionMs = DEFAULT_RETENTION_MS,
  deadLetterRetentionMs = retentionMs * 7,
  maxRevisionsPerRecord = DEFAULT_MAX_REVISIONS_PER_RECORD,
  batchByRoot = false,
  ensureDir: ensureDirOnCreate = true,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  mkdirSync = fs.mkdirSync,
  readdirSync = fs.readdirSync,
  unlinkSync = fs.unlinkSync,
  statSync = fs.statSync,
  linkSync = fs.linkSync,
} = {}) {
  if (typeof scrubber !== 'function') {
    throw inboxError('INBOX_SCRUBBER_REQUIRED', 'createInboundInbox requires a scrubber function.');
  }
  if (typeof batchByRoot !== 'boolean') {
    throw new TypeError('batchByRoot must be a boolean.');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('maxRetries must be a non-negative integer.');
  }
  if (
    !Number.isInteger(maxRevisionsPerRecord) ||
    maxRevisionsPerRecord < 1 ||
    maxRevisionsPerRecord > MAX_REVISIONS_PER_RECORD_LIMIT
  ) {
    throw new TypeError(
      `maxRevisionsPerRecord must be an integer between 1 and ${MAX_REVISIONS_PER_RECORD_LIMIT}.`,
    );
  }
  for (const [label, value] of [
    ['ackTimeoutMs', ackTimeoutMs],
    ['coalesceMs', coalesceMs],
    ['retentionMs', retentionMs],
    ['deadLetterRetentionMs', deadLetterRetentionMs],
  ]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${label} must be a non-negative finite number.`);
    }
  }

  const inboxDir = path.resolve(String(dir));
  const clock = typeof now === 'function' ? now : () => now;
  const leaseMs =
    typeof ackTimeoutMs === 'number' && ackTimeoutMs > 0 ? ackTimeoutMs : DEFAULT_LEASE_MS;

  function ensureDir() {
    mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(inboxDir, 0o700);
    } catch {
      // best-effort mode hardening
    }
  }

  if (ensureDirOnCreate) ensureDir();

  function readdirSafe(target) {
    try {
      return readdirSync(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw inboxError('INBOX_CORRUPT', 'Unable to read inbox directory.', { cause: error });
    }
  }

  function recordPath(messageId, rev) {
    return path.join(
      inboxDir,
      `i-${sha256Hex(canonicalTuple([messageId]))}.r${String(rev).padStart(6, '0')}.json`,
    );
  }

  function revisionOfName(name) {
    const match = RECORD_RE.exec(name);
    if (!match) return null;
    const rev = Number(match[2]);
    return Number.isInteger(rev) && rev >= 1 ? rev : null;
  }

  function candidateFilesForPrefix(prefix) {
    const candidates = [];
    for (const name of readdirSafe(inboxDir)) {
      if (!name.startsWith(prefix)) continue;
      const rev = revisionOfName(name);
      if (rev === null) continue;
      candidates.push({ name, rev });
    }
    candidates.sort((a, b) => b.rev - a.rev);
    return candidates;
  }

  function readRevisionCandidate({ name, rev }) {
    let text;
    try {
      text = readFileSync(path.join(inboxDir, name), 'utf8');
    } catch (error) {
      // A lower revision vanished between the directory listing and the read
      // (for example concurrent GC pruning): skip it and continue.
      if (error?.code === 'ENOENT') return { kind: 'enoent' };
      return { kind: 'corrupt' };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: 'corrupt' };
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.inbox_version !== INBOUND_INBOX_VERSION ||
      !DELIVERY_STATES.has(parsed.state)
    ) {
      return { kind: 'corrupt' };
    }
    return { kind: 'ok', entry: parsed, revision: rev };
  }

  /**
   * Scan revisions newest-first. ENOENT candidates are skipped (concurrent
   * prune); the FIRST present-but-invalid revision is a corrupt highest and
   * is never masked by falling back to a stale lower revision.
   */
  function readHighestFromCandidates(candidates) {
    for (const candidate of candidates) {
      const result = readRevisionCandidate(candidate);
      if (result.kind === 'enoent') continue;
      if (result.kind === 'corrupt') {
        return { revision: 0, entry: null, corrupt: true };
      }
      return { revision: result.revision, entry: result.entry, corrupt: false };
    }
    return { revision: 0, entry: null, corrupt: false };
  }

  function readHighest(messageId) {
    const prefix = `i-${sha256Hex(canonicalTuple([messageId]))}.r`;
    return readHighestFromCandidates(candidateFilesForPrefix(prefix));
  }

  function readRecord(messageId) {
    const scan = readHighest(messageId);
    if (scan.corrupt) {
      throw inboxError('INBOX_CORRUPT', `Inbox record for ${messageId} is corrupt; refusing to read.`);
    }
    if (!scan.entry) {
      throw inboxError('INBOX_RECORD_NOT_FOUND', `No inbox record for message_id ${messageId}.`);
    }
    return { ...scan.entry, state_version: scan.revision };
  }

  /**
   * wx temp + fsync + linkSync CAS publish. Returns { ok: false, conflict:
   * true } on EEXIST — a stale writer loses the race, never a silent
   * overwrite. Other I/O failures (including fsync) throw INBOX_IO_ERROR
   * and are NOT swallowed.
   */
  function publish(messageId, envelope, rev) {
    ensureDir();
    const target = recordPath(messageId, rev);
    const temp = path.join(inboxDir, `${TMP_FILE_PREFIX}${process.pid}-${randomUUID()}`);
    let fd = null;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify(envelope), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      linkSync(temp, target);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
      try {
        unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
      if (error?.code === 'EEXIST') return { ok: false, conflict: true };
      throw inboxError(
        'INBOX_IO_ERROR',
        'Unable to publish inbox revision.',
        { cause: error },
      );
    }
    try {
      unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    // Mandatory post-link highest-revision re-scan.
    const fresh = readHighest(messageId);
    if (fresh.entry && fresh.revision === rev) {
      return { ok: true, revision: rev, entry: fresh.entry, conflict: false };
    }
    return { ok: false, conflict: true, revision: rev, entry: fresh.entry };
  }

  /**
   * Whole-envelope scrubbing (ADR-RID-010): serialize → scrub the ENTIRE
   * JSON string → parse back, so EVERY string field is scrubbed.
   */
  function scrubEnvelope(envelope) {
    return JSON.parse(scrubber(JSON.stringify(envelope)));
  }

  function buildRecord(input, rev, nowMs) {
    const draft = {
      inbox_version: INBOUND_INBOX_VERSION,
      message_id: input.message_id,
      chat_id: input.chat_id ?? '',
      chat_type: input.chat_type ?? '',
      sender_open_id: input.sender_open_id ?? '',
      message_type: input.message_type ?? '',
      text: input.text ?? '',
      root_id: input.root_id ?? '',
      parent_id: input.parent_id ?? '',
      received_at: nowMs,
      state: 'received',
      attempts: 0,
      max_retries: maxRetries,
      state_version: rev,
      batch_id: null,
      lease_id: null,
      lease_expires_at: null,
      dispatched_at: null,
      acked_at: null,
      dead_letter_at: null,
      last_error: null,
      enrichment: 'pending',
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      enrichment_attempts: 0,
      attachments: [],
      enriched_at: null,
      enrichment_error: null,
      raw_content: input.raw_content ?? null,
      mentions: Array.isArray(input.mentions) ? input.mentions : [],
    };
    draft.context_hint =
      input.context_hint !== undefined
        ? normalizeContextHint(input.context_hint)
        : deriveContextHintFromRecord(draft);
    return draft;
  }

  function assertTransition(current, expected, action) {
    if (!DELIVERY_STATES.has(current)) {
      throw inboxError('INBOX_CORRUPT', `Record is in an unknown state (${current}).`);
    }
    if (current !== expected) {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot ${action}: record is ${current}, expected ${expected}.`,
      );
    }
  }

  /**
   * Idempotent enqueue keyed by message_id. A second enqueue of the same id
   * returns the EXISTING record and writes nothing. A concurrent writer
   * that read "no record" before the winner published loses the linkSync
   * race and gets { ok: false, conflict: true } — never a silent overwrite.
   */
  function enqueue(input) {
    const messageId = input?.message_id;
    if (!validateMessageId(messageId)) {
      throw inboxError(
        'INBOX_INVALID_MESSAGE_ID',
        'message_id must be a non-empty string of at most 256 characters without control characters.',
      );
    }
    const existing = readHighest(messageId);
    if (existing.entry) {
      return { ...existing.entry, state_version: existing.revision, already_enqueued: true };
    }
    const nowMs = clock();
    const draft = buildRecord(input, 1, nowMs);
    // Oversized records are rejected BEFORE any file is written.
    if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > INBOUND_MAX_RECORD_BYTES) {
      throw inboxError(
        'INBOX_RECORD_TOO_LARGE',
        `Inbound record for ${messageId} exceeds ${INBOUND_MAX_RECORD_BYTES} bytes.`,
      );
    }
    const published = publish(messageId, scrubEnvelope(draft), 1);
    if (!published.ok) {
      const fresh = readHighest(messageId);
      const error = inboxError(
        'INBOX_CAS_CONFLICT',
        `Inbox record for ${messageId} was concurrently published.`,
        { conflict: true, record: fresh.entry },
      );
      error.ok = false;
      throw error;
    }
    const current = readHighest(messageId);
    return { ...(current.entry ?? published.entry), state_version: 1, already_enqueued: false };
  }

  function readFileSafe(file) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function liveRecords() {
    const groups = new Map();
    for (const name of readdirSafe(inboxDir)) {
      const match = RECORD_RE.exec(name);
      if (!match) continue;
      const rev = Number(match[2]);
      if (!Number.isInteger(rev) || rev < 1) continue;
      if (!groups.has(match[1])) groups.set(match[1], []);
      groups.get(match[1]).push({ name, rev });
    }
    const byId = new Map();
    for (const [hash, candidates] of groups) {
      candidates.sort((a, b) => b.rev - a.rev);
      const scan = readHighestFromCandidates(candidates);
      if (scan.corrupt || !scan.entry) continue;
      const parsed = scan.entry;
      const id = parsed.message_id;
      if (typeof id !== 'string' || id === '') continue;
      if (sha256Hex(canonicalTuple([id])) !== hash) continue;
      if (
        parsed.state_version !== undefined &&
        parsed.state_version !== scan.revision
      ) {
        continue;
      }
      const current = byId.get(id);
      if (!current || scan.revision > current.state_version) {
        byId.set(id, { ...parsed, state_version: scan.revision });
      }
    }
    return [...byId.values()];
  }

  function compareClaimOrder(left, right) {
    return (
      (Number(left.received_at) || 0) - (Number(right.received_at) || 0) ||
      String(left.message_id).localeCompare(String(right.message_id))
    );
  }

  function rollbackClaimedMembers(publishedMembers, leaseId) {
    // Lease-fenced rollback in reverse publish order. A rollback CAS loss
    // leaves that member `in_flight` under the shared lease for
    // reclaimExpiredLease recovery; never overwrite-retry.
    for (let index = publishedMembers.length - 1; index >= 0; index -= 1) {
      const original = publishedMembers[index];
      let current;
      try {
        current = readRecord(original.message_id);
      } catch {
        continue;
      }
      if (current.state !== 'in_flight' || current.lease_id !== leaseId) continue;
      const rollback = {
        ...current,
        state: 'received',
        batch_id: original.batch_id ?? null,
        attempts: original.attempts,
        lease_id: null,
        lease_expires_at: null,
        last_error: original.last_error ?? null,
        state_version: current.state_version + 1,
      };
      try {
        publish(original.message_id, scrubEnvelope(rollback), rollback.state_version);
      } catch {
        // Leave the member for lease-expiry recovery.
      }
    }
  }

  /**
   * Claim a chat's dispatchable `received` records (P1-1 group lock):
   * records sharing a non-null batch_id are claimed TOGETHER under that
   * batch_id; records with no batch_id form ONE new coalesced batch with
   * their own derived identity. Existing batch_id groups are claimed first.
   *
   * All-or-nothing per group (Wave 3 ADR-W3-003/019): members are ordered
   * deterministically by `(received_at, message_id)` and published with
   * exists-only CAS in that order under ONE shared per-group lease. On any
   * member EEXIST CAS loss, forward publishing stops, already-published
   * members are rolled back in reverse order with a lease-fenced CAS, no
   * subset is reselected or retried, and `[]` is returned (never partial).
   * Unexpected I/O failures also roll back already-published members and
   * are rethrown, never reported as an empty batch.
   */
  function claimBatch(chatId, options = {}) {
    const { at } = options ?? {};
    const nowMs = at ?? clock();
    const received = liveRecords().filter(
      (entry) => entry.chat_id === chatId && isDispatchable(entry),
    );
    const existing = new Map();
    const fresh = [];
    for (const entry of received) {
      if (entry.batch_id) {
        if (!existing.has(entry.batch_id)) existing.set(entry.batch_id, []);
        existing.get(entry.batch_id).push(entry);
      } else {
        fresh.push(entry);
      }
    }
    let members;
    let batchId;
    if (existing.size > 0) {
      const firstKey = [...existing.keys()].sort()[0];
      members = existing.get(firstKey);
      batchId = firstKey;
    } else if (fresh.length > 0 && batchByRoot) {
      const byRoot = new Map();
      for (const entry of fresh) {
        const root = trimmedRootId(entry);
        if (!byRoot.has(root)) byRoot.set(root, []);
        byRoot.get(root).push(entry);
      }
      const nonEmptyRoots = [...byRoot.keys()].filter((root) => root !== '').sort();
      const selectedRoot =
        nonEmptyRoots.length > 0 ? nonEmptyRoots[0] : '';
      members = byRoot.get(selectedRoot) ?? [];
      const memberIds = members.map((member) => member.message_id);
      batchId =
        selectedRoot !== ''
          ? deriveTopicBatchId(chatId, selectedRoot, memberIds)
          : deriveBatchId(chatId, memberIds);
    } else if (fresh.length > 0) {
      members = fresh;
      batchId = deriveBatchId(
        chatId,
        members.map((member) => member.message_id),
      );
    } else {
      return [];
    }
    const orderedMembers = [...members].sort(compareClaimOrder);
    const leaseId = randomUUID();
    const leaseExpiresAt = nowMs + leaseMs;
    const claimed = [];
    const publishedOriginals = [];
    for (const member of orderedMembers) {
      const next = {
        ...member,
        state: 'in_flight',
        attempts: member.attempts + 1,
        batch_id: batchId,
        lease_id: leaseId,
        lease_expires_at: leaseExpiresAt,
        last_error: null,
        state_version: member.state_version + 1,
      };
      let published;
      try {
        published = publish(member.message_id, scrubEnvelope(next), next.state_version);
      } catch (error) {
        rollbackClaimedMembers(publishedOriginals, leaseId);
        throw error;
      }
      if (!published.ok) {
        rollbackClaimedMembers(publishedOriginals, leaseId);
        return [];
      }
      publishedOriginals.push(member);
      claimed.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return claimed;
  }

  function transitionMany(messageIds, expected, action, build) {
    const results = [];
    for (const messageId of messageIds) {
      const current = readRecord(messageId);
      if (expected !== null) assertTransition(current.state, expected, action);
      const next = build(current);
      next.state_version = current.state_version + 1;
      const published = publish(messageId, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${messageId} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return messageIds.length === 1 ? results[0] : results;
  }

  function markDispatched(messageIds, { batchId, at } = {}) {
    const nowMs = at ?? clock();
    return transitionMany(messageIds, 'in_flight', 'markDispatched', (current) => {
      const expectedBatch =
        current.batch_id ?? batchId ?? deriveBatchId(current.chat_id, [current.message_id]);
      return {
        ...current,
        state: 'dispatched',
        dispatched_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        batch_id: expectedBatch,
      };
    });
  }

  function releaseClaim(messageIds, { at, error } = {}) {
    const nowMs = at ?? clock();
    return transitionMany(messageIds, 'in_flight', 'releaseClaim', (current) => ({
      ...current,
      state: 'received',
      lease_id: null,
      lease_expires_at: null,
      last_error: error === undefined || error === null ? `dispatch failed at ${nowMs}` : String(error),
    }));
  }

  /** Lease expiry recovery: in_flight → received (crash window). */
  function reclaimExpiredLease({ at } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    for (const parsed of liveRecords()) {
      if (parsed.state !== 'in_flight') continue;
      if ((parsed.lease_expires_at ?? 0) > nowMs) continue;
      const next = {
        ...parsed,
        state: 'received',
        lease_id: null,
        lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) recovered.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return recovered;
  }

  /**
   * The ONE explicit ACK-timeout retry transition (P1-1): dispatched →
   * received. It does NOT re-claim (the dispatcher's next tick re-claims, so
   * a crash between requeue and re-claim leaves `received`, retryable). The
   * batch_id is re-derived from the EXACT re-queued membership (P0-1): a
   * full-batch retry keeps the same key; a partially-ACKed batch derives a
   * fresh one for its smaller payload. The group lock is kept.
   */
  function requeueUnacked(messageIds, { at } = {}) {
    const buckets = new Map();
    const currents = [];
    for (const messageId of messageIds) {
      const record = readRecord(messageId);
      assertTransition(record.state, 'dispatched', 'requeueUnacked');
      currents.push(record);
      const bucketKey = batchByRoot
        ? `${record.chat_id}\u0000${trimmedRootId(record)}`
        : record.chat_id;
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
      buckets.get(bucketKey).push(messageId);
    }
    const results = [];
    for (const current of currents) {
      const root = trimmedRootId(current);
      const bucketKey = batchByRoot
        ? `${current.chat_id}\u0000${root}`
        : current.chat_id;
      const members = (buckets.get(bucketKey) ?? []).sort();
      const nextBatchId =
        batchByRoot && root !== ''
          ? deriveTopicBatchId(current.chat_id, root, members)
          : deriveBatchId(current.chat_id, members);
      const next = {
        ...current,
        state: 'received',
        dispatched_at: null,
        lease_id: null,
        lease_expires_at: null,
        batch_id: nextBatchId,
        state_version: current.state_version + 1,
      };
      const published = publish(current.message_id, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        throw inboxError(
          'INBOX_CAS_CONFLICT',
          `Inbox transition for ${current.message_id} lost a CAS race.`,
          { conflict: true },
        );
      }
      results.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return messageIds.length === 1 ? results[0] : results;
  }

  function ack(messageIds, { at } = {}) {
    const nowMs = at ?? clock();
    const results = [];
    for (const messageId of messageIds) {
      const current = readRecord(messageId);
      if (current.state === 'acked') {
        results.push(current);
        continue;
      }
      assertTransition(current.state, 'dispatched', 'ack');
      const next = {
        ...current,
        state: 'acked',
        acked_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        state_version: current.state_version + 1,
      };
      const published = publish(messageId, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        throw inboxError('INBOX_CAS_CONFLICT', `Ack for ${messageId} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return messageIds.length === 1 ? results[0] : results;
  }

  function normalizeAckClaimedArgs(messageIdOrOptions, options) {
    if (
      messageIdOrOptions &&
      typeof messageIdOrOptions === 'object' &&
      !Array.isArray(messageIdOrOptions) &&
      (typeof messageIdOrOptions.messageId === 'string' ||
        typeof messageIdOrOptions.message_id === 'string')
    ) {
      return {
        messageId: messageIdOrOptions.messageId ?? messageIdOrOptions.message_id,
        options: messageIdOrOptions,
      };
    }
    return { messageId: messageIdOrOptions, options: options ?? {} };
  }

  /**
   * Lease-fenced consumer completion CAS (`in_flight -> acked`). Requires the
   * matching unexpired claim lease; clears lease fields and sets `acked_at`.
   * Existing `markDispatched` / `ack` (bridge path) are unchanged.
   */
  function ackClaimed(messageIdOrOptions, options = {}) {
    const { messageId, options: opts } = normalizeAckClaimedArgs(
      messageIdOrOptions,
      options,
    );
    const { leaseId, at } = opts ?? {};
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (current.state !== 'in_flight') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot ackClaimed: record is ${current.state}, expected in_flight.`,
      );
    }
    if (typeof leaseId !== 'string' || leaseId.trim() === '') {
      throw inboxError(
        'INBOX_LEASE_REQUIRED',
        `ackClaimed for ${messageId} requires a lease_id.`,
      );
    }
    if (current.lease_id !== leaseId) {
      throw inboxError(
        'INBOX_LEASE_MISMATCH',
        `ackClaimed for ${messageId} lease_id does not match.`,
      );
    }
    const expiresAt = current.lease_expires_at;
    if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
      throw inboxError('INBOX_LEASE_EXPIRED', `ackClaimed for ${messageId} lease has expired.`);
    }
    const next = {
      ...current,
      state: 'acked',
      acked_at: nowMs,
      lease_id: null,
      lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      throw inboxError('INBOX_CAS_CONFLICT', `Ack for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  function markDeadLetter(messageIds, { error, at } = {}) {
    const nowMs = at ?? clock();
    return transitionMany(messageIds, null, 'markDeadLetter', (current) => {
      if (!DEAD_LETTER_FROM.has(current.state)) {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Cannot markDeadLetter: record is ${current.state}.`,
        );
      }
      return {
        ...current,
        state: 'dead_letter',
        dead_letter_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        last_error: error === undefined || error === null ? null : String(error),
      };
    });
  }

  function claimEnrichment(messageId, { at } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (!ENRICHMENT_STATES.has(current.enrichment)) {
      throw inboxError('INBOX_CORRUPT', `Enrichment state is invalid (${current.enrichment}).`);
    }
    if (current.enrichment === 'done' || current.enrichment === 'failed') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot claimEnrichment: enrichment is ${current.enrichment}.`,
      );
    }
    if (current.enrichment === 'claimed' && (current.enrichment_lease_expires_at ?? 0) > nowMs) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Enrichment for ${messageId} is already claimed.`);
    }
    const next = {
      ...current,
      enrichment: 'claimed',
      enrichment_lease_id: randomUUID(),
      enrichment_lease_expires_at: nowMs + leaseMs,
      enrichment_attempts: current.enrichment_attempts + 1,
      enrichment_error: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment claim for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  function completeEnrichment(messageId, { text, attachments, at } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (current.enrichment !== 'claimed') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot completeEnrichment: enrichment is ${current.enrichment}.`,
      );
    }
    const next = {
      ...current,
      enrichment: 'done',
      text: text === undefined ? current.text : String(text),
      attachments: Array.isArray(attachments) ? attachments : current.attachments,
      enriched_at: nowMs,
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment completion for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  /**
   * Transient (enrichment_attempts < max_retries → pending, re-queued for
   * retry) vs terminal (>= max_retries → failed; the record still dispatches
   * with the raw text + failure note).
   */
  function failEnrichment(messageId, { error, at } = {}) {
    const current = readRecord(messageId);
    if (current.enrichment !== 'claimed') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot failEnrichment: enrichment is ${current.enrichment}.`,
      );
    }
    const errorText = error === undefined || error === null ? null : String(error);
    const terminal = current.enrichment_attempts >= current.max_retries;
    const next = {
      ...current,
      enrichment: terminal ? 'failed' : 'pending',
      enrichment_error: errorText,
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment failure for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  /** Expired enrichment leases return to pending for re-claim. */
  function reclaimExpiredEnrichment({ at } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    for (const parsed of liveRecords()) {
      if (parsed.enrichment !== 'claimed') continue;
      if ((parsed.enrichment_lease_expires_at ?? 0) > nowMs) continue;
      const next = {
        ...parsed,
        enrichment: 'pending',
        enrichment_lease_id: null,
        enrichment_lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) recovered.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return recovered;
  }

  /** PURE read: one record's live state. Never writes. */
  function recordFor(messageId) {
    return readRecord(messageId);
  }

  /** PURE read: a chat's records, newest first. Never writes. */
  function listByChat(chatId) {
    const out = liveRecords().filter((entry) => entry.chat_id === chatId);
    out.sort(
      (a, b) =>
        b.received_at - a.received_at ||
        b.state_version - a.state_version ||
        b.message_id.localeCompare(a.message_id),
    );
    return out;
  }

  const PENDING_PREVIEW_STATES = new Set(['received', 'in_flight', 'dispatched']);
  const PREVIEW_STATE_RANK = Object.freeze({ in_flight: 0, dispatched: 1, received: 2 });

  function previewRecordOf(entry) {
    const enrichment = ENRICHMENT_STATES.has(entry.enrichment)
      ? entry.enrichment
      : 'pending';
    return {
      ...entry,
      enrichment,
      enrichment_attempts: Number.isInteger(entry.enrichment_attempts)
        ? entry.enrichment_attempts
        : 0,
      enrichment_error: entry.enrichment_error ?? null,
      enrichment_lease_expires_at: entry.enrichment_lease_expires_at ?? null,
      claimable:
        entry.state === 'received' && DISPATCHABLE_ENRICHMENT.has(enrichment),
    };
  }

  function comparePreviewRecords(left, right) {
    return (
      (Number(left.received_at) || 0) - (Number(right.received_at) || 0) ||
      String(left.message_id).localeCompare(String(right.message_id))
    );
  }

  /**
   * PURE read-only preview of unacked pending records (`received`,
   * `in_flight`, `dispatched`). Never creates directories, chmods, writes,
   * leases, prunes, or changes any state — missing inbox dir yields an empty
   * preview.
   */
  function peekUnacked({ chatId, limit } = {}) {
    const effectiveLimit = limit === undefined ? PEEK_UNACKED_DEFAULT_LIMIT : limit;
    if (
      !Number.isInteger(effectiveLimit) ||
      effectiveLimit < 1 ||
      effectiveLimit > PEEK_UNACKED_MAX_LIMIT
    ) {
      throw new RangeError(
        `limit must be an integer between 1 and ${PEEK_UNACKED_MAX_LIMIT}.`,
      );
    }
    const pending = liveRecords().filter((entry) => {
      if (!PENDING_PREVIEW_STATES.has(entry.state)) return false;
      if (chatId !== undefined && chatId !== null && entry.chat_id !== chatId) return false;
      return true;
    });
    const groups = new Map();
    const freshGroups = new Map();
    const addRecord = (key, init, record) => {
      if (!groups.has(key)) groups.set(key, { ...init, records: [] });
      groups.get(key).records.push(record);
    };
    for (const entry of pending) {
      const record = previewRecordOf(entry);
      if (entry.state === 'received') {
        if (record.claimable) {
          if (typeof entry.batch_id === 'string' && entry.batch_id !== '') {
            const key = `${entry.chat_id ?? ''}\u0000b\u0000${entry.batch_id}`;
            addRecord(
              key,
              {
                chat_id: entry.chat_id ?? '',
                batch_id: entry.batch_id,
                previewOnly: false,
                enrichment: null,
              },
              record,
            );
          } else {
            const chat = entry.chat_id ?? '';
            const root = batchByRoot ? trimmedRootId(entry) : '';
            const freshKey = batchByRoot
              ? `${chat}\u0000r\u0000${root}`
              : `${chat}\u0000c`;
            if (!freshGroups.has(freshKey)) {
              freshGroups.set(freshKey, { chat, root, records: [] });
            }
            freshGroups.get(freshKey).records.push(record);
          }
        } else {
          const enrichment = record.enrichment;
          const key = `${entry.chat_id ?? ''}\u0000e\u0000${enrichment}`;
          addRecord(
            key,
            {
              chat_id: entry.chat_id ?? '',
              batch_id: null,
              previewOnly: true,
              enrichment,
            },
            record,
          );
        }
      } else {
        const batchId =
          typeof entry.batch_id === 'string' && entry.batch_id !== ''
            ? entry.batch_id
            : null;
        const chat = entry.chat_id ?? '';
        const key =
          batchId !== null
            ? `${chat}\u0000b\u0000${batchId}`
            : `${chat}\u0000m\u0000${entry.message_id}`;
        addRecord(
          key,
          { chat_id: chat, batch_id: batchId, previewOnly: false, enrichment: null },
          record,
        );
      }
    }
    for (const { chat, root, records } of freshGroups.values()) {
      const batchId =
        batchByRoot && root !== ''
          ? deriveTopicBatchId(
              chat,
              root,
              records.map((record) => record.message_id),
            )
          : deriveBatchId(
              chat,
              records.map((record) => record.message_id),
            );
      const key = `${chat}\u0000b\u0000${batchId}`;
      for (const record of records) {
        addRecord(
          key,
          { chat_id: chat, batch_id: batchId, previewOnly: false, enrichment: null },
          record,
        );
      }
    }
    const finalize = (group) => {
      const records = [...group.records].sort(comparePreviewRecords);
      let state = 'received';
      let bestRank = PREVIEW_STATE_RANK.received;
      for (const record of records) {
        const rank = PREVIEW_STATE_RANK[record.state];
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          state = record.state;
        }
      }
      const claimable =
        state === 'received' && records.every((record) => record.claimable === true);
      return {
        batch: {
          chat_id: group.chat_id,
          batch_id: group.batch_id,
          state,
          claimable,
          message_ids: records.map((record) => record.message_id),
          message_count: records.length,
          records,
        },
        previewOnly: group.previewOnly === true,
        enrichment: group.enrichment,
      };
    };
    const finalized = [...groups.values()].map(finalize);
    const main = finalized
      .filter((item) => !item.previewOnly)
      .sort(
        (left, right) =>
          String(left.batch.chat_id).localeCompare(String(right.batch.chat_id)) ||
          PREVIEW_STATE_RANK[left.batch.state] - PREVIEW_STATE_RANK[right.batch.state] ||
          String(left.batch.batch_id ?? '').localeCompare(String(right.batch.batch_id ?? '')),
      );
    const previewOnly = finalized
      .filter((item) => item.previewOnly)
      .sort(
        (left, right) =>
          String(left.batch.chat_id).localeCompare(String(right.batch.chat_id)) ||
          String(left.enrichment ?? '').localeCompare(String(right.enrichment ?? '')),
      );
    const all = [...main, ...previewOnly].map((item) => item.batch);
    const total_batches = all.length;
    const batches = all.slice(0, effectiveLimit);
    return { batches, total_batches, truncated: total_batches > batches.length };
  }

  function watermarkPath(chatId) {
    return path.join(inboxDir, 'watermarks', `${sha256Hex(chatId)}.json`);
  }

  /** Read/write the per-chat sweep cursor. Read-only when called bare. */
  function sweepCursor(chatId, { at, chatType } = {}) {
    const file = watermarkPath(chatId);
    if (at === undefined) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return parsed.create_time ?? 0;
      } catch {
        return 0;
      }
    }
    ensureDir();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = { chat_id: chatId, create_time: at };
    if (chatType !== undefined) payload.chat_type = chatType;
    writeFileSync(file, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // best-effort
    }
    return at;
  }

  function unlinkAllRevisions(messageId) {
    const prefix = `i-${sha256Hex(canonicalTuple([messageId]))}.r`;
    let removed = 0;
    for (const name of readdirSafe(inboxDir)) {
      if (!name.startsWith(prefix)) continue;
      try {
        unlinkSync(path.join(inboxDir, name));
        removed += 1;
      } catch {
        // best-effort
      }
    }
    return removed;
  }

  /**
   * Retention GC + orphan `.tmp-*` reclamation + bounded per-record revision
   * pruning (keeps the newest `maxRevisionsPerRecord` validated revisions,
   * never the highest). Whole-group pre-validation fails closed: any corrupt
   * or inconsistent revision skips pruning for that entire group.
   */
  function gc({ at } = {}) {
    const nowMs = at ?? clock();
    let removed = 0;
    for (const name of readdirSafe(inboxDir)) {
      if (!name.startsWith(TMP_FILE_PREFIX)) continue;
      try {
        const stat = statSync(path.join(inboxDir, name));
        if (stat.mtimeMs >= nowMs - ORPHAN_TMP_MAX_AGE_MS) continue;
        unlinkSync(path.join(inboxDir, name));
        removed += 1;
      } catch {
        // best-effort
      }
    }
    if (retentionMs > 0) {
      for (const entry of liveRecords()) {
        if (entry.state === 'acked' && nowMs - (entry.acked_at ?? entry.received_at) >= retentionMs) {
          removed += unlinkAllRevisions(entry.message_id);
        }
      }
    }
    if (deadLetterRetentionMs > 0) {
      for (const entry of liveRecords()) {
        if (
          entry.state === 'dead_letter' &&
          nowMs - (entry.dead_letter_at ?? entry.received_at) >= deadLetterRetentionMs
        ) {
          removed += unlinkAllRevisions(entry.message_id);
        }
      }
    }

    // --- Bounded revision pruning -----------------------------------------
    const revisionGroups = new Map();
    for (const name of readdirSafe(inboxDir)) {
      const match = RECORD_RE.exec(name);
      if (!match) continue;
      const rev = Number(match[2]);
      if (!Number.isInteger(rev) || rev < 1) continue;
      if (!revisionGroups.has(match[1])) revisionGroups.set(match[1], []);
      revisionGroups.get(match[1]).push({ name, rev, hash: match[1] });
    }
    let prunedRevisions = 0;
    for (const candidates of revisionGroups.values()) {
      let groupValid = true;
      const validated = [];
      // Pre-validate EVERY revision of the group before deleting anything.
      for (const candidate of candidates) {
        let text;
        try {
          text = readFileSync(path.join(inboxDir, candidate.name), 'utf8');
        } catch (error) {
          if (error?.code === 'ENOENT') continue; // vanished concurrently
          groupValid = false;
          break;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          groupValid = false;
          break;
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          parsed.inbox_version !== INBOUND_INBOX_VERSION ||
          !DELIVERY_STATES.has(parsed.state) ||
          typeof parsed.message_id !== 'string' ||
          parsed.message_id === '' ||
          sha256Hex(canonicalTuple([parsed.message_id])) !== candidate.hash ||
          parsed.state_version !== candidate.rev
        ) {
          groupValid = false;
          break;
        }
        validated.push({ ...candidate, entry: parsed });
      }
      if (!groupValid || validated.length === 0) continue;
      validated.sort((left, right) => right.rev - left.rev);
      const latest = validated[0];
      if (
        latest.entry.state === 'in_flight' &&
        Number.isFinite(latest.entry.lease_expires_at) &&
        latest.entry.lease_expires_at > nowMs
      ) {
        // Active delivery lease: defer pruning this record group.
        continue;
      }
      // Keep the highest revision and the newest `maxRevisionsPerRecord`.
      const keepFromRev = latest.rev - maxRevisionsPerRecord + 1;
      const pruneCandidates = validated
        .filter((candidate) => candidate.rev < keepFromRev)
        .sort((left, right) => left.rev - right.rev);
      for (const candidate of pruneCandidates) {
        const match = RECORD_RE.exec(candidate.name);
        if (!match) continue;
        if (
          match[1] !== candidate.hash ||
          Number(match[2]) !== candidate.rev ||
          candidate.rev >= keepFromRev
        ) {
          continue;
        }
        try {
          unlinkSync(path.join(inboxDir, candidate.name));
          prunedRevisions += 1;
          removed += 1;
        } catch (error) {
          // A concurrent prune (ENOENT) counts as already removed; other
          // failures stay best-effort and never abort GC.
          if (error?.code === 'ENOENT') continue;
        }
      }
    }
    return { removed, prunedRevisions };
  }

  /** State counts, corruption included. Pure read. */
  function status() {
    const counts = {
      received: 0,
      in_flight: 0,
      dispatched: 0,
      acked: 0,
      dead_letter: 0,
      corrupt: 0,
      total: 0,
    };
    const seen = new Set();
    for (const name of readdirSafe(inboxDir)) {
      const match = RECORD_RE.exec(name);
      if (!match) continue;
      if (seen.has(match[1])) continue;
      seen.add(match[1]);
      const parsed = readFileSafe(path.join(inboxDir, name));
      const messageId = parsed?.message_id;
      const scan = messageId ? readHighest(messageId) : { corrupt: true, entry: null };
      if (scan.corrupt || !scan.entry) {
        counts.corrupt += 1;
        counts.total += 1;
        continue;
      }
      counts.total += 1;
      if (counts[scan.entry.state] !== undefined) counts[scan.entry.state] += 1;
    }
    return counts;
  }

  return {
    enqueue,
    claimBatch,
    markDispatched,
    releaseClaim,
    reclaimExpiredLease,
    requeueUnacked,
    ack,
    ackClaimed,
    markDeadLetter,
    claimEnrichment,
    completeEnrichment,
    failEnrichment,
    reclaimExpiredEnrichment,
    recordFor,
    listByChat,
    peekUnacked,
    listChatIds() {
      return [...new Set(liveRecords().map((entry) => entry.chat_id).filter(Boolean))];
    },
    sweepCursor,
    gc,
    status,
    /** Raw derived batch_id of an exact membership (`sha256` hex). */
    batchIdFor(chatId, messageIds) {
      return deriveBatchId(chatId, messageIds);
    },
    /** Stable Idempotency-Key of an exact membership (`inbound:<batch_id>`). */
    batchKeyFor(chatId, messageIds) {
      return deriveBatchKey(chatId, messageIds);
    },
    get dir() {
      return inboxDir;
    },
  };
}

/**
 * End-to-end ACK over many message ids. The locked envelope (P2-3): every
 * id lands in exactly one bucket; `dead_letter` is a successful no-op; a
 * per-record CAS failure lands in `errors` and forces `ok: false`.
 *
 * @param {object} params
 * @param {ReturnType<typeof createInboundInbox>} params.inbox
 * @param {string[]} params.messageIds
 * @param {number} [params.now]
 */
export function ackInboundMessages({ inbox, messageIds, now, leaseId } = {}) {
  const at = now;
  const buckets = {
    ok: true,
    acked: [],
    already_acked: [],
    received: [],
    in_flight: [],
    dead_letter: [],
    unknown: [],
    errors: [],
  };
  const fail = (messageId, code) => {
    buckets.ok = false;
    buckets.errors.push({ message_id: messageId, code });
  };
  for (const messageId of messageIds) {
    let current;
    try {
      current = inbox.recordFor(messageId);
    } catch (error) {
      if (error?.code === 'INBOX_RECORD_NOT_FOUND') {
        buckets.unknown.push(messageId);
        continue;
      }
      fail(messageId, error?.code ?? 'INBOX_CORRUPT');
      continue;
    }
    if (current.state === 'acked') {
      buckets.already_acked.push(messageId);
      continue;
    }
    if (current.state === 'dead_letter') {
      buckets.dead_letter.push(messageId);
      continue;
    }
    if (current.state === 'received') {
      buckets.received.push(messageId);
      fail(messageId, 'INBOX_INVALID_TRANSITION');
      continue;
    }
    if (current.state === 'in_flight') {
      buckets.in_flight.push(messageId);
      if (typeof leaseId !== 'string' || leaseId.trim() === '') {
        fail(messageId, 'INBOX_LEASE_REQUIRED');
        continue;
      }
      try {
        inbox.ackClaimed(messageId, { leaseId, at });
        buckets.in_flight.pop();
        buckets.acked.push(messageId);
      } catch (error) {
        fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
      }
      continue;
    }
    // dispatched -> acked (existing bridge-path ack transition).
    try {
      inbox.ack([messageId], { at });
      buckets.acked.push(messageId);
    } catch (error) {
      fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
    }
  }
  return buckets;
}
