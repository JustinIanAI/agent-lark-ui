/**
 * Constants, error class, validation/normalization helpers, shard path helpers,
 * and redaction re-exports for `src/hitl-store/`.
 *
 * One-way leaf module within the hitl-store domain.
 */

import path from 'node:path';
import { isoMs } from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import { replaceConfiguredSecrets, scrubConfiguredSecrets } from '../secret-scrub.mjs';
import { redactSensitiveText } from '../security/redact.mjs';

export const STORE_VERSION = 2;
export const HITL_MAX_ENTRY_BYTES = 1_048_576;
export const HITL_MAX_LEGACY_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PROCESSING_LEASE_MS = 120_000;
export const COMPACT_AFTER_RECORDS = 2000;
export const COMPACT_MIN_AGE_MS = 60_000;
export const RESOLVED_COMPACT_MIN_AGE_MS = 86_400_000;
export const COMPACTED_STATUS = 'compacted';
export const DEFAULT_MAX_KNOWN_COMPACTED_HASHES = 10_000;

export const TERMINAL_STATUSES = new Set(['resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled']);
export const VALID_DECISION_LIFECYCLE_STATUSES = new Set(['pending', 'processing', ...TERMINAL_STATUSES]);
export const COMPACTION_STATUSES = new Set(['applied', 'failed', 'invalidated', 'cancelled', 'expired', 'resolved']);
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const REVISION_FILE_RE = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/;
export const SUBJECT_GEN_FILE_RE = /^s-([0-9a-f]{64})\.g(\d{6})\.json$/;
export const MESSAGE_INDEX_FILE_RE = /^m-([0-9a-f]{64})\.([0-9a-f]{64})\.json$/;
export const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
export const ACTIVE_SUBDIR = 'active';
export const TOMBSTONES_SUBDIR = 'tombstones';
export const SUBJECTS_SUBDIR = 'subjects';
export const MESSAGES_SUBDIR = 'messages';
export const MESSAGE_INDEX_MARKER = '.messages-index-v1.json';
export const TMP_FILE_PREFIX = '.tmp-';
export const ORPHAN_TMP_MAX_AGE_MS = 10 * 60_000;
export const GENERATION_ALLOC_ATTEMPTS = 8;
export const PRUNE_SUBJECT_GENERATIONS_THRESHOLD = 64;
export const PRUNE_SUBJECT_GENERATIONS_BATCH = 32;

export const SUMMARY_MAX_CHARS = 500;
export const REPORTED_BY_MAX_CHARS = 128;
export const EXECUTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EXECUTION_OUTCOMES = new Set(['applied', 'failed']);

export { redactSensitiveText, replaceConfiguredSecrets, scrubConfiguredSecrets };

export class HitlStoreError extends Error {
  constructor(message, { cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HitlStoreError';
  }
}

export function validateLeaseMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new HitlStoreError('processingLeaseMs must be a positive finite integer.');
  }
  return value;
}

export function validateMaxKnownCompactedHashes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new HitlStoreError('maxKnownCompactedHashes must be a positive finite integer.');
  }
  return value;
}

export function cleanSingleLine(value, field, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new HitlStoreError(`${field} must be a string.`);
  }
  if (SINGLE_LINE_CONTROL_RE.test(value)) {
    throw new HitlStoreError(`${field} must not contain C0/C1 control characters.`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

export function leaseIdFrom(options) {
  if (typeof options === 'string') return options;
  if (options && typeof options === 'object' && Object.hasOwn(options, 'lease_id')) {
    return options.lease_id;
  }
  return undefined;
}

export function normalizeRecordInPlace(record) {
  if (record.execution === undefined) record.execution = null;
  if (record.processing === undefined) record.processing = null;
  if (record.resolution === undefined) record.resolution = null;
  return record;
}

export function normalizeRecord(record) {
  return normalizeRecordInPlace(structuredClone(record));
}

export function normalizeLegacyRecord(raw, key) {
  const next = structuredClone(raw);
  if (typeof next.request_id !== 'string' || next.request_id === '') {
    next.request_id = key;
  }
  if (next.execution === undefined) next.execution = null;
  return next;
}

export function shardPrefix(hash) {
  return hash.slice(0, 2);
}

export function activeShardDir(storeDir, hash) {
  return path.join(storeDir, ACTIVE_SUBDIR, shardPrefix(hash));
}

export function tombstoneShardDir(storeDir, hash) {
  return path.join(storeDir, TOMBSTONES_SUBDIR, shardPrefix(hash));
}

export function subjectShardDir(storeDir, subjectHash) {
  return path.join(storeDir, SUBJECTS_SUBDIR, shardPrefix(subjectHash));
}

export function normalizeMessageId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function messageShardDir(storeDir, messageHash) {
  return path.join(storeDir, MESSAGES_SUBDIR, shardPrefix(messageHash));
}

export function messageIndexPath(storeDir, messageId, requestId) {
  const msgHash = sha256Hex(messageId);
  const reqHash = sha256Hex(requestId);
  return path.join(messageShardDir(storeDir, msgHash), `m-${msgHash}.${reqHash}.json`);
}

export function revisionPath(storeDir, requestId, revision) {
  const hash = sha256Hex(requestId);
  const padded = String(revision).padStart(6, '0');
  return path.join(activeShardDir(storeDir, hash), `r-${hash}.r${padded}.json`);
}

export function tombstoneRevisionPath(storeDir, hash, revision) {
  const padded = String(revision).padStart(6, '0');
  return path.join(tombstoneShardDir(storeDir, hash), `r-${hash}.r${padded}.json`);
}

export function subjectGenPath(storeDir, subjectId, generation) {
  const hash = sha256Hex(subjectId);
  const padded = String(generation).padStart(6, '0');
  return path.join(subjectShardDir(storeDir, hash), `s-${hash}.g${padded}.json`);
}

export function terminalGuard(method, record) {
  if (!record || !TERMINAL_STATUSES.has(record.status)) return null;
  const status = record.status;
  const cloned = () => structuredClone(record);
  if (method === 'invalidate' && status === 'invalidated') {
    return { ok: true, record: cloned() };
  }
  if (method === 'cancel' && status === 'cancelled') {
    return { ok: true, record: cloned() };
  }
  let reason;
  if (method === 'markExpired' && status === 'expired') {
    reason = 'already_expired';
  } else if (status === 'resolved') {
    reason = 'already_resolved';
  } else if (status === 'applied') {
    reason = 'already_applied';
  } else if (status === 'failed') {
    reason = 'already_failed';
  } else {
    reason = status;
  }
  return { ok: false, reason, record: cloned() };
}

export function isDecisionResolved(record) {
  return Boolean(record && (record.status === 'resolved' || record.status === 'applied' || record.status === 'failed'));
}

export function prepareUnboundBindRecord(record) {
  const next = structuredClone(record);
  if (Number.isInteger(next.subject_generation)) return next;
  if (next.status === 'pending' || next.status === 'invalidated') {
    next.status = 'pending';
    next.processing = null;
    delete next.invalidated_at;
    delete next.invalidated_reason;
    delete next.superseded_by;
  }
  return next;
}

export function buildInitialRecord(request, meta, requestId, createdAt, extra = {}) {
  return {
    request_id: requestId,
    status: 'pending',
    request: structuredClone(request),
    message_id: meta.message_id ?? null,
    chat_id: meta.chat_id ?? null,
    created_at: createdAt,
    expires_at: request?.expires_at ?? null,
    processing: null,
    last_error: null,
    resolution: null,
    execution: null,
    ...extra,
    updated_at: createdAt,
  };
}

export function formatStatus(requestId, record) {
  if (!record) {
    return {
      found: false,
      request_id: requestId ?? null,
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
  return {
    found: true,
    request_id: record.request_id,
    status: record.status,
    decision_resolved: isDecisionResolved(record),
    resolution: record.resolution ?? null,
    execution: record.execution ?? null,
    message_id: record.message_id ?? null,
    chat_id: record.chat_id ?? null,
    created_at: record.created_at ?? null,
    expires_at: record.expires_at ?? null,
    updated_at: record.updated_at ?? null,
  };
}

export function isExpiredRecord(record, now) {
  if (!record || typeof record !== 'object') return true;
  if (record.status === 'expired') return true;
  if (record.expires_at === null || record.expires_at === undefined) return false;
  const expiresAt = isoMs(record.expires_at);
  if (!Number.isFinite(expiresAt)) return true;
  return expiresAt <= isoMs(now, Date.now());
}

export function isStaleProcessingRecord(record, nowValue, processingLeaseMs, leaseOverride = undefined) {
  if (!record || typeof record !== 'object') return false;
  if (record.status !== 'processing') return false;
  const nowMs = isoMs(nowValue, Date.now());
  if (!Number.isFinite(nowMs)) return true;
  if (leaseOverride !== undefined) {
    const lease = validateLeaseMs(leaseOverride);
    const startedAt = isoMs(record.processing?.started_at);
    if (!Number.isFinite(startedAt)) return true;
    return nowMs - startedAt >= lease;
  }
  const leaseExpires = isoMs(record.processing?.lease_expires_at);
  if (Number.isFinite(leaseExpires)) return nowMs >= leaseExpires;
  const startedAt = isoMs(record.processing?.started_at);
  if (!Number.isFinite(startedAt)) return true;
  return nowMs - startedAt >= processingLeaseMs;
}

export function leaseMatches(record, expectedLeaseId) {
  const currentLeaseId = record?.processing?.lease_id;
  if (currentLeaseId !== undefined && currentLeaseId !== null) {
    return expectedLeaseId === currentLeaseId;
  }
  return expectedLeaseId === undefined;
}

export function parseLegacyFileText(raw, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new HitlStoreError(`HITL request store is corrupt (${filePath}); refusing to read.`, {
      cause: error,
    });
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.requests ||
    typeof parsed.requests !== 'object' ||
    Array.isArray(parsed.requests)
  ) {
    throw new HitlStoreError(`HITL request store is corrupt (${filePath}); expected {"requests": {...}}.`);
  }
  const requests = new Map(Object.entries(parsed.requests));
  return {
    raw,
    fingerprint: sha256Hex(raw),
    requests,
  };
}

export function parseRevisionText(text, file, { expectedHash, expectedRevision, requestedId = undefined }) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new HitlStoreError(`HITL revision file is corrupt (${file}); refusing to read.`, { cause: error });
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.store_version !== STORE_VERSION ||
    !Number.isInteger(parsed.revision) ||
    parsed.revision < 1 ||
    typeof parsed.write_id !== 'string' ||
    parsed.write_id === '' ||
    !parsed.record ||
    typeof parsed.record !== 'object' ||
    typeof parsed.record.request_id !== 'string' ||
    parsed.record.request_id === '' ||
    typeof parsed.record.status !== 'string' ||
    parsed.record.status === ''
  ) {
    throw new HitlStoreError(`HITL revision file is corrupt (${file}); invalid envelope.`);
  }
  if (parsed.revision !== expectedRevision) {
    throw new HitlStoreError(`HITL revision file is corrupt (${file}); revision mismatch.`);
  }
  const actualHash = sha256Hex(parsed.record.request_id);
  if (expectedHash && actualHash !== expectedHash) {
    throw new HitlStoreError(`HITL revision file is corrupt (${file}); request_id hash mismatch.`);
  }
  if (requestedId !== undefined && parsed.record.request_id !== requestedId) {
    throw new HitlStoreError(`HITL revision file is corrupt (${file}); request_id mismatch.`);
  }
  return {
    revision: parsed.revision,
    writeId: parsed.write_id,
    record: parsed.record,
  };
}

export function parseMessageIndexText(text, file, { expectedMessageHash, expectedRequestHash }) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new HitlStoreError(`HITL message index file is corrupt (${file}); refusing to read.`, { cause: error });
  }
  const normalizedMessageId = normalizeMessageId(parsed?.message_id);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.store_version !== STORE_VERSION ||
    normalizedMessageId === null ||
    typeof parsed.request_id !== 'string' ||
    parsed.request_id === ''
  ) {
    throw new HitlStoreError(`HITL message index file is corrupt (${file}); invalid envelope.`);
  }
  if (expectedMessageHash && sha256Hex(normalizedMessageId) !== expectedMessageHash) {
    throw new HitlStoreError(`HITL message index file is corrupt (${file}); message_id hash mismatch.`);
  }
  if (expectedRequestHash && sha256Hex(parsed.request_id) !== expectedRequestHash) {
    throw new HitlStoreError(`HITL message index file is corrupt (${file}); request_id hash mismatch.`);
  }
  return {
    messageId: normalizedMessageId,
    requestId: parsed.request_id,
  };
}

export function mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, rootDir, rootNames) {
  const prefix = `r-${hash}.r`;
  const byRevision = new Map();
  const scan = (scanDir, names, { isTombstoneDir, isFlat }) => {
    if (!names) return;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = REVISION_FILE_RE.exec(name);
      if (!match || match[1] !== hash) continue;
      const revision = Number(match[2]);
      const existing = byRevision.get(revision);
      if (
        !existing ||
        (isTombstoneDir && !existing.isTombstoneDir) ||
        (!isFlat && existing.isFlat && !existing.isTombstoneDir)
      ) {
        byRevision.set(revision, {
          name,
          file: path.join(scanDir, name),
          revision,
          isTombstoneDir,
          isFlat,
        });
      }
    }
  };
  scan(actDir, actNames, { isTombstoneDir: false, isFlat: false });
  scan(tombDir, tombNames, { isTombstoneDir: true, isFlat: false });
  scan(rootDir, rootNames, { isTombstoneDir: false, isFlat: true });
  return [...byRevision.values()].sort((a, b) => a.revision - b.revision);
}
