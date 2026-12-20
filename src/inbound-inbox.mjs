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

export const INBOUND_INBOX_VERSION = 1;
export const INBOUND_MAX_RECORD_BYTES = 256_000;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_ACK_TIMEOUT_MS = 60_000;
export const DEFAULT_COALESCE_MS = 1_500;
export const DEFAULT_RETENTION_MS = 86_400_000;
export const ORPHAN_TMP_MAX_AGE_MS = 600_000;
/** Record lease window; defaults to the ack timeout when it is positive. */
const DEFAULT_LEASE_MS = 120_000;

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
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('maxRetries must be a non-negative integer.');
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

  function readdirSafe(target) {
    try {
      return readdirSync(target);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw inboxError('INBOX_CORRUPT', `Unable to read inbox directory (${target}).`, { cause: error });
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

  /**
   * Read the highest readable revision of one record. Corrupt files count
   * per scan and are never masked by older valid revisions (fail closed).
   */
  function readHighest(messageId) {
    const prefix = `i-${sha256Hex(canonicalTuple([messageId]))}.r`;
    const names = readdirSafe(inboxDir);
    let highest = 0;
    let entry = null;
    let corrupt = false;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const rev = revisionOfName(name);
      if (rev === null || rev <= highest) continue;
      let text;
      try {
        text = readFileSync(path.join(inboxDir, name), 'utf8');
      } catch {
        corrupt = true;
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        corrupt = true;
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || parsed.inbox_version !== INBOUND_INBOX_VERSION) {
        corrupt = true;
        continue;
      }
      if (!DELIVERY_STATES.has(parsed.state)) {
        corrupt = true;
        continue;
      }
      highest = rev;
      entry = parsed;
    }
    return { revision: highest, entry, corrupt };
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
   * overwrite. fsync failures are NOT swallowed.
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
      throw inboxError('INBOX_CAS_CONFLICT', `Unable to publish inbox revision (${target}).`, {
        cause: error,
        conflict: true,
      });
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
    return {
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
    const byId = new Map();
    for (const name of readdirSafe(inboxDir)) {
      const match = RECORD_RE.exec(name);
      if (!match) continue;
      const rev = Number(match[2]);
      const parsed = readFileSafe(path.join(inboxDir, name));
      if (!parsed || typeof parsed !== 'object') continue;
      const id = parsed.message_id;
      if (typeof id !== 'string' || id === '') continue;
      const current = byId.get(id);
      if (!current || rev > current.state_version) {
        byId.set(id, { ...parsed, state_version: rev });
      }
    }
    return [...byId.values()];
  }

  /**
   * Claim a chat's received records (P1-1 group lock): records sharing a
   * non-null batch_id are claimed TOGETHER under that batch_id; records
   * with no batch_id form ONE new coalesced batch with their own derived
   * identity. A message arriving after a requeue is never merged into the
   * requeued group. Existing batch_id groups are claimed first.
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
    } else if (fresh.length > 0) {
      members = fresh;
      batchId = deriveBatchId(
        chatId,
        members.map((member) => member.message_id),
      );
    } else {
      return [];
    }
    const claimed = [];
    for (const member of members) {
      const next = {
        ...member,
        state: 'in_flight',
        attempts: member.attempts + 1,
        batch_id: batchId,
        lease_id: randomUUID(),
        lease_expires_at: nowMs + leaseMs,
        last_error: null,
        state_version: member.state_version + 1,
      };
      const published = publish(member.message_id, scrubEnvelope(next), next.state_version);
      if (!published.ok) continue;
      claimed.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    claimed.sort(
      (a, b) => a.received_at - b.received_at || a.message_id.localeCompare(b.message_id),
    );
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
    const chatMembers = new Map();
    const currents = [];
    for (const messageId of messageIds) {
      const record = readRecord(messageId);
      assertTransition(record.state, 'dispatched', 'requeueUnacked');
      currents.push(record);
      if (!chatMembers.has(record.chat_id)) chatMembers.set(record.chat_id, []);
      chatMembers.get(record.chat_id).push(messageId);
    }
    const results = [];
    for (const current of currents) {
      const members = (chatMembers.get(current.chat_id) ?? []).sort();
      const next = {
        ...current,
        state: 'received',
        dispatched_at: null,
        lease_id: null,
        lease_expires_at: null,
        batch_id: deriveBatchId(current.chat_id, members),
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

  /** Retention GC + orphan `.tmp-*` reclamation. */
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
    return { removed };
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
    markDeadLetter,
    claimEnrichment,
    completeEnrichment,
    failEnrichment,
    reclaimExpiredEnrichment,
    recordFor,
    listByChat,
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
export function ackInboundMessages({ inbox, messageIds, now } = {}) {
  const buckets = {
    ok: true,
    acked: [],
    already_acked: [],
    received: [],
    dead_letter: [],
    unknown: [],
    errors: [],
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
      buckets.ok = false;
      buckets.errors.push({ message_id: messageId, code: error?.code ?? 'INBOX_CORRUPT' });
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
    if (current.state === 'received' || current.state === 'in_flight') {
      buckets.received.push(messageId);
      continue;
    }
    try {
      inbox.ack([messageId], { at: now });
      buckets.acked.push(messageId);
    } catch (error) {
      buckets.ok = false;
      buckets.errors.push({ message_id: messageId, code: error?.code ?? 'INBOX_CAS_CONFLICT' });
    }
  }
  return buckets;
}
