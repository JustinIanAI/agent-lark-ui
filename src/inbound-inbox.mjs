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

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveContextHintFromRecord, normalizeContextHint } from './context-hint.mjs';
import {
  ensurePrivateDir,
  publishCasFile,
  readDirSafe,
  readHardenedText,
  sweepOrphanTemps,
  unlinkBestEffort,
} from './internal/cas-fs.mjs';
import {
  CONTROL_CHAR_RE,
  isRecalledRecord,
  validateLeaseId,
  validateMessageId,
} from './internal/inbound-validation.mjs';
import { sha256Hex } from './internal/utils.mjs';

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
const RECALL_CAS_MAX_ATTEMPTS = 3;
const CLAIM_STALE_TERMINAL_MAX_RETRIES = 16;
const RECALL_TYPES = new Set(['message_owner', 'group_owner', 'group_manager', 'enterprise_manager']);
const PRIOR_BATCH_STATES = new Set(['in_flight', 'dispatched', 'acked']);

const DELIVERY_STATES = new Set(['received', 'in_flight', 'dispatched', 'acked', 'recalled', 'dead_letter']);
const TERMINAL_STATES = new Set(['acked', 'recalled', 'dead_letter']);
const ENRICHMENT_STATES = new Set(['pending', 'claimed', 'done', 'failed']);
const DEAD_LETTER_FROM = new Set(['received', 'in_flight', 'dispatched']);
const DISPATCHABLE_ENRICHMENT = new Set(['done', 'failed']);

export class InboundInboxError extends Error {
  constructor(code, message, { cause = undefined, conflict = undefined, record = undefined } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'InboundInboxError';
    this.code = code;
    if (conflict !== undefined) this.conflict = conflict;
    if (record !== undefined) this.record = record;
  }
}

function inboxError(code, message, extra) {
  return new InboundInboxError(code, message, extra);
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

function normalizeRecallType(value) {
  return typeof value === 'string' && RECALL_TYPES.has(value) ? value : null;
}

function normalizeRecallSource(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '' && trimmed.length <= 64 && !CONTROL_CHAR_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return 'inbound_event';
}

function normalizeAppendOf(value) {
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
function withRecordDefaults(entry) {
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

function isDispatchable(entry) {
  return entry?.state === 'received' && DISPATCHABLE_ENRICHMENT.has(entry.enrichment) && !isRecalledRecord(entry);
}

/**
 * @param {Record<string, any>} [options]
 */
export function createInboundInbox({
  dir = undefined,
  // The clock is injected everywhere (zero wall-clock reads in this module);
  // 0 is a loud sentinel default, never a hidden wall-clock read.
  now = () => 0,
  scrubber = undefined,
  maxRetries = DEFAULT_MAX_RETRIES,
  ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
  coalesceMs = DEFAULT_COALESCE_MS,
  retentionMs = DEFAULT_RETENTION_MS,
  deadLetterRetentionMs = retentionMs * 7,
  maxRevisionsPerRecord = DEFAULT_MAX_REVISIONS_PER_RECORD,
  batchByRoot = false,
  appendMerge = true,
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

  const inboxDir = path.resolve(String(dir));
  const activeDir = path.join(inboxDir, 'active');
  const terminalDir = path.join(inboxDir, 'terminal');
  const hotDirs = [activeDir, inboxDir];
  const allDirs = [activeDir, terminalDir, inboxDir];
  const clock = typeof now === 'function' ? now : () => now;
  const leaseMs = typeof ackTimeoutMs === 'number' && ackTimeoutMs > 0 ? ackTimeoutMs : DEFAULT_LEASE_MS;

  const customReadFileSync = readFileSync !== fs.readFileSync ? readFileSync : null;

  function isTerminalState(state) {
    return TERMINAL_STATES.has(state);
  }

  function dirPriority(targetDir) {
    if (targetDir === terminalDir) return 2;
    if (targetDir === activeDir) return 1;
    return 0;
  }

  function ensureDir() {
    ensurePrivateDir(inboxDir, { mkdirSync });
  }

  if (ensureDirOnCreate) ensureDir();

  function readdirSafe(target) {
    return readDirSafe(target, {
      emptyValue: [],
      readdirSync,
      onError: (error) => inboxError('INBOX_CORRUPT', 'Unable to read inbox directory.', { cause: error }),
    });
  }

  function recordPath(messageId, rev, targetDir = activeDir) {
    return path.join(targetDir, `i-${sha256Hex(canonicalTuple([messageId]))}.r${String(rev).padStart(6, '0')}.json`);
  }

  function collectRevisionGroupsFromDirEntries(dirEntries, { filterKey = null } = {}) {
    const groups = new Map();
    for (const { dir: entryDir, names } of dirEntries) {
      for (const name of names) {
        const match = RECORD_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (filterKey && !filterKey(hash)) continue;
        const revision = Number(match[2]);
        if (!Number.isInteger(revision) || revision < 1) continue;
        let list = groups.get(hash);
        if (!list) {
          list = [];
          groups.set(hash, list);
        }
        list.push({ dir: entryDir, name, revision });
      }
    }
    for (const list of groups.values()) {
      list.sort((a, b) => b.revision - a.revision || dirPriority(b.dir) - dirPriority(a.dir));
    }
    return groups;
  }

  function collectRevisionGroups(dirs, { filterKey = null } = {}) {
    const dirEntries = dirs.map((target) => ({ dir: target, names: readdirSafe(target) }));
    return collectRevisionGroupsFromDirEntries(dirEntries, { filterKey });
  }

  function candidateFilesForHash(hash) {
    return collectRevisionGroups(allDirs, { filterKey: (key) => key === hash }).get(hash) ?? [];
  }

  function readRevisionCandidate({ dir: entryDir, name, revision }) {
    const { text, quarantined } = readHardenedText(path.join(entryDir, name), {
      maxBytes: INBOUND_MAX_RECORD_BYTES,
      readFileSync: customReadFileSync,
    });
    if (quarantined) return { kind: 'corrupt' };
    if (text === null) return { kind: 'enoent' };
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
    return { kind: 'ok', entry: parsed, revision, dir: entryDir, name };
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
        return { revision: 0, entry: null, corrupt: true, dir: null, name: null };
      }
      return {
        revision: result.revision,
        entry: result.entry,
        corrupt: false,
        dir: result.dir,
        name: result.name,
      };
    }
    return { revision: 0, entry: null, corrupt: false, dir: null, name: null };
  }

  function readHighestWithCandidates(messageId) {
    const candidates = candidateFilesForHash(sha256Hex(canonicalTuple([messageId])));
    return { ...readHighestFromCandidates(candidates), candidates };
  }

  function readHighest(messageId) {
    return readHighestWithCandidates(messageId);
  }

  function readRecord(messageId) {
    const scan = readHighest(messageId);
    if (scan.corrupt) {
      throw inboxError('INBOX_CORRUPT', `Inbox record for ${messageId} is corrupt; refusing to read.`);
    }
    if (!scan.entry) {
      throw inboxError('INBOX_RECORD_NOT_FOUND', `No inbox record for message_id ${messageId}.`);
    }
    return withRecordDefaults({ ...scan.entry, state_version: scan.revision });
  }

  function promoteTerminalFileToTerminalDir(fileName) {
    const activeFile = path.join(activeDir, fileName);
    const terminalFile = path.join(terminalDir, fileName);
    try {
      ensurePrivateDir(terminalDir, { mkdirSync });
      linkSync(activeFile, terminalFile);
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
    }
    unlinkBestEffort(activeFile, unlinkSync);
    return true;
  }

  function selfHealStaleActiveFiles(conflict) {
    if (!conflict?.entry || !isTerminalState(conflict.entry.state)) return false;
    const highestRev = conflict.highestRevision;
    const highestDir = conflict.highestDir;
    const highestName = conflict.highestName;
    const candidates = Array.isArray(conflict.candidates) ? conflict.candidates : [];
    if (!Number.isInteger(highestRev) || highestRev < 1) return false;
    if (highestDir === activeDir) {
      if (!highestName || !promoteTerminalFileToTerminalDir(highestName)) return false;
    }
    for (const candidate of candidates) {
      if (candidate.dir === activeDir && candidate.revision <= highestRev) {
        unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync);
      } else if (
        candidate.dir === inboxDir &&
        (highestDir === inboxDir ? candidate.revision < highestRev : candidate.revision <= highestRev)
      ) {
        unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync);
      }
    }
    return true;
  }

  /**
   * wx temp + fsync + linkSync CAS publish fenced in `activeDir`. Every
   * revision claims `active/i-<hash>.r<N>.json` first so active and terminal
   * writers compete on the same directory entry. Winning terminal revisions
   * are then hard-linked into `terminal/` before unlinking the temporary
   * fence and superseded `active/` / legacy root files. Returns
   * `{ ok: false, conflict: true, ... }` on CAS loss — never a silent
   * overwrite or uncommitted terminal shadow. Other I/O failures throw
   * INBOX_IO_ERROR and are NOT swallowed.
   */
  function publish(messageId, envelope, rev) {
    const terminal = isTerminalState(envelope?.state);
    const activeTarget = recordPath(messageId, rev, activeDir);
    const published = publishCasFile({
      dir: activeDir,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: activeTarget,
      payload: envelope,
      fsync: true,
      mkdirSync,
      writeFileSync,
      linkSync,
      unlinkSync,
      onError: (error) => inboxError('INBOX_IO_ERROR', 'Unable to publish inbox revision.', { cause: error }),
    });
    if (!published.ok) {
      const fresh = readHighestWithCandidates(messageId);
      return {
        ok: false,
        conflict: true,
        revision: rev,
        entry: fresh.entry,
        highestDir: fresh.dir,
        highestRevision: fresh.revision,
        highestName: fresh.name,
        candidates: fresh.candidates,
      };
    }
    // Mandatory post-link highest-revision re-scan across active, terminal, and legacy root.
    const fresh = readHighestWithCandidates(messageId);
    const sameRevInOtherDir = fresh.candidates.some(
      (candidate) => candidate.revision === rev && candidate.dir !== activeDir,
    );
    const wonFence =
      !fresh.corrupt && !sameRevInOtherDir && fresh.entry !== null && fresh.revision === rev && fresh.dir === activeDir;
    if (!wonFence) {
      unlinkBestEffort(activeTarget, unlinkSync);
      return {
        ok: false,
        conflict: true,
        revision: rev,
        entry: fresh.entry,
        highestDir: fresh.dir,
        highestRevision: fresh.revision,
        highestName: fresh.name,
        candidates: fresh.candidates,
      };
    }
    if (!terminal) {
      return { ok: true, revision: rev, entry: fresh.entry, conflict: false };
    }
    const terminalTarget = recordPath(messageId, rev, terminalDir);
    try {
      ensurePrivateDir(terminalDir, { mkdirSync });
      linkSync(activeTarget, terminalTarget);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        unlinkBestEffort(activeTarget, unlinkSync);
        const afterConflict = readHighestWithCandidates(messageId);
        return {
          ok: false,
          conflict: true,
          revision: rev,
          entry: afterConflict.entry,
          highestDir: afterConflict.dir,
          highestRevision: afterConflict.revision,
          highestName: afterConflict.name,
          candidates: afterConflict.candidates,
        };
      }
      unlinkBestEffort(activeTarget, unlinkSync);
      throw inboxError('INBOX_IO_ERROR', 'Unable to publish inbox revision.', { cause: error });
    }
    // Unlink temporary active fence link and superseded active/legacy revisions.
    unlinkBestEffort(activeTarget, unlinkSync);
    for (const candidate of fresh.candidates) {
      if ((candidate.dir === activeDir || candidate.dir === inboxDir) && candidate.revision < rev) {
        unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync);
      }
    }
    return { ok: true, revision: rev, entry: fresh.entry, conflict: false };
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
      recalled_at: null,
      recall_type: null,
      recalled_after_dispatch: false,
      recall_source: null,
      append_of: null,
    };
    draft.context_hint =
      input.context_hint !== undefined ? normalizeContextHint(input.context_hint) : deriveContextHintFromRecord(draft);
    return draft;
  }

  function assertTransition(current, expected, action) {
    if (!DELIVERY_STATES.has(current)) {
      throw inboxError('INBOX_CORRUPT', `Record is in an unknown state (${current}).`);
    }
    if (current !== expected) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot ${action}: record is ${current}, expected ${expected}.`);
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
      return withRecordDefaults({
        ...existing.entry,
        state_version: existing.revision,
        already_enqueued: true,
      });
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
      const error = inboxError('INBOX_CAS_CONFLICT', `Inbox record for ${messageId} was concurrently published.`, {
        conflict: true,
        record: fresh.entry,
      });
      /** @type {any} */ (error).ok = false;
      throw error;
    }
    return withRecordDefaults({
      ...published.entry,
      state_version: 1,
      already_enqueued: false,
    });
  }

  function readFileSafe(file) {
    const read = readHardenedText(file, {
      maxBytes: INBOUND_MAX_RECORD_BYTES,
      readFileSync: customReadFileSync,
    });
    if (read.quarantined || read.text === null) return null;
    try {
      return JSON.parse(read.text);
    } catch {
      return null;
    }
  }

  function scanRecords(dirs) {
    const groups = collectRevisionGroups(dirs);
    const byId = new Map();
    for (const [hash, candidates] of groups) {
      const scan = readHighestFromCandidates(candidates);
      if (scan.corrupt || !scan.entry) continue;
      const parsed = scan.entry;
      const id = parsed.message_id;
      if (typeof id !== 'string' || id === '') continue;
      if (sha256Hex(canonicalTuple([id])) !== hash) continue;
      if (parsed.state_version !== undefined && parsed.state_version !== scan.revision) {
        continue;
      }
      const current = byId.get(id);
      if (!current || scan.revision > current.state_version) {
        byId.set(id, withRecordDefaults({ ...parsed, state_version: scan.revision }));
      }
    }
    return [...byId.values()];
  }

  function liveRecords() {
    return scanRecords(hotDirs).filter((entry) => !isTerminalState(entry.state));
  }

  function allHistoryRecords() {
    return scanRecords(allDirs);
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
      const recalled = isRecalledRecord(current);
      const rollback = {
        ...current,
        state: recalled ? 'recalled' : 'received',
        recalled_after_dispatch: false,
        batch_id: original.batch_id ?? null,
        attempts: original.attempts,
        lease_id: null,
        lease_expires_at: null,
        last_error: original.last_error ?? null,
        append_of: original.append_of ?? null,
        state_version: current.state_version + 1,
      };
      try {
        publish(original.message_id, scrubEnvelope(rollback), rollback.state_version);
      } catch {
        // Leave the member for lease-expiry recovery.
      }
    }
  }

  function assetLeaseOrThrow(leaseId) {
    if (!validateLeaseId(leaseId)) {
      throw inboxError(
        'INBOX_LEASE_REQUIRED',
        'lease_id must be a non-empty string of at most 128 characters without control characters.',
      );
    }
    return leaseId;
  }

  function compareIds(left, right) {
    const a = String(left);
    const b = String(right);
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  function recordDeliveryIntent(record) {
    return normalizeContextHint(record?.context_hint).delivery_intent;
  }

  function isSteerRecord(record) {
    return recordDeliveryIntent(record) === 'steer';
  }

  function deriveRederivedBatchId(chatId, members) {
    const roots = new Set(members.map((member) => trimmedRootId(member)));
    const root = roots.size === 1 ? [...roots][0] : '';
    const ids = members.map((member) => member.message_id);
    if (batchByRoot && root !== '') {
      return deriveTopicBatchId(chatId, root, ids);
    }
    return deriveBatchId(chatId, ids);
  }

  function batchIdMatchesMembershipFormula(chatId, members, storedBatchId) {
    const ids = members.map((member) => member.message_id);
    if (storedBatchId === deriveBatchId(chatId, ids)) return true;
    const roots = new Set(members.map((member) => trimmedRootId(member)));
    if (roots.size === 1) {
      const root = [...roots][0];
      if (root !== '' && storedBatchId === deriveTopicBatchId(chatId, root, ids)) {
        return true;
      }
    }
    return false;
  }

  function compareClaimCandidate(left, right) {
    if (left.rank !== right.rank) return left.rank - right.rank;
    if (left.kind === 'existing' && right.kind === 'existing') {
      return compareIds(left.batch_id, right.batch_id);
    }
    if (left.kind === 'fresh' && right.kind === 'fresh') {
      if (batchByRoot) {
        const leftEmpty = left.root === '' ? 1 : 0;
        const rightEmpty = right.root === '' ? 1 : 0;
        if (leftEmpty !== rightEmpty) return leftEmpty - rightEmpty;
        const rootCompare = compareIds(left.root, right.root);
        if (rootCompare !== 0) return rootCompare;
      }
      return compareIds(left.members[0]?.message_id ?? '', right.members[0]?.message_id ?? '');
    }
    return left.kind === 'existing' ? -1 : 1;
  }

  function isDeferredByCoalesce(members, nowMs, bypassCoalesce) {
    if (bypassCoalesce === true || !(coalesceMs > 0)) return false;
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false;
    if (!Array.isArray(members) || members.length === 0) return false;
    const oldestReceivedAt = Number(members[0]?.received_at) || 0;
    return nowMs - oldestReceivedAt < coalesceMs;
  }

  /**
   * Build the deterministic claimable candidates for one chat (ADR-V11-008):
   * rank 0 existing batch_id group with a steer member, rank 1 fresh steer
   * group, rank 2 existing queue-only group, rank 3 fresh queue-only group.
   * Members stay sorted by `(received_at, message_id)`. A received group
   * carrying a persisted `batch_id` that lost a recalled member no longer
   * matches a deterministic membership formula (flat or topic) and re-derives
   * its batch identity from the exact remaining membership under the current
   * config so a reduced payload never reuses a stale idempotency key; groups
   * whose stored id still matches either formula keep it (no recall re-key).
   * When `nowMs` is supplied and `coalesceMs > 0` (and `bypassCoalesce` is
   * false), fresh non-steer (`queue`) groups whose oldest member is younger
   * than `coalesceMs` are deferred; `steer` and existing `batch_id` retry
   * groups remain immediately claimable.
   */
  function buildClaimCandidates(chatId, allRecords, { nowMs = undefined, bypassCoalesce = false } = {}) {
    const dispatchable = allRecords.filter((entry) => entry.chat_id === chatId && isDispatchable(entry));
    const existing = new Map();
    const fresh = [];
    for (const entry of dispatchable) {
      const storedBatchId = typeof entry.batch_id === 'string' && entry.batch_id !== '' ? entry.batch_id : null;
      if (storedBatchId !== null) {
        if (!existing.has(storedBatchId)) existing.set(storedBatchId, []);
        existing.get(storedBatchId).push(entry);
      } else {
        fresh.push(entry);
      }
    }
    const candidates = [];
    for (const [storedBatchId, groupMembers] of existing) {
      const members = [...groupMembers].sort(compareClaimOrder);
      const derivedBatchId = deriveRederivedBatchId(chatId, members);
      const rederived = !batchIdMatchesMembershipFormula(chatId, members, storedBatchId);
      const batchId = rederived ? derivedBatchId : storedBatchId;
      const steer = members.some(isSteerRecord);
      candidates.push({
        kind: 'existing',
        rank: steer ? 0 : 2,
        key: batchId,
        batch_id: batchId,
        stored_batch_id: storedBatchId,
        root: '',
        rederived,
        steer,
        members,
      });
    }
    if (fresh.length > 0) {
      if (batchByRoot) {
        const byRoot = new Map();
        for (const entry of fresh) {
          const root = trimmedRootId(entry);
          if (!byRoot.has(root)) byRoot.set(root, []);
          byRoot.get(root).push(entry);
        }
        for (const [root, groupMembers] of byRoot) {
          const members = [...groupMembers].sort(compareClaimOrder);
          const steer = members.some(isSteerRecord);
          if (!steer && isDeferredByCoalesce(members, nowMs, bypassCoalesce)) continue;
          const ids = members.map((member) => member.message_id);
          const batchId = root !== '' ? deriveTopicBatchId(chatId, root, ids) : deriveBatchId(chatId, ids);
          candidates.push({
            kind: 'fresh',
            rank: steer ? 1 : 3,
            key: root,
            batch_id: batchId,
            stored_batch_id: null,
            root,
            rederived: false,
            steer,
            members,
          });
        }
      } else {
        const members = [...fresh].sort(compareClaimOrder);
        const steer = members.some(isSteerRecord);
        if (steer || !isDeferredByCoalesce(members, nowMs, bypassCoalesce)) {
          const batchId = deriveBatchId(
            chatId,
            members.map((member) => member.message_id),
          );
          candidates.push({
            kind: 'fresh',
            rank: steer ? 1 : 3,
            key: chatId,
            batch_id: batchId,
            stored_batch_id: null,
            root: '',
            rederived: false,
            steer,
            members,
          });
        }
      }
    }
    candidates.sort(compareClaimCandidate);
    return candidates;
  }

  /**
   * Shared candidate listing for claim/preview/consumers. `steerOnly: true`
   * restricts to steer-containing candidates (ranks 0/1) for Early Flush.
   */
  function listClaimCandidates(chatId, { steerOnly = false, at = undefined } = {}) {
    let candidates = buildClaimCandidates(chatId, liveRecords(), { nowMs: at });
    if (steerOnly === true) {
      candidates = candidates.filter((candidate) => candidate.rank <= 1);
    }
    return candidates.map((candidate) => ({
      rank: candidate.rank,
      kind: candidate.kind,
      key: candidate.key,
      members: candidate.members,
    }));
  }

  /**
   * Compute the `append_of` relation for a fresh/split batch: only when
   * `appendMerge` is enabled, every member shares the same non-empty trimmed
   * `root_id` in one chat, and there is a prior non-recalled batch
   * (`in_flight`/`dispatched`/`acked`) in the same chat/root. Latest prior
   * batch by `max(dispatched_at, acked_at, received_at)` descending, tie-break
   * `batch_id` ascending; message_ids sorted ascending.
   */
  function resolveAppendOf({
    chatId = undefined,
    records = undefined,
    excludeMessageIds = undefined,
    at: _at = undefined,
    allRecords = undefined,
  } = {}) {
    if (!appendMerge) return null;
    if (!Array.isArray(records) || records.length === 0) return null;
    if (typeof chatId !== 'string' || chatId === '') return null;
    const root = trimmedRootId(records[0]);
    if (root === '') return null;
    for (const record of records) {
      if (!record || typeof record !== 'object') return null;
      if (isRecalledRecord(record)) return null;
      if (record.chat_id !== chatId) return null;
      if (trimmedRootId(record) !== root) return null;
    }
    const exclude = new Set();
    if (Array.isArray(excludeMessageIds)) {
      for (const id of excludeMessageIds) exclude.add(id);
    } else if (excludeMessageIds instanceof Set) {
      for (const id of excludeMessageIds) exclude.add(id);
    }
    for (const record of records) exclude.add(record.message_id);

    const activeSource = Array.isArray(allRecords) ? allRecords : liveRecords();
    const terminalSource = scanRecords([terminalDir]);
    const mergedById = new Map();
    for (const entry of activeSource) {
      if (!entry || typeof entry.message_id !== 'string' || entry.message_id === '') continue;
      mergedById.set(entry.message_id, entry);
    }
    for (const entry of terminalSource) {
      if (!entry || typeof entry.message_id !== 'string' || entry.message_id === '') continue;
      const existing = mergedById.get(entry.message_id);
      if (!existing || (Number(entry.state_version) || 0) >= (Number(existing.state_version) || 0)) {
        mergedById.set(entry.message_id, entry);
      }
    }
    const groups = new Map();
    for (const entry of mergedById.values()) {
      if (entry.chat_id !== chatId) continue;
      if (exclude.has(entry.message_id)) continue;
      if (!PRIOR_BATCH_STATES.has(entry.state)) continue;
      if (isRecalledRecord(entry)) continue;
      if (typeof entry.batch_id !== 'string' || entry.batch_id === '') continue;
      if (trimmedRootId(entry) !== root) continue;
      const stamp = Math.max(
        typeof entry.dispatched_at === 'number' && Number.isFinite(entry.dispatched_at) ? entry.dispatched_at : 0,
        typeof entry.acked_at === 'number' && Number.isFinite(entry.acked_at) ? entry.acked_at : 0,
        typeof entry.received_at === 'number' && Number.isFinite(entry.received_at) ? entry.received_at : 0,
      );
      let group = groups.get(entry.batch_id);
      if (!group) {
        group = { batch_id: entry.batch_id, message_ids: new Set(), sortKey: stamp };
        groups.set(entry.batch_id, group);
      }
      group.message_ids.add(entry.message_id);
      if (stamp > group.sortKey) group.sortKey = stamp;
    }
    if (groups.size === 0) return null;
    const chosen = [...groups.values()].sort(
      (left, right) => right.sortKey - left.sortKey || compareIds(left.batch_id, right.batch_id),
    )[0];
    return {
      batch_id: chosen.batch_id,
      message_ids: [...chosen.message_ids].sort(compareIds),
      root_id: root,
    };
  }

  function storedAppendOfForGroup(members) {
    if (members.length === 0) return null;
    const first = normalizeAppendOf(members[0].append_of);
    if (!first) return null;
    const key = JSON.stringify(first);
    for (const member of members) {
      const value = normalizeAppendOf(member.append_of);
      if (!value || JSON.stringify(value) !== key) return null;
    }
    return first;
  }

  /**
   * Claim a chat's next dispatchable candidate (P1-1 group lock): existing
   * `batch_id` groups are claimed together under that batch_id; fresh
   * records form one coalesced batch (or per-root under `batchByRoot`) with
   * their derived identity. Priority ordering and Early Flush `steerOnly`
   * come from the shared candidate comparator.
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
    const { at, steerOnly = false, records, bypassCoalesce = false } = options ?? {};
    const nowMs = at ?? clock();
    let pool = Array.isArray(records) ? [...records] : liveRecords();
    const excludedIds = new Set();

    for (let attempt = 0; attempt <= CLAIM_STALE_TERMINAL_MAX_RETRIES; attempt += 1) {
      const currentPool = excludedIds.size > 0 ? pool.filter((entry) => !excludedIds.has(entry.message_id)) : pool;
      const candidates = buildClaimCandidates(chatId, currentPool, {
        nowMs,
        bypassCoalesce: bypassCoalesce === true,
      });
      const eligible = steerOnly === true ? candidates.filter((candidate) => candidate.rank <= 1) : candidates;
      if (eligible.length === 0) return [];
      const selected = eligible[0];
      const orderedMembers = selected.members;
      const batchId = selected.batch_id;
      const appendOf = !appendMerge
        ? null
        : selected.kind === 'existing' && !selected.rederived
          ? storedAppendOfForGroup(orderedMembers)
          : resolveAppendOf({
              chatId,
              records: orderedMembers,
              excludeMessageIds: orderedMembers.map((member) => member.message_id),
              at: nowMs,
              allRecords: currentPool,
            });
      const leaseId = randomUUID();
      const leaseExpiresAt = nowMs + leaseMs;
      const claimed = [];
      const publishedOriginals = [];
      let terminalConflictMember = null;
      let terminalConflict = null;
      for (const member of orderedMembers) {
        const next = {
          ...member,
          state: 'in_flight',
          attempts: member.attempts + 1,
          batch_id: batchId,
          lease_id: leaseId,
          lease_expires_at: leaseExpiresAt,
          last_error: null,
          append_of: appendOf,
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
          if (published.entry && isTerminalState(published.entry.state)) {
            terminalConflictMember = member;
            terminalConflict = published;
            break;
          }
          return [];
        }
        publishedOriginals.push(member);
        claimed.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
      }
      if (!terminalConflictMember) {
        return claimed;
      }
      selfHealStaleActiveFiles(terminalConflict);
      excludedIds.add(terminalConflictMember.message_id);
      if (publishedOriginals.length > 0) {
        const refreshedById = new Map();
        for (const original of publishedOriginals) {
          try {
            const latest = readRecord(original.message_id);
            if (isTerminalState(latest.state)) {
              excludedIds.add(original.message_id);
            } else {
              refreshedById.set(original.message_id, latest);
            }
          } catch {
            excludedIds.add(original.message_id);
          }
        }
        pool = pool.map((entry) => refreshedById.get(entry.message_id) ?? entry);
      }
    }
    return [];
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
      results.push(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    }
    return messageIds.length === 1 ? results[0] : results;
  }

  function rollbackPublishedTransitions(publishedTransitions) {
    for (let index = publishedTransitions.length - 1; index >= 0; index -= 1) {
      const { original, revision } = publishedTransitions[index];
      try {
        const live = readRecord(original.message_id);
        if (live.state_version !== revision) continue;
        const restore = {
          ...original,
          state_version: live.state_version + 1,
        };
        publish(original.message_id, scrubEnvelope(restore), restore.state_version);
      } catch {
        // Leave the record for lease-expiry recovery.
      }
    }
  }

  /**
   * Read-only pre-forward recheck (REQ-V11-002): validates every member is a
   * live `in_flight` record under the matching unexpired lease with
   * `recalled_at == null`. Never writes, never creates directories.
   */
  function assertDispatchable(messageIds, { leaseId = undefined, at = undefined } = {}) {
    if (!validateLeaseId(leaseId)) {
      throw inboxError('INBOX_LEASE_REQUIRED', 'assertDispatchable requires a lease_id of 1-128 characters.');
    }
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const members = [];
    for (const messageId of ids) {
      const current = readRecord(messageId);
      if (isRecalledRecord(current)) {
        throw inboxError('INBOX_RECALLED', `Inbox message ${messageId} was recalled and cannot be dispatched.`);
      }
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Inbox message ${messageId} is ${current.state}, expected in_flight.`,
        );
      }
      if (current.lease_id !== leaseId) {
        throw inboxError(
          'INBOX_LEASE_MISMATCH',
          `Inbox message ${messageId} lease_id does not match the claimed lease.`,
        );
      }
      const expiresAt = current.lease_expires_at;
      if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
        throw inboxError('INBOX_LEASE_EXPIRED', `Inbox message ${messageId} lease has expired.`);
      }
      members.push(current);
    }
    return { ok: true, members };
  }

  /**
   * Mark claimed members dispatched with all-or-nothing pre-checks.
   * Default (`afterDelivery:false`, pre-send) refuses any recalled member with
   * `INBOX_RECALLED` and requires every member to be a live `in_flight`
   * record under the matching unexpired lease. `afterDelivery:true` (only
   * after a 2xx webhook response) finalizes recalled-annotated members as
   * `recalled` with `recalled_after_dispatch=true` and non-recalled peers as
   * `dispatched`, returning `{dispatched_ids, recalled_ids}`.
   */
  function markDispatched(
    messageIds,
    { batchId = undefined, at = undefined, leaseId = undefined, afterDelivery = false } = {},
  ) {
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const explicitLease = leaseId !== undefined && leaseId !== null ? assetLeaseOrThrow(leaseId) : null;
    const currents = ids.map((messageId) => readRecord(messageId));
    for (const current of currents) {
      const recalled = isRecalledRecord(current);
      if (!afterDelivery) {
        if (recalled) {
          throw inboxError('INBOX_RECALLED', `Cannot markDispatched: record ${current.message_id} was recalled.`);
        }
        if (current.state !== 'in_flight') {
          throw inboxError(
            'INBOX_INVALID_TRANSITION',
            `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
          );
        }
        if (explicitLease !== null) {
          if (current.lease_id !== explicitLease) {
            throw inboxError(
              'INBOX_LEASE_MISMATCH',
              `markDispatched for ${current.message_id} lease_id does not match.`,
            );
          }
        } else if (!validateLeaseId(current.lease_id)) {
          throw inboxError('INBOX_LEASE_REQUIRED', `markDispatched for ${current.message_id} requires a lease_id.`);
        }
        const expiresAt = current.lease_expires_at;
        if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
          throw inboxError('INBOX_LEASE_EXPIRED', `markDispatched for ${current.message_id} lease has expired.`);
        }
      } else if (recalled) {
        if (explicitLease !== null && current.lease_id !== explicitLease && current.state === 'in_flight') {
          throw inboxError('INBOX_LEASE_MISMATCH', `markDispatched for ${current.message_id} lease_id does not match.`);
        }
      } else {
        if (current.state !== 'in_flight') {
          throw inboxError(
            'INBOX_INVALID_TRANSITION',
            `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
          );
        }
        if (explicitLease !== null && current.lease_id !== explicitLease) {
          throw inboxError('INBOX_LEASE_MISMATCH', `markDispatched for ${current.message_id} lease_id does not match.`);
        }
      }
    }
    const results = [];
    const dispatchedIds = [];
    const recalledIds = [];
    if (afterDelivery) {
      // Post-2xx finalization is irrevocable: never roll back an already-
      // finalized member. A concurrent recall annotation can advance a
      // member's revision between pre-check and publish, so re-read that
      // member and finalize it from its fresh state (recalled-annotated →
      // delivered-then-recalled; peer → dispatched).
      for (const initial of currents) {
        let current = initial;
        let finalized = false;
        for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
          const recalled = isRecalledRecord(current);
          let next;
          if (recalled) {
            if (current.state !== 'in_flight') {
              // Terminal acked/dead_letter annotations and already-recalled
              // records keep their state; afterDelivery must never rewrite them.
              recalledIds.push(current.message_id);
              finalized = true;
              break;
            }
            if (explicitLease !== null && current.lease_id !== explicitLease) {
              throw inboxError(
                'INBOX_LEASE_MISMATCH',
                `markDispatched for ${current.message_id} lease_id does not match.`,
              );
            }
            next = {
              ...current,
              state: 'recalled',
              recalled_at: current.recalled_at ?? nowMs,
              recalled_after_dispatch: true,
              lease_id: null,
              lease_expires_at: null,
              state_version: current.state_version + 1,
            };
          } else {
            if (current.state !== 'in_flight') {
              throw inboxError(
                'INBOX_INVALID_TRANSITION',
                `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
              );
            }
            if (explicitLease !== null && current.lease_id !== explicitLease) {
              throw inboxError(
                'INBOX_LEASE_MISMATCH',
                `markDispatched for ${current.message_id} lease_id does not match.`,
              );
            }
            const expectedBatch = current.batch_id ?? batchId ?? deriveBatchId(current.chat_id, [current.message_id]);
            next = {
              ...current,
              state: 'dispatched',
              dispatched_at: nowMs,
              lease_id: null,
              lease_expires_at: null,
              batch_id: expectedBatch,
              state_version: current.state_version + 1,
            };
          }
          const published = publish(current.message_id, scrubEnvelope(next), next.state_version);
          if (!published.ok) {
            current = readRecord(current.message_id);
            continue;
          }
          if (recalled) recalledIds.push(current.message_id);
          else dispatchedIds.push(current.message_id);
          finalized = true;
          break;
        }
        if (!finalized) {
          throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${initial.message_id} lost a CAS race.`, {
            conflict: true,
          });
        }
      }
      return { dispatched_ids: dispatchedIds, recalled_ids: recalledIds };
    }
    const publishedTransitions = [];
    const publishOne = (original, next, onResult) => {
      let published;
      try {
        published = publish(original.message_id, scrubEnvelope(next), next.state_version);
      } catch (error) {
        rollbackPublishedTransitions(publishedTransitions);
        throw error;
      }
      if (!published.ok) {
        rollbackPublishedTransitions(publishedTransitions);
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${original.message_id} lost a CAS race.`, {
          conflict: true,
        });
      }
      publishedTransitions.push({ original, revision: published.revision });
      onResult(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    };
    for (const current of currents) {
      const expectedBatch = current.batch_id ?? batchId ?? deriveBatchId(current.chat_id, [current.message_id]);
      const next = {
        ...current,
        state: 'dispatched',
        dispatched_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        batch_id: expectedBatch,
        state_version: current.state_version + 1,
      };
      publishOne(current, next, (record) => results.push(record));
    }
    return ids.length === 1 ? results[0] : results;
  }

  /**
   * Lease-fenced release / pre-forward abort. With a matching unexpired
   * lease, recalled-annotated members map to `recalled` (lease cleared,
   * never `received`) and non-recalled peers return to `received`. Without
   * `leaseId`, legacy non-recalled behavior is preserved and recalled-
   * annotated members fail closed (`INBOX_LEASE_REQUIRED`, untouched).
   */
  function releaseClaim(messageIds, { at = undefined, error = undefined, leaseId = undefined } = {}) {
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const explicitLease = leaseId !== undefined && leaseId !== null ? assetLeaseOrThrow(leaseId) : null;
    const validateReleaseCurrent = (current) => {
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Cannot releaseClaim: record is ${current.state}, expected in_flight.`,
        );
      }
      if (explicitLease !== null) {
        if (current.lease_id !== explicitLease) {
          throw inboxError('INBOX_LEASE_MISMATCH', `releaseClaim for ${current.message_id} lease_id does not match.`);
        }
        const expiresAt = current.lease_expires_at;
        if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
          throw inboxError('INBOX_LEASE_EXPIRED', `releaseClaim for ${current.message_id} lease has expired.`);
        }
      } else if (isRecalledRecord(current)) {
        throw inboxError(
          'INBOX_LEASE_REQUIRED',
          `releaseClaim for recalled record ${current.message_id} requires a lease_id.`,
        );
      }
    };
    const currents = ids.map((messageId) => readRecord(messageId));
    for (const current of currents) {
      validateReleaseCurrent(current);
    }
    const publishedTransitions = [];
    const results = [];
    for (const initial of currents) {
      for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
        let current;
        try {
          current = attempt === 0 ? initial : readRecord(initial.message_id);
          validateReleaseCurrent(current);
        } catch (validationError) {
          rollbackPublishedTransitions(publishedTransitions);
          throw validationError;
        }
        const recalled = isRecalledRecord(current);
        const next = {
          ...current,
          state: recalled ? 'recalled' : 'received',
          recalled_after_dispatch: recalled ? current.recalled_after_dispatch === true : false,
          lease_id: null,
          lease_expires_at: null,
          last_error: error === undefined || error === null ? `dispatch failed at ${nowMs}` : String(error),
          state_version: current.state_version + 1,
        };
        let published;
        try {
          published = publish(current.message_id, scrubEnvelope(next), next.state_version);
        } catch (publishError) {
          rollbackPublishedTransitions(publishedTransitions);
          throw publishError;
        }
        if (!published.ok) {
          if (attempt + 1 < RECALL_CAS_MAX_ATTEMPTS) continue;
          rollbackPublishedTransitions(publishedTransitions);
          throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${current.message_id} lost a CAS race.`, {
            conflict: true,
          });
        }
        publishedTransitions.push({ original: current, revision: published.revision });
        results.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
        break;
      }
    }
    return ids.length === 1 ? results[0] : results;
  }

  /** Lease expiry recovery: in_flight → received or, if recalled-annotated, recalled. */
  function reclaimExpiredLease({ at = undefined, records = undefined } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    const source = Array.isArray(records) ? records : liveRecords();
    for (const parsed of source) {
      if (parsed.state !== 'in_flight') continue;
      if ((parsed.lease_expires_at ?? 0) > nowMs) continue;
      const recalled = isRecalledRecord(parsed);
      const next = {
        ...parsed,
        state: recalled ? 'recalled' : 'received',
        recalled_after_dispatch: recalled ? false : parsed.recalled_after_dispatch === true,
        lease_id: null,
        lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) {
        recovered.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
      } else if (published.entry && isTerminalState(published.entry.state)) {
        selfHealStaleActiveFiles(published);
      }
    }
    return recovered;
  }

  /**
   * The ONE explicit ACK-timeout retry transition (P1-1): dispatched →
   * received. Recalled records are skipped (never resurrected). It does NOT
   * re-claim; the dispatcher's next tick re-claims. The batch_id is
   * re-derived from the exact re-queued membership; `append_of` is preserved
   * only when every requeued member carries the identical non-null object.
   */
  function requeueUnacked(messageIds, { at: _at = undefined } = {}) {
    const currents = [];
    for (const messageId of messageIds) {
      const record = readRecord(messageId);
      if (isRecalledRecord(record)) continue;
      assertTransition(record.state, 'dispatched', 'requeueUnacked');
      currents.push(record);
    }
    if (currents.length === 0) return [];
    const sharedAppendOf = appendMerge ? storedAppendOfForGroup(currents) : null;
    const buckets = new Map();
    for (const record of currents) {
      const bucketKey = batchByRoot ? `${record.chat_id}\u0000${trimmedRootId(record)}` : record.chat_id;
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
      buckets.get(bucketKey).push(record.message_id);
    }
    const results = [];
    for (const current of currents) {
      const root = trimmedRootId(current);
      const bucketKey = batchByRoot ? `${current.chat_id}\u0000${root}` : current.chat_id;
      const members = (buckets.get(bucketKey) ?? []).sort(compareIds);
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
        append_of: sharedAppendOf,
        state_version: current.state_version + 1,
      };
      const published = publish(current.message_id, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${current.message_id} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    }
    return messageIds.length === 1 && results.length === 1 ? results[0] : results;
  }

  function ack(messageIds, { at = undefined } = {}) {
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
      (typeof messageIdOrOptions.messageId === 'string' || typeof messageIdOrOptions.message_id === 'string')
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
    const { messageId, options: opts } = normalizeAckClaimedArgs(messageIdOrOptions, options);
    const { leaseId, at } = opts ?? {};
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot ackClaimed: record ${messageId} was recalled.`);
    }
    if (current.state !== 'in_flight') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot ackClaimed: record is ${current.state}, expected in_flight.`,
      );
    }
    if (!validateLeaseId(leaseId)) {
      throw inboxError('INBOX_LEASE_REQUIRED', `ackClaimed for ${messageId} requires a lease_id.`);
    }
    if (current.lease_id !== leaseId) {
      throw inboxError('INBOX_LEASE_MISMATCH', `ackClaimed for ${messageId} lease_id does not match.`);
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
    return withRecordDefaults({
      ...(published.entry ?? next),
      state_version: published.revision,
    });
  }

  /**
   * Durable recall transition (REQ-V11-002, ADR-V11-003). Bounded CAS retry;
   * repeat events are no-ops with no new revision.
   */
  function markRecalled(
    messageId,
    { at = undefined, recallType = undefined, source = undefined, chatId = undefined, leaseId = undefined } = {},
  ) {
    const nowMs = at ?? clock();
    if (leaseId !== undefined && leaseId !== null) assetLeaseOrThrow(leaseId);
    const recall_type = normalizeRecallType(recallType);
    const recall_source = normalizeRecallSource(source);
    for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
      const current = readRecord(messageId);
      if (typeof chatId === 'string' && chatId.trim() !== '' && current.chat_id !== chatId) {
        return {
          outcome: 'ignored_chat_mismatch',
          message_id: messageId,
          state: current.state,
        };
      }
      if (current.state === 'recalled') {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: current.recalled_after_dispatch === true,
          record: current,
        };
      }
      if (
        current.state === 'in_flight' &&
        current.recalled_at !== null &&
        (leaseId === undefined || leaseId === null)
      ) {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: false,
          record: current,
        };
      }
      if ((current.state === 'acked' || current.state === 'dead_letter') && current.recalled_at !== null) {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: current.recalled_after_dispatch === true,
          record: current,
        };
      }
      let next;
      let outcome;
      if (current.state === 'received') {
        outcome = 'recalled';
        next = {
          ...current,
          state: 'recalled',
          recalled_at: nowMs,
          recall_type,
          recall_source,
          recalled_after_dispatch: false,
          lease_id: null,
          lease_expires_at: null,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'in_flight') {
        if (leaseId !== undefined && leaseId !== null) {
          if (current.lease_id !== leaseId) {
            throw inboxError('INBOX_LEASE_MISMATCH', `markRecalled for ${messageId} lease_id does not match.`);
          }
          const expiresAt = current.lease_expires_at;
          if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
            throw inboxError('INBOX_LEASE_EXPIRED', `markRecalled for ${messageId} lease has expired.`);
          }
          outcome = 'recalled';
          const alreadyAnnotated = current.recalled_at !== null;
          next = {
            ...current,
            state: 'recalled',
            recalled_at: alreadyAnnotated ? current.recalled_at : nowMs,
            recall_type: alreadyAnnotated ? current.recall_type : recall_type,
            recall_source: alreadyAnnotated ? current.recall_source : recall_source,
            recalled_after_dispatch: false,
            lease_id: null,
            lease_expires_at: null,
            state_version: current.state_version + 1,
          };
        } else {
          outcome = 'annotated_in_flight';
          next = {
            ...current,
            recalled_at: nowMs,
            recall_type,
            recall_source,
            recalled_after_dispatch: false,
            state_version: current.state_version + 1,
          };
        }
      } else if (current.state === 'dispatched') {
        outcome = 'recalled';
        next = {
          ...current,
          state: 'recalled',
          recalled_at: nowMs,
          recall_type,
          recall_source,
          recalled_after_dispatch: true,
          lease_id: null,
          lease_expires_at: null,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'acked') {
        outcome = 'annotated_acked';
        next = {
          ...current,
          recalled_at: nowMs,
          recall_type,
          recall_source,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'dead_letter') {
        outcome = 'annotated_dead_letter';
        next = {
          ...current,
          recalled_at: nowMs,
          recall_type,
          recall_source,
          state_version: current.state_version + 1,
        };
      } else {
        throw inboxError('INBOX_CORRUPT', `Record is in an unknown state (${current.state}).`);
      }
      let published;
      try {
        published = publish(messageId, scrubEnvelope(next), next.state_version);
      } catch (error) {
        throw error;
      }
      if (!published.ok) continue;
      const record = withRecordDefaults({
        ...(published.entry ?? next),
        state_version: published.revision,
      });
      return {
        outcome,
        message_id: messageId,
        state: record.state,
        recalled_after_dispatch: record.recalled_after_dispatch === true,
        record,
      };
    }
    return { outcome: 'conflict', message_id: messageId };
  }

  function markDeadLetter(messageIds, { error = undefined, at = undefined } = {}) {
    const nowMs = at ?? clock();
    return transitionMany(messageIds, null, 'markDeadLetter', (current) => {
      if (!DEAD_LETTER_FROM.has(current.state)) {
        throw inboxError('INBOX_INVALID_TRANSITION', `Cannot markDeadLetter: record is ${current.state}.`);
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

  function claimEnrichment(messageId, { at = undefined } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: record ${messageId} was recalled.`);
    }
    if (!ENRICHMENT_STATES.has(current.enrichment)) {
      throw inboxError('INBOX_CORRUPT', `Enrichment state is invalid (${current.enrichment}).`);
    }
    if (current.enrichment === 'done' || current.enrichment === 'failed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: enrichment is ${current.enrichment}.`);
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
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) {
        throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: record ${messageId} was recalled.`);
      }
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment claim for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  function completeEnrichment(messageId, { text = undefined, attachments = undefined, at = undefined } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) return current;
    if (current.enrichment !== 'claimed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot completeEnrichment: enrichment is ${current.enrichment}.`);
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
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) return live;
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
  function failEnrichment(messageId, { error = undefined, at: _at = undefined } = {}) {
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) return current;
    if (current.enrichment !== 'claimed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot failEnrichment: enrichment is ${current.enrichment}.`);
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
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) return live;
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment failure for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  /** Expired enrichment leases return to pending for re-claim. */
  function reclaimExpiredEnrichment({ at = undefined, records = undefined } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    const source = Array.isArray(records) ? records : liveRecords();
    for (const parsed of source) {
      if (parsed.enrichment !== 'claimed') continue;
      if (isRecalledRecord(parsed)) continue;
      if ((parsed.enrichment_lease_expires_at ?? 0) > nowMs) continue;
      const next = {
        ...parsed,
        enrichment: 'pending',
        enrichment_lease_id: null,
        enrichment_lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) {
        recovered.push({ ...(published.entry ?? next), state_version: published.revision });
      } else if (published.entry && isTerminalState(published.entry.state)) {
        selfHealStaleActiveFiles(published);
      }
    }
    return recovered;
  }

  /** PURE read: one record's live state. Never writes. */
  function recordFor(messageId) {
    return readRecord(messageId);
  }

  /** PURE read: single-pass snapshot of all live records. Never writes. */
  function snapshot() {
    return liveRecords();
  }

  /** PURE read: a chat's records, newest first. Never writes. */
  function listByChat(chatId) {
    const out = allHistoryRecords().filter((entry) => entry.chat_id === chatId);
    out.sort(
      (a, b) =>
        b.received_at - a.received_at || b.state_version - a.state_version || b.message_id.localeCompare(a.message_id),
    );
    return out;
  }

  const PENDING_PREVIEW_STATES = new Set(['received', 'in_flight', 'dispatched']);
  const PREVIEW_STATE_RANK = Object.freeze({ in_flight: 0, dispatched: 1, received: 2 });

  function previewRecordOf(entry) {
    const enrichment = ENRICHMENT_STATES.has(entry.enrichment) ? entry.enrichment : 'pending';
    return {
      ...entry,
      append_of: appendMerge ? entry.append_of : null,
      enrichment,
      enrichment_attempts: Number.isInteger(entry.enrichment_attempts) ? entry.enrichment_attempts : 0,
      enrichment_error: entry.enrichment_error ?? null,
      enrichment_lease_expires_at: entry.enrichment_lease_expires_at ?? null,
      claimable: entry.state === 'received' && DISPATCHABLE_ENRICHMENT.has(enrichment) && !isRecalledRecord(entry),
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
  function peekUnacked({ chatId = undefined, limit = undefined } = {}) {
    const effectiveLimit = limit === undefined ? PEEK_UNACKED_DEFAULT_LIMIT : limit;
    if (!Number.isInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > PEEK_UNACKED_MAX_LIMIT) {
      throw new RangeError(`limit must be an integer between 1 and ${PEEK_UNACKED_MAX_LIMIT}.`);
    }
    const allRecords = liveRecords();
    const pending = [];
    const candidateChats = new Set();
    const recordsByChat = new Map();
    for (const entry of allRecords) {
      if (chatId !== undefined && chatId !== null && entry.chat_id !== chatId) continue;
      const chat = entry.chat_id ?? '';
      let chatRecords = recordsByChat.get(chat);
      if (!chatRecords) {
        chatRecords = [];
        recordsByChat.set(chat, chatRecords);
      }
      chatRecords.push(entry);
      if (!PENDING_PREVIEW_STATES.has(entry.state)) continue;
      if (isRecalledRecord(entry)) continue;
      pending.push(entry);
      if (entry.state !== 'received') continue;
      const enrichment = ENRICHMENT_STATES.has(entry.enrichment) ? entry.enrichment : 'pending';
      if (!DISPATCHABLE_ENRICHMENT.has(enrichment)) continue;
      candidateChats.add(chat);
    }
    const candidateByMessage = new Map();
    for (const chat of candidateChats) {
      for (const candidate of buildClaimCandidates(chat, recordsByChat.get(chat) ?? [])) {
        for (const member of candidate.members) {
          candidateByMessage.set(member.message_id, {
            candidate,
            batchId: candidate.batch_id,
          });
        }
      }
    }
    const groups = new Map();
    const addRecord = (key, init, record) => {
      if (!groups.has(key)) groups.set(key, { ...init, records: [] });
      groups.get(key).records.push(record);
    };
    for (const entry of pending) {
      const record = previewRecordOf(entry);
      if (entry.state === 'received') {
        if (record.claimable) {
          const meta = candidateByMessage.get(entry.message_id);
          if (meta) {
            const key = `${entry.chat_id ?? ''}\u0000b\u0000${meta.batchId}`;
            addRecord(
              key,
              {
                chat_id: entry.chat_id ?? '',
                batch_id: meta.batchId,
                previewOnly: false,
                enrichment: null,
                candidate: meta.candidate,
              },
              record,
            );
          } else if (typeof entry.batch_id === 'string' && entry.batch_id !== '') {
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
            const batchId =
              batchByRoot && root !== ''
                ? deriveTopicBatchId(chat, root, [entry.message_id])
                : deriveBatchId(chat, [entry.message_id]);
            const key = `${chat}\u0000b\u0000${batchId}`;
            addRecord(
              key,
              {
                chat_id: chat,
                batch_id: batchId,
                previewOnly: false,
                enrichment: null,
              },
              record,
            );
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
        const batchId = typeof entry.batch_id === 'string' && entry.batch_id !== '' ? entry.batch_id : null;
        const chat = entry.chat_id ?? '';
        const key = batchId !== null ? `${chat}\u0000b\u0000${batchId}` : `${chat}\u0000m\u0000${entry.message_id}`;
        addRecord(key, { chat_id: chat, batch_id: batchId, previewOnly: false, enrichment: null }, record);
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
      const claimable = state === 'received' && records.every((record) => record.claimable === true);
      return {
        batch: {
          chat_id: group.chat_id,
          batch_id: group.batch_id,
          append_of: appendMerge ? normalizeAppendOf(records[0]?.append_of) : null,
          state,
          claimable,
          message_ids: records.map((record) => record.message_id),
          message_count: records.length,
          records,
        },
        previewOnly: group.previewOnly === true,
        enrichment: group.enrichment,
        candidate: claimable ? (group.candidate ?? null) : null,
      };
    };
    const finalized = [...groups.values()].map(finalize);
    const main = finalized
      .filter((item) => !item.previewOnly)
      .sort((left, right) => {
        const chatCompare = String(left.batch.chat_id).localeCompare(String(right.batch.chat_id));
        if (chatCompare !== 0) return chatCompare;
        const stateCompare = PREVIEW_STATE_RANK[left.batch.state] - PREVIEW_STATE_RANK[right.batch.state];
        if (stateCompare !== 0) return stateCompare;
        if (left.batch.state === 'received' && right.batch.state === 'received' && left.candidate && right.candidate) {
          const candidateCompare = compareClaimCandidate(left.candidate, right.candidate);
          if (candidateCompare !== 0) return candidateCompare;
        }
        return String(left.batch.batch_id ?? '').localeCompare(String(right.batch.batch_id ?? ''));
      });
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
  function sweepCursor(chatId, { at = undefined, chatType = undefined } = {}) {
    const file = watermarkPath(chatId);
    if (at === undefined) {
      const parsed = readFileSafe(file);
      return parsed?.create_time ?? 0;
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

  /**
   * Retention GC + orphan `.tmp-*` reclamation + bounded per-record revision
   * pruning (keeps the newest `maxRevisionsPerRecord` validated revisions,
   * never the highest). Whole-group pre-validation fails closed: any corrupt
   * or inconsistent revision skips pruning for that entire group.
   */
  function gc({ at = undefined } = {}) {
    const nowMs = at ?? clock();
    // Single pass per partition: reclaim orphan temps and group revision files by hash.
    const dirEntries = allDirs.map((target) => ({ dir: target, names: readdirSafe(target) }));
    let removed = 0;
    for (const { dir: entryDir, names } of dirEntries) {
      removed += sweepOrphanTemps(entryDir, names, {
        prefixes: [TMP_FILE_PREFIX],
        nowMs,
        maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
        statSync,
        unlinkSync,
      });
    }
    let prunedRevisions = 0;
    const revisionGroups = collectRevisionGroupsFromDirEntries(dirEntries);

    for (const [hash, candidates] of revisionGroups) {
      // Find the highest non-ENOENT revision first.
      let latest = null;
      let latestIndex = -1;
      let highestCorrupt = false;
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const result = readRevisionCandidate(candidate);
        if (result.kind === 'enoent') continue;
        if (result.kind === 'corrupt') {
          highestCorrupt = true;
          break;
        }
        const parsed = result.entry;
        if (
          typeof parsed.message_id !== 'string' ||
          parsed.message_id === '' ||
          sha256Hex(canonicalTuple([parsed.message_id])) !== hash ||
          // Match liveRecords()/status(): allow legacy/versionless records here so
          // expired terminal records without state_version are still reclaimed by
          // retention expiry below (bounded revision pruning still requires strict
          // entry.state_version === latest.revision).
          (parsed.state_version !== undefined && parsed.state_version !== candidate.revision)
        ) {
          highestCorrupt = true;
          break;
        }
        latest = { dir: candidate.dir, name: candidate.name, revision: candidate.revision, hash, entry: parsed };
        latestIndex = index;
        break;
      }
      if (highestCorrupt || !latest) continue;

      // Retention expiry: delete all revisions of expired terminal records directly.
      const entry = latest.entry;
      const expiredAckOrRecall =
        retentionMs > 0 &&
        ((entry.state === 'acked' && nowMs - (entry.acked_at ?? entry.received_at) >= retentionMs) ||
          (entry.state === 'recalled' && nowMs - (entry.recalled_at ?? entry.received_at) >= retentionMs));
      const expiredDeadLetter =
        deadLetterRetentionMs > 0 &&
        entry.state === 'dead_letter' &&
        nowMs - (entry.dead_letter_at ?? entry.received_at) >= deadLetterRetentionMs;
      if (expiredAckOrRecall || expiredDeadLetter) {
        for (const candidate of candidates) {
          if (unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync)) {
            removed += 1;
          }
        }
        continue;
      }

      // --- Bounded revision pruning + stale active/legacy crash cleanup ---
      // Require an explicit, matching state_version before pruning older revisions.
      if (entry.state_version !== latest.revision) continue;
      if (entry.state === 'in_flight' && Number.isFinite(entry.lease_expires_at) && entry.lease_expires_at > nowMs) {
        // Active delivery lease: defer pruning this record group.
        continue;
      }
      if (latest.dir === activeDir && isTerminalState(entry.state)) {
        if (promoteTerminalFileToTerminalDir(latest.name)) {
          latest = { ...latest, dir: terminalDir };
        }
      }
      const latestIsTerminalPartition = latest.dir === terminalDir && isTerminalState(entry.state);
      // Keep the highest revision and the newest `maxRevisionsPerRecord`, while
      // always reclaiming stale active/legacy copies superseded by terminal/.
      const keepFromRev = latest.revision - maxRevisionsPerRecord + 1;
      const shouldPruneCandidate = (candidate) =>
        candidate.revision < keepFromRev ||
        (latestIsTerminalPartition &&
          (candidate.dir === activeDir || candidate.dir === inboxDir) &&
          candidate.revision <= latest.revision);
      if (!candidates.some((candidate, index) => index !== latestIndex && shouldPruneCandidate(candidate))) {
        continue;
      }

      // Pre-validate EVERY remaining revision of the group before deleting anything.
      let groupValid = true;
      const validated = [latest];
      for (let index = latestIndex + 1; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        const result = readRevisionCandidate(candidate);
        if (result.kind === 'enoent') continue; // vanished concurrently
        if (result.kind === 'corrupt') {
          groupValid = false;
          break;
        }
        const parsed = result.entry;
        if (
          typeof parsed.message_id !== 'string' ||
          parsed.message_id === '' ||
          sha256Hex(canonicalTuple([parsed.message_id])) !== hash ||
          parsed.state_version !== candidate.revision
        ) {
          groupValid = false;
          break;
        }
        validated.push({ dir: candidate.dir, name: candidate.name, revision: candidate.revision, hash, entry: parsed });
      }
      if (!groupValid) continue;

      const pruneCandidates = validated
        .filter((candidate) => shouldPruneCandidate(candidate))
        .sort((left, right) => left.revision - right.revision);
      for (const candidate of pruneCandidates) {
        const match = RECORD_RE.exec(candidate.name);
        if (!match) continue;
        if (
          match[1] !== candidate.hash ||
          Number(match[2]) !== candidate.revision ||
          !shouldPruneCandidate(candidate)
        ) {
          continue;
        }
        try {
          unlinkSync(path.join(candidate.dir, candidate.name));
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
      recalled: 0,
      dead_letter: 0,
      corrupt: 0,
      total: 0,
    };
    for (const [hash, candidates] of collectRevisionGroups(allDirs)) {
      const scan = readHighestFromCandidates(candidates);
      if (!scan.corrupt && !scan.entry) continue;
      if (
        scan.corrupt ||
        !scan.entry ||
        typeof scan.entry.message_id !== 'string' ||
        scan.entry.message_id === '' ||
        sha256Hex(canonicalTuple([scan.entry.message_id])) !== hash ||
        (scan.entry.state_version !== undefined && scan.entry.state_version !== scan.revision)
      ) {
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
    markRecalled,
    assertDispatchable,
    listClaimCandidates,
    resolveAppendOf,
    markDeadLetter,
    claimEnrichment,
    completeEnrichment,
    failEnrichment,
    reclaimExpiredEnrichment,
    snapshot,
    recordFor,
    listByChat,
    peekUnacked,
    listChatIds() {
      return [
        ...new Set(
          liveRecords()
            .map((entry) => entry.chat_id)
            .filter(Boolean),
        ),
      ];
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
 * @param {object} [params]
 * @param {ReturnType<typeof createInboundInbox>} [params.inbox]
 * @param {string[]} [params.messageIds]
 * @param {number} [params.now]
 * @param {string} [params.leaseId]
 */
export function ackInboundMessages({
  inbox = undefined,
  messageIds = undefined,
  now = undefined,
  leaseId = undefined,
} = {}) {
  const at = now;
  const buckets = {
    ok: true,
    acked: [],
    already_acked: [],
    received: [],
    in_flight: [],
    dead_letter: [],
    recalled: [],
    unknown: [],
    errors: [],
  };
  const fail = (messageId, code) => {
    buckets.ok = false;
    buckets.errors.push({ message_id: messageId, code });
  };
  const becameRecalled = (messageId) => {
    try {
      return isRecalledRecord(inbox.recordFor(messageId));
    } catch {
      return false;
    }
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
    if (isRecalledRecord(current)) {
      buckets.recalled.push(messageId);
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
        if (becameRecalled(messageId)) {
          buckets.in_flight.pop();
          buckets.recalled.push(messageId);
          continue;
        }
        fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
      }
      continue;
    }
    // dispatched -> acked (existing bridge-path ack transition).
    try {
      inbox.ack([messageId], { at });
      buckets.acked.push(messageId);
    } catch (error) {
      if (becameRecalled(messageId)) {
        buckets.recalled.push(messageId);
        continue;
      }
      fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
    }
  }
  return buckets;
}
