/**
 * Constants, error class, identity derivation, and pure validation/transition
 * guards for the durable local inbound inbox (`src/inbound-inbox/`).
 *
 * One-way leaf module within the inbound-inbox domain.
 */

import { CONTROL_CHAR_RE, isRecalledRecord, validateLeaseId } from '../internal/inbound-validation.mjs';
import { sha256Hex } from '../internal/utils.mjs';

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
export const DEFAULT_LEASE_MS = 120_000;
export const PEEK_UNACKED_DEFAULT_LIMIT = 50;
export const PEEK_UNACKED_MAX_LIMIT = 500;

export const RECORD_RE = /^i-([0-9a-f]{64})\.r(\d{6})\.json$/;
export const TMP_FILE_PREFIX = '.tmp-';
export const RECALL_CAS_MAX_ATTEMPTS = 3;
export const CLAIM_STALE_TERMINAL_MAX_RETRIES = 16;
export const RECALL_TYPES = new Set(['message_owner', 'group_owner', 'group_manager', 'enterprise_manager']);
export const PRIOR_BATCH_STATES = new Set(['in_flight', 'dispatched', 'acked']);

export const DELIVERY_STATES = new Set(['received', 'in_flight', 'dispatched', 'acked', 'recalled', 'dead_letter']);
export const TERMINAL_STATES = new Set(['acked', 'recalled', 'dead_letter']);
export const ENRICHMENT_STATES = new Set(['pending', 'claimed', 'done', 'failed']);
export const DEAD_LETTER_FROM = new Set(['received', 'in_flight', 'dispatched']);
export const DISPATCHABLE_ENRICHMENT = new Set(['done', 'failed']);

export class InboundInboxError extends Error {
  constructor(code, message, { cause = undefined, conflict = undefined, record = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'InboundInboxError';
    this.code = code;
    if (conflict !== undefined) this.conflict = conflict;
    if (record !== undefined) this.record = record;
  }
}

export function inboxError(code, message, extra) {
  return new InboundInboxError(code, message, extra);
}

/**
 * Canonical JSON array tuple hashed with SHA-256 (never delimiter
 * concatenation) — the repo's identity discipline (outbox store).
 */
export function canonicalTuple(items) {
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

export function trimmedRootId(record) {
  return typeof record?.root_id === 'string' ? record.root_id.trim() : '';
}

/**
 * The per-payload `Idempotency-Key` sent to the webhook for an EXACT
 * membership: `inbound:<batch_id>`.
 */
export function deriveBatchKey(chatId, messageIds) {
  return `inbound:${deriveBatchId(chatId, messageIds)}`;
}

export function normalizeRecallType(value) {
  return typeof value === 'string' && RECALL_TYPES.has(value) ? value : null;
}

export function normalizeRecallSource(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '' && trimmed.length <= 64 && !CONTROL_CHAR_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return 'inbound_event';
}

export function normalizeAppendOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.batch_id !== 'string' || value.batch_id === '') return null;
  if (typeof value.root_id !== 'string' || value.root_id === '') return null;
  if (!Array.isArray(value.message_ids) || value.message_ids.some((id) => typeof id !== 'string')) {
    return null;
  }
  return {
    batch_id: value.batch_id,
    message_ids: [...value.message_ids],
    root_id: value.root_id,
  };
}

/**
 * Legacy v1.0.0 records predate the additive v1.1.0 fields. Normalize absent
 * fields deterministically on read (never on disk until the next write):
 * `recalled_at`/`recall_type`/`recall_source` null, `recalled_after_dispatch`
 * false, `append_of` null.
 */
export function withRecordDefaults(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  return {
    ...entry,
    recalled_at: entry.recalled_at ?? null,
    recall_type: entry.recall_type ?? null,
    recalled_after_dispatch: entry.recalled_after_dispatch === true,
    recall_source: entry.recall_source ?? null,
    append_of: normalizeAppendOf(entry.append_of),
  };
}

export function isDispatchable(entry) {
  return entry?.state === 'received' && DISPATCHABLE_ENRICHMENT.has(entry.enrichment) && !isRecalledRecord(entry);
}

export function isTerminalState(state) {
  return TERMINAL_STATES.has(state);
}

export function assertTransition(current, expected, action) {
  if (!DELIVERY_STATES.has(current)) {
    throw inboxError('INBOX_CORRUPT', `Record is in an unknown state (${current}).`);
  }
  if (current !== expected) {
    throw inboxError('INBOX_INVALID_TRANSITION', `Cannot ${action}: record is ${current}, expected ${expected}.`);
  }
}

export function assetLeaseOrThrow(leaseId) {
  if (!validateLeaseId(leaseId)) {
    throw inboxError(
      'INBOX_LEASE_REQUIRED',
      'lease_id must be a non-empty string of at most 128 characters without control characters.',
    );
  }
  return leaseId;
}

export function compareIds(left, right) {
  const a = String(left);
  const b = String(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function validateInboxOptions({
  scrubber,
  batchByRoot,
  appendMerge,
  maxRetries,
  maxRevisionsPerRecord,
  ackTimeoutMs,
  coalesceMs,
  retentionMs,
  deadLetterRetentionMs,
}) {
  if (typeof scrubber !== 'function') {
    throw inboxError('INBOX_SCRUBBER_REQUIRED', 'createInboundInbox requires a scrubber function.');
  }
  if (typeof batchByRoot !== 'boolean') {
    throw new TypeError('batchByRoot must be a boolean.');
  }
  if (typeof appendMerge !== 'boolean') {
    throw new TypeError('appendMerge must be a boolean.');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('maxRetries must be a non-negative integer.');
  }
  if (
    !Number.isInteger(maxRevisionsPerRecord) ||
    maxRevisionsPerRecord < 1 ||
    maxRevisionsPerRecord > MAX_REVISIONS_PER_RECORD_LIMIT
  ) {
    throw new TypeError(`maxRevisionsPerRecord must be an integer between 1 and ${MAX_REVISIONS_PER_RECORD_LIMIT}.`);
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
}
