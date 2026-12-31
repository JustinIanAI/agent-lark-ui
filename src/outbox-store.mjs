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

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ASYNC_CONCURRENCY,
  groupRevisionFiles,
  isoMs,
  isoNow,
  mapBoundedAsync,
  publishCasFile,
  publishCasFileAsync,
  readDirSafe,
  readDirSafeAsync,
  readHardenedText,
  readHardenedTextAsync,
  sweepOrphanTemps,
  sweepOrphanTempsAsync,
  unlinkBestEffort,
  unlinkBestEffortAsync,
  writeFileAtomic,
  writeFileAtomicAsync,
} from './internal/cas-fs.mjs';
import { DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS } from './internal/defaults.mjs';
import { isValidOutboundMessageId, isValidSafeId } from './internal/identifiers.mjs';
import { sha256Hex } from './internal/utils.mjs';
import { defaultScrubber } from './secret-scrub.mjs';

export const OUTBOX_STORE_VERSION = 1;
export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_MAX_DEFERS = 16;
export const DEFAULT_LEASE_MS = 120_000;
export const OUTBOX_MAX_ENTRY_BYTES = 256_000;
export const OUTBOX_COMPACT_AFTER_MS = 86_400_000;
export const ORPHAN_TMP_MAX_AGE_MS = 600_000;
export { DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS };

const OUTBOX_ENTRY_RE = /^o-([0-9a-f]{64})-r(\d{6})\.json$/;
const OUTBOX_REV_PREFIX_RE = /^o-([0-9a-f]{64})-r(\d{6})/;
const TMP_FILE_PREFIX = '.tmp-';
const ARCHIVE_SUMMARY_FILE = '.archive-summary.json';
const ARCHIVE_SUMMARY_VERSION = 1;
const STATUS_STATE_KEYS = Object.freeze(['pending', 'in_flight', 'delivered', 'dead_letter', 'compacted', 'corrupt']);

const OUTBOX_STATES = new Set(['pending', 'in_flight', 'delivered', 'dead_letter', 'compacted']);
const TERMINAL_STATES = new Set(['delivered', 'dead_letter', 'compacted']);
const DEFAULT_SYNC_METHOD_SYMBOL = Symbol.for('agent-lark-ui.outbox.defaultSyncMethod');
const COMPACT_ASYNC_BATCH_SIZE = 4;

export class OutboxStoreError extends Error {
  /** @type {string | undefined} */
  code;

  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'OutboxStoreError';
  }
}

export class OutboxStoreConflictError extends OutboxStoreError {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, { cause });
    this.name = 'OutboxStoreConflictError';
    this.code = 'CAS_CONFLICT';
  }
}

function entryFileName(outboxId, revision) {
  const identity = outboxId.startsWith('o-') ? outboxId.slice(2) : outboxId;
  return `o-${identity}-r${String(revision).padStart(6, '0')}.json`;
}

function entryPath(storeDir, outboxId, revision) {
  return path.join(storeDir, entryFileName(outboxId, revision));
}

function canonicalTuple(kind, identity) {
  if (kind === 'webhook') {
    return JSON.stringify(['webhook', String(identity.request_id ?? ''), identity.execution_id ?? null]);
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
    if (!isValidSafeId(requestId)) {
      throw new OutboxStoreError('webhook request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
    }
    if (executionId !== null && !isValidSafeId(String(executionId))) {
      throw new OutboxStoreError(
        'webhook execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric or null.',
      );
    }
    return { request_id: requestId, execution_id: executionId };
  }
  if (kind === 'card_patch') {
    const requestId = String(identity.request_id ?? '');
    const messageId = identity.message_id;
    const targetState = String(identity.target_state ?? '');
    const cardRevision = String(identity.card_revision ?? '');
    if (!isValidSafeId(requestId)) {
      throw new OutboxStoreError('card_patch request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
    }
    if (!isValidOutboundMessageId(messageId)) {
      throw new OutboxStoreError(
        'card_patch message_id must be a non-empty string of at most 256 characters without control characters.',
      );
    }
    if (
      !['processing', 'retry', 'resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled'].includes(
        targetState,
      )
    ) {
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

/**
 * @param {{
 *   filePath?: string | null,
 *   now?: () => string,
 *   scrubber?: ((text: string) => string) | null,
 *   maxAttempts?: number,
 *   maxDefers?: number,
 *   leaseMs?: number,
 *   backoffMs?: (attempt: number) => number,
 *   baseBackoffMs?: number,
 *   maxBackoffMs?: number,
 *   auditLog?: any,
 *   readOnly?: boolean,
 *   tombstoneRetentionMs?: number | null,
 * }} [options]
 */
export function createOutboxStore({
  filePath = null,
  now = () => new Date().toISOString(),
  scrubber = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  maxDefers = DEFAULT_MAX_DEFERS,
  leaseMs = DEFAULT_LEASE_MS,
  backoffMs,
  baseBackoffMs,
  maxBackoffMs,
  auditLog = null,
  readOnly = false,
  tombstoneRetentionMs = DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS,
} = {}) {
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new TypeError('maxAttempts must be a positive integer.');
  }
  if (maxDefers !== undefined && (!Number.isInteger(maxDefers) || maxDefers < 1)) {
    throw new TypeError('maxDefers must be a positive integer.');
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
  if (
    tombstoneRetentionMs !== null &&
    tombstoneRetentionMs !== undefined &&
    (!Number.isFinite(tombstoneRetentionMs) || tombstoneRetentionMs < 0)
  ) {
    throw new TypeError('tombstoneRetentionMs must be a non-negative number.');
  }
  const resolvedPath = filePath ? path.resolve(filePath) : null;
  const storeDir = resolvedPath ? path.join(path.dirname(resolvedPath), `${path.basename(resolvedPath)}.d`) : null;
  const archiveDir = storeDir ? path.join(storeDir, 'archive') : null;
  const archiveSummaryPath = storeDir ? path.join(storeDir, ARCHIVE_SUMMARY_FILE) : null;
  const scrub = typeof scrubber === 'function' ? scrubber : defaultScrubber;
  const clock = now;
  const maxAttemptsResolved = maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const maxDefersResolved = maxDefers ?? DEFAULT_MAX_DEFERS;
  const leaseMsResolved = leaseMs ?? DEFAULT_LEASE_MS;

  function entryDeferCount(entry) {
    return Number.isInteger(entry?.defer_count) && entry.defer_count >= 0 ? entry.defer_count : 0;
  }

  function entryMaxDefers(entry) {
    return Number.isInteger(entry?.max_defers) && entry.max_defers >= 1 ? entry.max_defers : maxDefersResolved;
  }

  function entryWebhookDeliveredAt(entry) {
    return typeof entry?.webhook_delivered_at === 'string' && entry.webhook_delivered_at.trim() !== ''
      ? entry.webhook_delivered_at
      : null;
  }
  const tombstoneRetentionResolved =
    tombstoneRetentionMs === undefined ? DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS : tombstoneRetentionMs;
  const STAT_RACY_WINDOW_MS = 20;
  // Incremental per-outbox_id hot-directory index keyed by (highestRevision, fileCount).
  // Validated against fs.statSync(storeDir) with a coarse-timestamp racy-clean guard
  // so concurrent external writes within the same millisecond always invalidate.
  const hotIndex = new Map();
  const nonTerminalIds = new Set();
  const hotFileMap = new Map();
  const hotById = new Map();
  let hotCachedStat = null;
  let hotSnapshotRacy = true;
  let hotIndexDirty = true;
  let hotMutationVersion = 0;
  let inFlightHotSync = null;
  let storeDirEnsured = false;
  let archiveDirEnsured = false;
  const inFlightClaimIds = new Set();
  const inFlightClaimRequestIds = new Set();
  // Stat-validated filename index for archived tombstones in <storeDir>/archive/.
  let archiveIndex = new Map();
  let archiveCachedStat = null;
  let archiveSnapshotRacy = true;
  let archiveIndexDirty = true;

  function setHotIndexRecord(outboxId, record) {
    hotIndex.set(outboxId, record);
    if (record.entry && !record.corrupt && !TERMINAL_STATES.has(record.entry.state)) {
      nonTerminalIds.add(outboxId);
    } else {
      nonTerminalIds.delete(outboxId);
    }
  }

  function deleteHotIndexRecord(outboxId) {
    hotIndex.delete(outboxId);
    nonTerminalIds.delete(outboxId);
  }

  // Worker-style backoff configuration: base * 2^(attempts-1), capped.
  const baseBackoffResolved = baseBackoffMs ?? 1000;
  const maxBackoffResolved = maxBackoffMs ?? 60_000;
  const backoffFn =
    typeof backoffMs === 'function'
      ? backoffMs
      : typeof backoffMs === 'number'
        ? () => backoffMs
        : (attempts) => Math.min(maxBackoffResolved, baseBackoffResolved * 2 ** Math.max(0, attempts - 1));

  function auditEvent(kind, data) {
    if (!auditLog) return;
    const hasAsync = typeof auditLog.recordAsync === 'function';
    const hasSync = typeof auditLog.record === 'function';
    if (!hasAsync && !hasSync) return;
    const payload = {
      event: kind,
      event_ts: clock(),
      // B5/R2: outbox audit events always carry the real request_id at
      // top level (identity first, then payload, then extra) — never null.
      request_id:
        data?.identity?.request_id ?? data?.request_id ?? data?.extra?.request_id ?? data?.data?.request_id ?? null,
      data: {
        outbox_id: data?.outbox_id ?? null,
        kind: data?.kind ?? null,
        state: data?.state ?? null,
        ...(data?.extra ?? {}),
      },
    };
    if (hasAsync) {
      try {
        Promise.resolve(auditLog.recordAsync(payload)).catch(() => {
          // audit is best-effort; never break queue operations
        });
      } catch {
        // audit is best-effort; never break queue operations
      }
      return;
    }
    try {
      auditLog.record(payload);
    } catch {
      // audit is best-effort; never break queue operations
    }
  }

  function readDirNames(dir = storeDir) {
    return (
      readDirSafe(dir, {
        emptyValue: null,
        onError: (error) => new OutboxStoreError(`Unable to read outbox directory (${dir}).`, { cause: error }),
      }) ?? []
    );
  }

  async function readDirNamesAsync(dir = storeDir) {
    return (
      (await readDirSafeAsync(dir, {
        emptyValue: null,
        onError: (error) => new OutboxStoreError(`Unable to read outbox directory (${dir}).`, { cause: error }),
      })) ?? []
    );
  }

  function statDirSafe(dir) {
    try {
      return fs.statSync(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new OutboxStoreError(`Unable to stat outbox directory (${dir}).`, { cause: error });
    }
  }

  async function statDirSafeAsync(dir) {
    try {
      return await fsPromises.stat(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new OutboxStoreError(`Unable to stat outbox directory (${dir}).`, { cause: error });
    }
  }

  function snapshotStat(stat) {
    return {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
    };
  }

  function emptyStatusCounts() {
    return {
      pending: 0,
      in_flight: 0,
      delivered: 0,
      dead_letter: 0,
      compacted: 0,
      corrupt: 0,
    };
  }

  function upsertArchiveIndexItem(outboxId, revision) {
    const name = entryFileName(outboxId, revision);
    const existing = archiveIndex.get(outboxId);
    if (!existing) {
      archiveIndex.set(outboxId, [{ name, revision }]);
      return;
    }
    if (existing.some((item) => item.name === name && item.revision === revision)) {
      return;
    }
    existing.push({ name, revision });
    existing.sort((a, b) => a.revision - b.revision);
  }

  function parseArchiveSummary(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.summary_version !== ARCHIVE_SUMMARY_VERSION) return null;
    const rawCounts = parsed.counts;
    if (!rawCounts || typeof rawCounts !== 'object' || Array.isArray(rawCounts)) return null;
    const normalizedCounts = emptyStatusCounts();
    let sum = 0;
    for (const key of STATUS_STATE_KEYS) {
      const value = rawCounts[key];
      if (!Number.isSafeInteger(value) || value < 0) return null;
      normalizedCounts[key] = value;
      sum += value;
    }
    if (!Number.isSafeInteger(parsed.total_entries) || parsed.total_entries !== sum) return null;
    const stat = parsed.archive_stat;
    if (
      !stat ||
      typeof stat !== 'object' ||
      Array.isArray(stat) ||
      typeof stat.mtimeMs !== 'number' ||
      !Number.isFinite(stat.mtimeMs) ||
      typeof stat.ctimeMs !== 'number' ||
      !Number.isFinite(stat.ctimeMs) ||
      typeof stat.ino !== 'number' ||
      !Number.isFinite(stat.ino) ||
      typeof stat.size !== 'number' ||
      !Number.isFinite(stat.size)
    ) {
      return null;
    }
    return {
      summary_version: ARCHIVE_SUMMARY_VERSION,
      counts: normalizedCounts,
      total_entries: sum,
      archive_stat: {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
      },
    };
  }

  function readArchiveSummary() {
    if (!archiveSummaryPath) return null;
    const read = readText(archiveSummaryPath);
    if (read.quarantined || read.text === null) return null;
    return parseArchiveSummary(read.text);
  }

  async function readArchiveSummaryAsync() {
    if (!archiveSummaryPath) return null;
    const read = await readTextAsync(archiveSummaryPath);
    if (read.quarantined || read.text === null) return null;
    return parseArchiveSummary(read.text);
  }

  function buildArchiveSummaryPayload(summaryCounts, archiveStat) {
    const counts = emptyStatusCounts();
    let totalEntries = 0;
    for (const key of STATUS_STATE_KEYS) {
      const value = summaryCounts[key] ?? 0;
      counts[key] = value;
      totalEntries += value;
    }
    return JSON.stringify({
      summary_version: ARCHIVE_SUMMARY_VERSION,
      counts,
      total_entries: totalEntries,
      archive_stat: snapshotStat(archiveStat),
      updated_at: isoNow(clock()),
    });
  }

  function writeArchiveSummary(summaryCounts, archiveStat) {
    if (!archiveSummaryPath || readOnly || !archiveStat) return;
    writeFileAtomic(archiveSummaryPath, buildArchiveSummaryPayload(summaryCounts, archiveStat), {
      mode: 0o600,
      encoding: 'utf8',
    });
  }

  async function writeArchiveSummaryAsync(summaryCounts, archiveStat) {
    if (!archiveSummaryPath || readOnly || !archiveStat) return;
    await writeFileAtomicAsync(archiveSummaryPath, buildArchiveSummaryPayload(summaryCounts, archiveStat), {
      mode: 0o600,
      encoding: 'utf8',
    });
  }

  function statMatches(a, b) {
    return (
      a !== null &&
      b !== null &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs &&
      a.ino === b.ino &&
      a.size === b.size
    );
  }

  function isRacyStat(stat, realNowMs) {
    return realNowMs - stat.mtimeMs <= STAT_RACY_WINDOW_MS || realNowMs - stat.ctimeMs <= STAT_RACY_WINDOW_MS;
  }

  function groupEntries(names, pattern = OUTBOX_ENTRY_RE, opts = undefined) {
    return groupRevisionFiles(names, pattern, {
      keyFn: (match) => `o-${match[1]}`,
      ...opts,
    });
  }

  function readText(file) {
    return readHardenedText(file, { maxBytes: OUTBOX_MAX_ENTRY_BYTES });
  }

  function readTextAsync(file) {
    return readHardenedTextAsync(file, { maxBytes: OUTBOX_MAX_ENTRY_BYTES });
  }

  function readLatestEntryInDir(dir, items) {
    const file = path.join(dir, items[items.length - 1].name);
    const read = readText(file);
    if (read.quarantined || read.text === null) return null;
    try {
      return parseEnvelope(read.text, file);
    } catch {
      return null;
    }
  }

  function readLatestEntry(items) {
    return readLatestEntryInDir(storeDir, items);
  }

  async function readLatestEntryInDirAsync(dir, items) {
    const file = path.join(dir, items[items.length - 1].name);
    const read = await readTextAsync(file);
    if (read.quarantined || read.text === null) return null;
    try {
      return parseEnvelope(read.text, file);
    } catch {
      return null;
    }
  }

  function readLatestEntryAsync(items) {
    return readLatestEntryInDirAsync(storeDir, items);
  }

  function syncHotIndex({ withNames = false } = {}) {
    if (!storeDir) return { index: hotIndex, names: [] };
    const stat = statDirSafe(storeDir);
    if (!stat) {
      hotIndex.clear();
      nonTerminalIds.clear();
      hotFileMap.clear();
      hotById.clear();
      hotCachedStat = null;
      hotSnapshotRacy = true;
      hotIndexDirty = false;
      return { index: hotIndex, names: [] };
    }
    const realNowMs = Date.now();
    if (!withNames && !hotIndexDirty && !hotSnapshotRacy && statMatches(stat, hotCachedStat)) {
      return { index: hotIndex, names: null };
    }
    const names = readDirNames(storeDir);
    const currentSet = new Set(names);
    const dirtyIds = new Set();
    for (const name of names) {
      if (hotFileMap.has(name)) continue;
      const match = OUTBOX_ENTRY_RE.exec(name);
      if (!match) continue;
      const outboxId = `o-${match[1]}`;
      const revision = Number(match[2]);
      if (!Number.isInteger(revision) || revision < 1) continue;
      hotFileMap.set(name, { outboxId, revision });
      let files = hotById.get(outboxId);
      if (!files) {
        files = new Set();
        hotById.set(outboxId, files);
      }
      files.add(name);
      dirtyIds.add(outboxId);
    }
    for (const [name, info] of hotFileMap.entries()) {
      if (currentSet.has(name)) continue;
      hotFileMap.delete(name);
      const files = hotById.get(info.outboxId);
      if (files) {
        files.delete(name);
        if (files.size === 0) {
          hotById.delete(info.outboxId);
          deleteHotIndexRecord(info.outboxId);
          dirtyIds.delete(info.outboxId);
        } else {
          dirtyIds.add(info.outboxId);
        }
      }
    }
    for (const outboxId of dirtyIds) {
      const files = hotById.get(outboxId);
      if (!files || files.size === 0) {
        deleteHotIndexRecord(outboxId);
        continue;
      }
      let highestRev = 0;
      let highestName = null;
      for (const name of files) {
        const rev = hotFileMap.get(name)?.revision ?? 0;
        if (rev > highestRev) {
          highestRev = rev;
          highestName = name;
        }
      }
      const fileCount = files.size;
      const cached = hotIndex.get(outboxId);
      if (cached && cached.highestRevision === highestRev && cached.fileCount === fileCount) {
        continue;
      }
      const entry = highestName ? readLatestEntry([{ name: highestName, revision: highestRev }]) : null;
      setHotIndexRecord(outboxId, {
        highestRevision: highestRev,
        fileCount,
        entry,
        corrupt: entry === null,
      });
    }
    hotCachedStat = {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
    };
    hotSnapshotRacy = isRacyStat(stat, realNowMs);
    hotIndexDirty = false;
    return { index: hotIndex, names };
  }

  async function syncHotIndexAsync({ withNames = false } = {}) {
    if (!storeDir) return { index: hotIndex, names: [] };
    if (!withNames && inFlightHotSync && inFlightHotSync.version === hotMutationVersion) {
      return inFlightHotSync.promise;
    }
    const versionBefore = hotMutationVersion;
    const run = (async () => {
      const stat = await statDirSafeAsync(storeDir);
      if (!stat) {
        if (hotMutationVersion === versionBefore) {
          hotIndex.clear();
          nonTerminalIds.clear();
          hotFileMap.clear();
          hotById.clear();
          hotCachedStat = null;
          hotSnapshotRacy = true;
          hotIndexDirty = false;
          storeDirEnsured = false;
        }
        return { index: hotIndex, names: [] };
      }
      storeDirEnsured = true;
      const realNowMs = Date.now();
      if (
        !withNames &&
        !hotIndexDirty &&
        !hotSnapshotRacy &&
        hotMutationVersion === versionBefore &&
        statMatches(stat, hotCachedStat)
      ) {
        return { index: hotIndex, names: null };
      }
      const names = await readDirNamesAsync(storeDir);
      const currentSet = new Set(names);
      const dirtyIds = new Set();
      for (const name of names) {
        if (hotFileMap.has(name)) continue;
        const match = OUTBOX_ENTRY_RE.exec(name);
        if (!match) continue;
        const outboxId = `o-${match[1]}`;
        const revision = Number(match[2]);
        if (!Number.isInteger(revision) || revision < 1) continue;
        hotFileMap.set(name, { outboxId, revision });
        let files = hotById.get(outboxId);
        if (!files) {
          files = new Set();
          hotById.set(outboxId, files);
        }
        files.add(name);
        dirtyIds.add(outboxId);
      }
      if (hotMutationVersion === versionBefore) {
        for (const [name, info] of hotFileMap.entries()) {
          if (currentSet.has(name)) continue;
          hotFileMap.delete(name);
          const files = hotById.get(info.outboxId);
          if (files) {
            files.delete(name);
            if (files.size === 0) {
              hotById.delete(info.outboxId);
              deleteHotIndexRecord(info.outboxId);
              dirtyIds.delete(info.outboxId);
            } else {
              dirtyIds.add(info.outboxId);
            }
          }
        }
      }
      const toRead = [];
      for (const outboxId of dirtyIds) {
        const files = hotById.get(outboxId);
        if (!files || files.size === 0) {
          deleteHotIndexRecord(outboxId);
          continue;
        }
        let highestRev = 0;
        let highestName = null;
        for (const name of files) {
          const rev = hotFileMap.get(name)?.revision ?? 0;
          if (rev > highestRev) {
            highestRev = rev;
            highestName = name;
          }
        }
        const fileCount = files.size;
        const cached = hotIndex.get(outboxId);
        if (
          cached &&
          (cached.highestRevision > highestRev ||
            (cached.highestRevision === highestRev && cached.fileCount === fileCount))
        ) {
          continue;
        }
        toRead.push({ outboxId, highestRev, highestName, fileCount });
      }
      if (toRead.length > 0) {
        const readResults = await mapBoundedAsync(
          toRead,
          async (item) => {
            const entry = item.highestName
              ? await readLatestEntryAsync([{ name: item.highestName, revision: item.highestRev }])
              : null;
            return { ...item, entry };
          },
          { concurrency: DEFAULT_ASYNC_CONCURRENCY, yieldBetweenBatches: false },
        );
        for (const item of readResults) {
          const cached = hotIndex.get(item.outboxId);
          if (cached && cached.highestRevision > item.highestRev) {
            continue;
          }
          setHotIndexRecord(item.outboxId, {
            highestRevision: item.highestRev,
            fileCount: item.fileCount,
            entry: item.entry,
            corrupt: item.entry === null,
          });
        }
      }
      if (hotMutationVersion === versionBefore) {
        hotCachedStat = {
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          ino: stat.ino,
          size: stat.size,
        };
        hotSnapshotRacy = isRacyStat(stat, realNowMs);
        hotIndexDirty = false;
      }
      return { index: hotIndex, names };
    })();
    if (!withNames) {
      const token = { version: versionBefore, promise: run };
      inFlightHotSync = token;
      try {
        return await run;
      } finally {
        if (inFlightHotSync === token) {
          inFlightHotSync = null;
        }
      }
    }
    return run;
  }

  function syncArchiveIndex() {
    if (!archiveDir) return archiveIndex;
    const stat = statDirSafe(archiveDir);
    if (!stat) {
      archiveIndex.clear();
      archiveCachedStat = null;
      archiveSnapshotRacy = true;
      archiveIndexDirty = true;
      return archiveIndex;
    }
    const realNowMs = Date.now();
    if (!archiveIndexDirty && !archiveSnapshotRacy && statMatches(stat, archiveCachedStat)) {
      return archiveIndex;
    }
    const names = readDirNames(archiveDir);
    archiveIndex = groupEntries(names, OUTBOX_REV_PREFIX_RE);
    archiveCachedStat = {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      size: stat.size,
    };
    archiveSnapshotRacy = isRacyStat(stat, realNowMs);
    archiveIndexDirty = false;
    return archiveIndex;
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

  function readRevisionsInDir(dir, outboxId, preGroupedItems = null) {
    if (!dir) return { entries: [], corruptCount: 0, fileCount: 0 };
    const matched =
      preGroupedItems ??
      groupEntries(
        readDirNames(dir).filter((name) => name.startsWith(`${outboxId}-r`)),
        OUTBOX_REV_PREFIX_RE,
        { filterKey: (key) => key === outboxId },
      ).get(outboxId) ??
      [];
    const entries = [];
    let corruptCount = 0;
    for (const item of matched) {
      const file = path.join(dir, item.name);
      const read = readText(file);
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
    return { entries, corruptCount, fileCount: matched.length };
  }

  /**
   * Re-scan all revision files for one outbox_id, sorted oldest to newest.
   * Pure and deterministic: corrupt files count per scan and are never
   * masked by older valid revisions (fail-closed on the highest raw
   * revision).
   */
  function readRevisions(outboxId, preGroupedItems = null) {
    return readRevisionsInDir(storeDir, outboxId, preGroupedItems);
  }

  function probePathExists(filePath) {
    try {
      fs.lstatSync(filePath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      return true;
    }
  }

  function highestRevisionFull(outboxId) {
    const scan = readRevisions(outboxId);
    if (scan.corruptCount > 0) {
      // Corrupt revision present: fail closed — the entry is corrupt, the
      // newest readable revision must not be reported as live state.
      return { revision: 0, entry: null, corrupt: true, fileCount: scan.fileCount };
    }
    const entry = scan.entries.length ? scan.entries[scan.entries.length - 1] : null;
    return entry
      ? { revision: entry.revision, entry, corrupt: false, fileCount: scan.fileCount }
      : { revision: 0, entry: null, corrupt: false, fileCount: 0 };
  }

  async function probePathExistsAsync(filePath) {
    try {
      await fsPromises.lstat(filePath);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      return true;
    }
  }

  function highestRevision(outboxId, { forceScan = false } = {}) {
    if (!storeDir) return { revision: 0, entry: null, corrupt: false, fileCount: 0 };
    if (!forceScan) {
      const record = hotIndex.get(outboxId);
      if (record && !record.corrupt && Number.isInteger(record.highestRevision) && record.highestRevision >= 1) {
        const rev = record.highestRevision;
        const currentFile = entryPath(storeDir, outboxId, rev);
        const read = readText(currentFile);
        if (!read.quarantined && read.text !== null) {
          let parsed = null;
          try {
            parsed = parseEnvelope(read.text, currentFile);
          } catch {
            parsed = null;
          }
          if (
            parsed &&
            parsed.revision === rev &&
            parsed.outbox_id === outboxId &&
            !probePathExists(entryPath(storeDir, outboxId, rev + 1))
          ) {
            return {
              revision: parsed.revision,
              entry: parsed,
              corrupt: false,
              fileCount: record.fileCount,
            };
          }
        }
        // Fallback: rN missing (ENOENT / externally compacted), quarantined/corrupt,
        // or r(N+1) exists on disk (external revision advance).
        hotIndexDirty = true;
      }
    }
    const full = highestRevisionFull(outboxId);
    if (full.corrupt) {
      setHotIndexRecord(outboxId, {
        highestRevision: full.revision,
        fileCount: full.fileCount,
        entry: null,
        corrupt: true,
      });
    } else if (full.entry) {
      setHotIndexRecord(outboxId, {
        highestRevision: full.entry.revision,
        fileCount: full.fileCount,
        entry: full.entry,
        corrupt: false,
      });
    } else {
      deleteHotIndexRecord(outboxId);
    }
    return full;
  }

  async function readRevisionsInDirAsync(dir, outboxId, preGroupedItems = null) {
    if (!dir) return { entries: [], corruptCount: 0, fileCount: 0 };
    const matched =
      preGroupedItems ??
      groupEntries(
        (await readDirNamesAsync(dir)).filter((name) => name.startsWith(`${outboxId}-r`)),
        OUTBOX_REV_PREFIX_RE,
        { filterKey: (key) => key === outboxId },
      ).get(outboxId) ??
      [];
    const reads = await Promise.all(
      matched.map(async (item) => {
        const file = path.join(dir, item.name);
        const read = await readTextAsync(file);
        return { file, read };
      }),
    );
    const entries = [];
    let corruptCount = 0;
    for (const { file, read } of reads) {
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
    return { entries, corruptCount, fileCount: matched.length };
  }

  function readRevisionsAsync(outboxId, preGroupedItems = null) {
    return readRevisionsInDirAsync(storeDir, outboxId, preGroupedItems);
  }

  async function highestRevisionFullAsync(outboxId) {
    const scan = await readRevisionsAsync(outboxId);
    if (scan.corruptCount > 0) {
      return { revision: 0, entry: null, corrupt: true, fileCount: scan.fileCount };
    }
    const entry = scan.entries.length ? scan.entries[scan.entries.length - 1] : null;
    return entry
      ? { revision: entry.revision, entry, corrupt: false, fileCount: scan.fileCount }
      : { revision: 0, entry: null, corrupt: false, fileCount: 0 };
  }

  async function highestRevisionAsync(outboxId, { forceScan = false } = {}) {
    if (!storeDir) return { revision: 0, entry: null, corrupt: false, fileCount: 0 };
    if (!forceScan) {
      const record = hotIndex.get(outboxId);
      if (record && !record.corrupt && Number.isInteger(record.highestRevision) && record.highestRevision >= 1) {
        const rev = record.highestRevision;
        const currentFile = entryPath(storeDir, outboxId, rev);
        const read = await readTextAsync(currentFile);
        if (!read.quarantined && read.text !== null) {
          let parsed = null;
          try {
            parsed = parseEnvelope(read.text, currentFile);
          } catch {
            parsed = null;
          }
          if (
            parsed &&
            parsed.revision === rev &&
            parsed.outbox_id === outboxId &&
            !(await probePathExistsAsync(entryPath(storeDir, outboxId, rev + 1)))
          ) {
            return {
              revision: parsed.revision,
              entry: parsed,
              corrupt: false,
              fileCount: record.fileCount,
            };
          }
        }
        // Fallback: rN missing (ENOENT / externally compacted), quarantined/corrupt,
        // or r(N+1) exists on disk (external revision advance).
        hotIndexDirty = true;
      }
    }
    const versionBefore = hotMutationVersion;
    const full = await highestRevisionFullAsync(outboxId);
    const cached = hotIndex.get(outboxId);
    if (full.corrupt) {
      setHotIndexRecord(outboxId, {
        highestRevision: full.revision,
        fileCount: full.fileCount,
        entry: null,
        corrupt: true,
      });
    } else if (full.entry) {
      if (!cached || cached.corrupt || cached.highestRevision <= full.entry.revision) {
        setHotIndexRecord(outboxId, {
          highestRevision: full.entry.revision,
          fileCount: full.fileCount,
          entry: full.entry,
          corrupt: false,
        });
      }
    } else if (hotMutationVersion === versionBefore) {
      deleteHotIndexRecord(outboxId);
    }
    return full;
  }

  function highestArchiveRevision(outboxId) {
    if (!archiveDir) return { revision: 0, entry: null, corrupt: false };
    const items = syncArchiveIndex().get(outboxId);
    if (!items || items.length === 0) {
      return { revision: 0, entry: null, corrupt: false };
    }
    const scan = readRevisionsInDir(archiveDir, outboxId, items);
    if (scan.corruptCount > 0) {
      return { revision: 0, entry: null, corrupt: true };
    }
    const entry = scan.entries.length ? scan.entries[scan.entries.length - 1] : null;
    return entry ? { revision: entry.revision, entry, corrupt: false } : { revision: 0, entry: null, corrupt: false };
  }

  /**
   * wx temp + fsync + linkSync CAS publish. Returns conflict on EEXIST.
   * fsync failures are NOT swallowed: an unwritten temp must never link.
   */
  function publish(nextRevision, envelope) {
    if (!storeDir || readOnly) {
      return { ok: true, revision: nextRevision };
    }
    const target = entryPath(storeDir, envelope.outbox_id, nextRevision);
    const published = publishCasFile({
      dir: storeDir,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: target,
      payload: envelope,
      fsync: true,
      onError: (error) => new OutboxStoreError(`Unable to publish outbox revision (${target}).`, { cause: error }),
    });
    if (!published.ok) {
      hotIndexDirty = true;
      return { ok: false, conflict: true };
    }
    hotMutationVersion += 1;
    storeDirEnsured = true;
    const outboxId = envelope.outbox_id;
    const name = entryFileName(outboxId, nextRevision);
    if (probePathExists(entryPath(storeDir, outboxId, nextRevision + 1))) {
      hotIndexDirty = true;
      const state = highestRevisionFull(outboxId);
      if (state.corrupt) {
        setHotIndexRecord(outboxId, {
          highestRevision: state.revision,
          fileCount: state.fileCount,
          entry: null,
          corrupt: true,
        });
        return { ok: true, revision: nextRevision };
      }
      if (state.entry) {
        setHotIndexRecord(outboxId, {
          highestRevision: state.entry.revision,
          fileCount: state.fileCount,
          entry: state.entry,
          corrupt: false,
        });
        return { ok: true, revision: nextRevision, entry: state.entry };
      }
      return { ok: true, revision: nextRevision };
    }
    hotFileMap.set(name, { outboxId, revision: nextRevision });
    let files = hotById.get(outboxId);
    if (!files) {
      files = new Set();
      hotById.set(outboxId, files);
    }
    files.add(name);
    setHotIndexRecord(outboxId, {
      highestRevision: nextRevision,
      fileCount: files.size,
      entry: envelope,
      corrupt: false,
    });
    const stat = statDirSafe(storeDir);
    if (stat) {
      hotCachedStat = {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
      };
      hotSnapshotRacy = isRacyStat(stat, Date.now());
    }
    return { ok: true, revision: nextRevision, entry: envelope };
  }

  /**
   * Async wx temp + fh.sync() + link CAS publish. Returns conflict on EEXIST.
   * fsync failures are NOT swallowed: an unwritten temp must never link.
   */
  async function publishAsync(nextRevision, envelope) {
    if (!storeDir || readOnly) {
      return { ok: true, revision: nextRevision };
    }
    const target = entryPath(storeDir, envelope.outbox_id, nextRevision);
    let published;
    try {
      published = await publishCasFileAsync({
        dir: storeDir,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: !storeDirEnsured,
        targetPath: target,
        payload: envelope,
        fsync: true,
        onError: (error) => new OutboxStoreError(`Unable to publish outbox revision (${target}).`, { cause: error }),
      });
      storeDirEnsured = true;
    } catch (error) {
      if (storeDirEnsured && error?.cause?.code === 'ENOENT') {
        storeDirEnsured = false;
        published = await publishCasFileAsync({
          dir: storeDir,
          tmpPrefix: TMP_FILE_PREFIX,
          ensureDir: true,
          targetPath: target,
          payload: envelope,
          fsync: true,
          onError: (err) => new OutboxStoreError(`Unable to publish outbox revision (${target}).`, { cause: err }),
        });
        storeDirEnsured = true;
      } else {
        throw error;
      }
    }
    if (!published.ok) {
      hotIndexDirty = true;
      return { ok: false, conflict: true };
    }
    hotMutationVersion += 1;
    const outboxId = envelope.outbox_id;
    const name = entryFileName(outboxId, nextRevision);
    if (await probePathExistsAsync(entryPath(storeDir, outboxId, nextRevision + 1))) {
      hotIndexDirty = true;
      const state = await highestRevisionFullAsync(outboxId);
      if (state.corrupt) {
        setHotIndexRecord(outboxId, {
          highestRevision: state.revision,
          fileCount: state.fileCount,
          entry: null,
          corrupt: true,
        });
        return { ok: true, revision: nextRevision };
      }
      if (state.entry) {
        const cached = hotIndex.get(outboxId);
        if (!cached || cached.corrupt || cached.highestRevision <= state.entry.revision) {
          setHotIndexRecord(outboxId, {
            highestRevision: state.entry.revision,
            fileCount: state.fileCount,
            entry: state.entry,
            corrupt: false,
          });
        }
        return { ok: true, revision: nextRevision, entry: state.entry };
      }
      return { ok: true, revision: nextRevision };
    }
    hotFileMap.set(name, { outboxId, revision: nextRevision });
    let files = hotById.get(outboxId);
    if (!files) {
      files = new Set();
      hotById.set(outboxId, files);
    }
    files.add(name);
    const cached = hotIndex.get(outboxId);
    if (!cached || cached.corrupt || cached.highestRevision <= nextRevision) {
      setHotIndexRecord(outboxId, {
        highestRevision: nextRevision,
        fileCount: files.size,
        entry: envelope,
        corrupt: false,
      });
    }
    const stat = await statDirSafeAsync(storeDir);
    if (stat) {
      hotCachedStat = {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        size: stat.size,
      };
      hotSnapshotRacy = isRacyStat(stat, Date.now());
    }
    return { ok: true, revision: nextRevision, entry: envelope };
  }

  /**
   * @param {string} outboxId
   * @param {string} kind
   * @param {string} state
   * @param {any} [fields]
   */
  function buildEnvelope(
    outboxId,
    kind,
    state,
    {
      attempts = 0,
      maxAttempts: bound = maxAttemptsResolved,
      deferCount = 0,
      maxDefers: deferBound = maxDefersResolved,
      webhookDeliveredAt = null,
      leaseId = null,
      generation = 0,
      nextAttemptAt = null,
      leaseExpiresAt = null,
      payload = {},
      error = null,
      nowMs = undefined,
      createdAt = null,
      identity = null,
    } = {},
  ) {
    const stamp = isoNow(nowMs !== undefined && nowMs !== null ? nowMs : clock === undefined ? undefined : clock());
    return {
      store_version: OUTBOX_STORE_VERSION,
      revision: 0,
      outbox_id: outboxId,
      kind,
      state,
      attempts,
      max_attempts: bound,
      defer_count: deferCount,
      max_defers: deferBound,
      webhook_delivered_at:
        typeof webhookDeliveredAt === 'string' && webhookDeliveredAt.trim() !== '' ? webhookDeliveredAt : null,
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

  /**
   * @param {string} kind
   * @param {any} identity
   * @param {{ replacePending?: boolean, reconcileDelivered?: boolean, webhookDeliveredAt?: string | null }} [opts]
   */
  function enqueueUnique(kind, identity, opts = {}) {
    const valid = validateIdentity(kind, identity);
    const tuple = canonicalTuple(kind, valid);
    const outboxId = `o-${sha256Hex(tuple)}`;
    const replacePending = opts?.replacePending === true;
    const requestedWebhookDeliveredAt =
      kind === 'webhook' && typeof opts?.webhookDeliveredAt === 'string' && opts.webhookDeliveredAt.trim() !== ''
        ? opts.webhookDeliveredAt
        : null;
    const reconcileDelivered =
      opts?.reconcileDelivered === true && kind === 'webhook' && requestedWebhookDeliveredAt !== null;
    // Custom per-entry maxAttempts/maxDefers (from identity or payload) overrides store default.
    const entryMaxAttempts =
      Number.isInteger(identity?.maxAttempts) && identity.maxAttempts >= 1
        ? identity.maxAttempts
        : Number.isInteger(identity?.payload?.maxAttempts) && identity.payload.maxAttempts >= 1
          ? identity.payload.maxAttempts
          : undefined;
    const entryMaxDefersOpt =
      Number.isInteger(identity?.maxDefers) && identity.maxDefers >= 1
        ? identity.maxDefers
        : Number.isInteger(identity?.payload?.maxDefers) && identity.payload.maxDefers >= 1
          ? identity.payload.maxDefers
          : undefined;
    const existing = highestRevision(outboxId);
    let fellThroughFromCompact = false;
    if (existing.entry) {
      if ((replacePending && kind === 'webhook' && existing.entry.state === 'pending') || reconcileDelivered) {
        let current = existing;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (attempt > 0) {
            current = highestRevision(outboxId, { forceScan: true });
          }
          if (!current.entry) {
            if (!current.corrupt && reconcileDelivered) {
              fellThroughFromCompact = true;
              break;
            }
            return { ...existing.entry, outbox_id: outboxId, already_enqueued: true };
          }
          if (current.corrupt) {
            return { ...(current.entry ?? existing.entry), outbox_id: outboxId, already_enqueued: true };
          }
          if (!reconcileDelivered && current.entry.state !== 'pending') {
            return { ...current.entry, outbox_id: outboxId, already_enqueued: true };
          }
          const nextGeneration =
            current.entry.state === 'pending' ? current.entry.generation : current.entry.generation + 1;
          const nextWebhookDeliveredAt = requestedWebhookDeliveredAt ?? entryWebhookDeliveredAt(current.entry);
          const replacement = buildEnvelope(outboxId, kind, 'pending', {
            attempts: 0,
            maxAttempts: entryMaxAttempts ?? current.entry.max_attempts,
            deferCount: 0,
            maxDefers: entryMaxDefersOpt ?? entryMaxDefers(current.entry),
            webhookDeliveredAt: nextWebhookDeliveredAt,
            leaseId: null,
            generation: nextGeneration,
            nextAttemptAt: isoNow(clock()),
            leaseExpiresAt: null,
            error: null,
            identity: valid,
            payload: identity?.payload ?? {},
            createdAt: current.entry.created_at,
          });
          replacement.revision = current.entry.revision + 1;
          const published = publish(replacement.revision, replacement);
          if (published.ok) {
            return {
              ...(published.entry ?? replacement),
              outbox_id: outboxId,
              already_enqueued: true,
              replaced: true,
            };
          }
        }
        if (!fellThroughFromCompact) {
          const fresh = highestRevision(outboxId, { forceScan: true });
          return { ...(fresh.entry ?? existing.entry), outbox_id: outboxId, already_enqueued: true };
        }
      } else {
        return { ...existing.entry, outbox_id: outboxId, already_enqueued: true };
      }
    }
    if (!existing.corrupt) {
      const archived = highestArchiveRevision(outboxId);
      if (archived.corrupt) {
        throw new OutboxStoreError(`Archived outbox entry is corrupt (${outboxId}); refusing to re-enqueue.`);
      }
      if (archived.entry) {
        if (reconcileDelivered) {
          const reactivated = buildEnvelope(outboxId, kind, 'pending', {
            attempts: 0,
            maxAttempts: entryMaxAttempts ?? archived.entry.max_attempts,
            deferCount: 0,
            maxDefers: entryMaxDefersOpt ?? entryMaxDefers(archived.entry),
            webhookDeliveredAt: requestedWebhookDeliveredAt,
            leaseId: null,
            generation: archived.entry.generation + 1,
            nextAttemptAt: isoNow(clock()),
            leaseExpiresAt: null,
            error: null,
            identity: valid,
            payload: identity?.payload ?? {},
            createdAt: archived.entry.created_at,
          });
          reactivated.revision = archived.entry.revision + 1;
          const published = publish(reactivated.revision, reactivated);
          if (published.ok) {
            return {
              ...(published.entry ?? reactivated),
              outbox_id: outboxId,
              already_enqueued: true,
              replaced: true,
            };
          }
          const fresh = highestRevision(outboxId, { forceScan: true });
          if (fresh.entry) {
            return { ...fresh.entry, outbox_id: outboxId, already_enqueued: true };
          }
        }
        return { ...archived.entry, outbox_id: outboxId, already_enqueued: true };
      }
    }
    const envelope = buildEnvelope(outboxId, kind, 'pending', {
      attempts: 0,
      maxAttempts: entryMaxAttempts,
      deferCount: 0,
      maxDefers: entryMaxDefersOpt,
      webhookDeliveredAt: requestedWebhookDeliveredAt,
      nextAttemptAt: isoNow(clock()),
      // B5: persist the delivery identity verbatim so enqueued entries
      // carry (request_id, message_id, target_state, card_revision).
      identity: valid,
      payload: identity?.payload ?? {},
    });
    envelope.revision = 1;
    const published = publish(1, envelope);
    if (!published.ok) {
      const current = highestRevision(outboxId, { forceScan: true });
      if (current.entry) return { ...current.entry, outbox_id: outboxId, already_enqueued: true };
      throw new OutboxStoreConflictError(`Outbox entry ${outboxId} was concurrently published.`);
    }
    auditEvent('outbox_enqueued', {
      outbox_id: outboxId,
      kind,
      state: 'pending',
      extra: { request_id: valid.request_id },
    });
    return { ...(published.entry ?? envelope), outbox_id: outboxId, revision: 1, already_enqueued: false };
  }

  function claimNext(nowValue, opts = {}) {
    const claimLeaseMs = opts?.leaseMs !== undefined ? opts.leaseMs : leaseMsResolved;
    if (!Number.isFinite(claimLeaseMs) || claimLeaseMs <= 0) {
      throw new TypeError('leaseMs must be a positive number.');
    }
    const excludeRequestIds = opts?.excludeRequestIds;
    if (excludeRequestIds !== undefined && excludeRequestIds !== null && !(excludeRequestIds instanceof Set)) {
      throw new TypeError('excludeRequestIds must be a Set.');
    }
    const stats = opts?.stats && typeof opts.stats === 'object' ? opts.stats : null;
    if (!storeDir) {
      if (stats) stats.skippedFuture = 0;
      return null;
    }
    const nowMs = isoMs(nowValue, Date.now());
    function collectClaimable(wasSynced) {
      const claimable = [];
      let skippedFuture = 0;
      for (const outboxId of [...nonTerminalIds]) {
        const record = hotIndex.get(outboxId);
        let entry = record?.entry;
        if (!entry || record.corrupt) continue;
        if (TERMINAL_STATES.has(entry.state)) continue;
        if (entry.state !== 'pending') continue;
        if (!wasSynced && probePathExists(entryPath(storeDir, outboxId, entry.revision + 1))) {
          const fresh = highestRevision(outboxId, { forceScan: true });
          if (!fresh.entry || fresh.corrupt) continue;
          entry = fresh.entry;
          if (TERMINAL_STATES.has(entry.state)) continue;
          if (entry.state !== 'pending') continue;
        }
        if (isoMs(entry.next_attempt_at, 0) > nowMs) {
          skippedFuture += 1;
          continue;
        }
        const requestId = entry.identity?.request_id ?? entry.payload?.request_id ?? null;
        if (
          excludeRequestIds &&
          excludeRequestIds.size > 0 &&
          typeof requestId === 'string' &&
          requestId !== '' &&
          excludeRequestIds.has(requestId)
        ) {
          continue;
        }
        // B-02 lock: bound enforcement BEFORE claiming. An entry that has
        // already exhausted its attempts or deferrals is dead-lettered directly;
        // the return value is null (never the dead_letter entry as work).
        const deferCount = entryDeferCount(entry);
        const maxDefersBound = entryMaxDefers(entry);
        const webhookDeliveredAt = entryWebhookDeliveredAt(entry);
        if (entry.attempts >= entry.max_attempts || deferCount >= maxDefersBound) {
          const deadReason =
            deferCount >= maxDefersBound ? 'max_defers_exceeded_before_claim' : 'max_attempts_exceeded_before_claim';
          const dead = buildEnvelope(outboxId, entry.kind, 'dead_letter', {
            attempts: entry.attempts,
            maxAttempts: entry.max_attempts,
            deferCount,
            maxDefers: maxDefersBound,
            webhookDeliveredAt,
            error: deadReason,
            payload: entry.payload,
            identity: entry.identity,
            nowMs,
            createdAt: entry.created_at,
          });
          dead.revision = entry.revision + 1;
          const published = publish(dead.revision, dead);
          if (!published.ok) continue;
          if (stats) stats.deadLettered = (stats.deadLettered ?? 0) + 1;
          auditEvent('outbox_dead_letter', {
            outbox_id: outboxId,
            kind: entry.kind,
            state: 'dead_letter',
            request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null,
          });
          continue;
        }
        claimable.push({ entry, outboxId, revision: entry.revision });
      }
      return { claimable, skippedFuture };
    }
    let synced = false;
    const dirStat = statDirSafe(storeDir);
    if (hotIndexDirty || !dirStat || !statMatches(dirStat, hotCachedStat)) {
      syncHotIndex();
      synced = true;
    }
    let { claimable, skippedFuture } = collectClaimable(synced);
    if (claimable.length === 0 && !synced) {
      const { names } = syncHotIndex();
      if (names !== null) {
        ({ claimable, skippedFuture } = collectClaimable(true));
      }
    }
    if (claimable.length === 0) {
      if (stats) stats.skippedFuture = skippedFuture;
      return null;
    }
    claimable.sort((a, b) => a.entry.next_attempt_at.localeCompare(b.entry.next_attempt_at));
    const winner = claimable[0];
    const next = buildEnvelope(winner.outboxId, winner.entry.kind, 'in_flight', {
      attempts: winner.entry.attempts + 1,
      maxAttempts: winner.entry.max_attempts,
      deferCount: entryDeferCount(winner.entry),
      maxDefers: entryMaxDefers(winner.entry),
      webhookDeliveredAt: entryWebhookDeliveredAt(winner.entry),
      leaseId: randomUUID(),
      generation: winner.entry.generation + 1,
      nextAttemptAt: winner.entry.next_attempt_at,
      leaseExpiresAt: new Date(nowMs + claimLeaseMs).toISOString(),
      payload: winner.entry.payload,
      identity: winner.entry.identity,
      nowMs,
      createdAt: winner.entry.created_at,
    });
    next.revision = winner.revision + 1;
    const published = publish(next.revision, next);
    if (!published.ok) {
      if (stats) stats.skippedFuture = skippedFuture;
      return null;
    }
    return published.entry ?? next;
  }

  async function claimNextAsync(nowValue, opts = {}) {
    const claimLeaseMs = opts?.leaseMs !== undefined ? opts.leaseMs : leaseMsResolved;
    if (!Number.isFinite(claimLeaseMs) || claimLeaseMs <= 0) {
      throw new TypeError('leaseMs must be a positive number.');
    }
    const excludeRequestIds = opts?.excludeRequestIds;
    if (excludeRequestIds !== undefined && excludeRequestIds !== null && !(excludeRequestIds instanceof Set)) {
      throw new TypeError('excludeRequestIds must be a Set.');
    }
    const stats = opts?.stats && typeof opts.stats === 'object' ? opts.stats : null;
    if (!storeDir) {
      if (stats) stats.skippedFuture = 0;
      return null;
    }
    const nowMs = isoMs(nowValue, Date.now());
    async function collectClaimableAsync(wasSynced) {
      const claimable = [];
      let skippedFuture = 0;
      for (const outboxId of [...nonTerminalIds]) {
        const record = hotIndex.get(outboxId);
        let entry = record?.entry;
        if (!entry || record.corrupt) continue;
        if (TERMINAL_STATES.has(entry.state)) continue;
        if (entry.state !== 'pending') continue;
        if (inFlightClaimIds.has(outboxId)) {
          continue;
        }
        if (!wasSynced && (await probePathExistsAsync(entryPath(storeDir, outboxId, entry.revision + 1)))) {
          const fresh = await highestRevisionAsync(outboxId, { forceScan: true });
          if (!fresh.entry || fresh.corrupt) continue;
          entry = fresh.entry;
          if (TERMINAL_STATES.has(entry.state)) continue;
          if (entry.state !== 'pending') continue;
        }
        if (isoMs(entry.next_attempt_at, 0) > nowMs) {
          skippedFuture += 1;
          continue;
        }
        if (inFlightClaimIds.has(outboxId)) {
          continue;
        }
        const requestId = entry.identity?.request_id ?? entry.payload?.request_id ?? null;
        const hasRequestId = typeof requestId === 'string' && requestId !== '';
        if (
          excludeRequestIds &&
          hasRequestId &&
          (excludeRequestIds.has(requestId) || inFlightClaimRequestIds.has(requestId))
        ) {
          continue;
        }
        // B-02: bound enforcement BEFORE claiming. An entry that has
        // already exhausted its attempts or deferrals is dead-lettered directly;
        // the return value is null (never the dead_letter entry as work).
        const deferCount = entryDeferCount(entry);
        const maxDefersBound = entryMaxDefers(entry);
        const webhookDeliveredAt = entryWebhookDeliveredAt(entry);
        if (entry.attempts >= entry.max_attempts || deferCount >= maxDefersBound) {
          inFlightClaimIds.add(outboxId);
          let published;
          try {
            const deadReason =
              deferCount >= maxDefersBound ? 'max_defers_exceeded_before_claim' : 'max_attempts_exceeded_before_claim';
            const dead = buildEnvelope(outboxId, entry.kind, 'dead_letter', {
              attempts: entry.attempts,
              maxAttempts: entry.max_attempts,
              deferCount,
              maxDefers: maxDefersBound,
              webhookDeliveredAt,
              error: deadReason,
              payload: entry.payload,
              identity: entry.identity,
              nowMs,
              createdAt: entry.created_at,
            });
            dead.revision = entry.revision + 1;
            published = await publishAsync(dead.revision, dead);
          } finally {
            inFlightClaimIds.delete(outboxId);
          }
          if (!published.ok) continue;
          if (stats) stats.deadLettered = (stats.deadLettered ?? 0) + 1;
          auditEvent('outbox_dead_letter', {
            outbox_id: outboxId,
            kind: entry.kind,
            state: 'dead_letter',
            request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null,
          });
          continue;
        }
        claimable.push({ entry, outboxId, revision: entry.revision, requestId: hasRequestId ? requestId : null });
      }
      return { claimable, skippedFuture };
    }
    let synced = false;
    const dirStat = await statDirSafeAsync(storeDir);
    if (hotIndexDirty || !dirStat || !statMatches(dirStat, hotCachedStat)) {
      await syncHotIndexAsync();
      synced = true;
    }
    let { claimable, skippedFuture } = await collectClaimableAsync(synced);
    if (claimable.length === 0 && !synced) {
      const { names } = await syncHotIndexAsync();
      if (names !== null) {
        ({ claimable, skippedFuture } = await collectClaimableAsync(true));
      }
    }
    if (claimable.length === 0) {
      if (stats) stats.skippedFuture = skippedFuture;
      return null;
    }
    claimable.sort((a, b) => a.entry.next_attempt_at.localeCompare(b.entry.next_attempt_at));
    for (const winner of claimable) {
      if (inFlightClaimIds.has(winner.outboxId)) continue;
      if (
        excludeRequestIds &&
        winner.requestId !== null &&
        (excludeRequestIds.has(winner.requestId) || inFlightClaimRequestIds.has(winner.requestId))
      ) {
        continue;
      }
      const latestRecord = hotIndex.get(winner.outboxId);
      if (
        latestRecord &&
        (latestRecord.corrupt ||
          !latestRecord.entry ||
          latestRecord.entry.state !== 'pending' ||
          latestRecord.highestRevision > winner.revision)
      ) {
        continue;
      }
      inFlightClaimIds.add(winner.outboxId);
      if (winner.requestId !== null) {
        inFlightClaimRequestIds.add(winner.requestId);
      }
      let published;
      const next = buildEnvelope(winner.outboxId, winner.entry.kind, 'in_flight', {
        attempts: winner.entry.attempts + 1,
        maxAttempts: winner.entry.max_attempts,
        deferCount: entryDeferCount(winner.entry),
        maxDefers: entryMaxDefers(winner.entry),
        webhookDeliveredAt: entryWebhookDeliveredAt(winner.entry),
        leaseId: randomUUID(),
        generation: winner.entry.generation + 1,
        nextAttemptAt: winner.entry.next_attempt_at,
        leaseExpiresAt: new Date(nowMs + claimLeaseMs).toISOString(),
        payload: winner.entry.payload,
        identity: winner.entry.identity,
        nowMs,
        createdAt: winner.entry.created_at,
      });
      next.revision = winner.revision + 1;
      try {
        published = await publishAsync(next.revision, next);
      } finally {
        inFlightClaimIds.delete(winner.outboxId);
        if (winner.requestId !== null) {
          inFlightClaimRequestIds.delete(winner.requestId);
        }
      }
      if (published.ok) {
        return published.entry ?? next;
      }
    }
    if (stats) stats.skippedFuture = skippedFuture;
    return null;
  }

  /**
   * @param {string} outboxId
   * @param {string} leaseId
   * @param {{ generation?: number, now?: any, maxAttempts?: number }} [options]
   * @param {(entry: any, effectiveMaxAttempts: number) => any} [build]
   */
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
      const error = new OutboxStoreError(`Outbox entry ${outboxId} is ${entry.state}, not in_flight.`);
      error.code = 'ALREADY_TERMINAL';
      throw error;
    }
    if (entry.lease_id !== leaseId) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: stale lease.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    if (generation !== undefined && generation !== null && entry.generation !== generation) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: generation mismatch.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    // Lease expiry fence: an expired lease can never complete.
    if (isoMs(entry.lease_expires_at, NaN) <= isoMs(nowValue ?? clock(), Date.now())) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: lease expired.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    const next = build(entry, effectiveMaxAttempts);
    next.revision = entry.revision + 1;
    const published = publish(next.revision, next);
    if (!published.ok) {
      // CAS conflict: re-read and fail closed — never return a silent success.
      const fresh = highestRevision(outboxId, { forceScan: true });
      if (!fresh.entry) {
        const error = new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
        error.code = 'CAS_CONFLICT';
        throw error;
      }
      if (fresh.entry.state !== entry.state || fresh.entry.lease_id !== leaseId) {
        const error =
          fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId
            ? new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: stale lease.`)
            : new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
        error.code =
          fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId ? 'STALE_LEASE' : 'CAS_CONFLICT';
        throw error;
      }
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
      error.code = 'CAS_CONFLICT';
      throw error;
    }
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
    return published.entry ?? next;
  }

  /**
   * @param {string} outboxId
   * @param {string} leaseId
   * @param {{ generation?: number, now?: any, maxAttempts?: number }} [options]
   * @param {(entry: any, effectiveMaxAttempts: number) => any} [build]
   */
  async function fencedMarkAsync(outboxId, leaseId, { generation, now: nowValue, maxAttempts } = {}, build) {
    const current = await highestRevisionAsync(outboxId);
    const entry = current.entry;
    if (!entry) {
      throw new OutboxStoreError(`Outbox entry not found: ${outboxId}`, { cause: null });
    }
    const effectiveMaxAttempts =
      Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts < entry.max_attempts
        ? maxAttempts
        : entry.max_attempts;
    if (entry.state !== 'in_flight') {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} is ${entry.state}, not in_flight.`);
      error.code = 'ALREADY_TERMINAL';
      throw error;
    }
    if (entry.lease_id !== leaseId) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: stale lease.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    if (generation !== undefined && generation !== null && entry.generation !== generation) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: generation mismatch.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    if (isoMs(entry.lease_expires_at, NaN) <= isoMs(nowValue ?? clock(), Date.now())) {
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: lease expired.`);
      error.code = 'STALE_LEASE';
      throw error;
    }
    const next = build(entry, effectiveMaxAttempts);
    next.revision = entry.revision + 1;
    const published = await publishAsync(next.revision, next);
    if (!published.ok) {
      const fresh = await highestRevisionAsync(outboxId, { forceScan: true });
      if (!fresh.entry) {
        const error = new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
        error.code = 'CAS_CONFLICT';
        throw error;
      }
      if (fresh.entry.state !== entry.state || fresh.entry.lease_id !== leaseId) {
        const error =
          fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId
            ? new OutboxStoreError(`Outbox entry ${outboxId} completion rejected: stale lease.`)
            : new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
        error.code =
          fresh.entry.state === 'in_flight' && fresh.entry.lease_id !== leaseId ? 'STALE_LEASE' : 'CAS_CONFLICT';
        throw error;
      }
      const error = new OutboxStoreError(`Outbox entry ${outboxId} completion lost a CAS race.`);
      error.code = 'CAS_CONFLICT';
      throw error;
    }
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
    return published.entry ?? next;
  }

  function buildDeliveredEnvelope(outboxId, entry, effectiveMaxAttempts, opts) {
    return buildEnvelope(outboxId, entry.kind, 'delivered', {
      attempts: entry.attempts,
      maxAttempts: effectiveMaxAttempts,
      deferCount: entryDeferCount(entry),
      maxDefers: entryMaxDefers(entry),
      webhookDeliveredAt: entryWebhookDeliveredAt(entry),
      leaseId: null,
      generation: entry.generation,
      payload: entry.payload,
      identity: entry.identity,
      nowMs: isoMs(opts.now ?? entry.updated_at, Date.now()),
      createdAt: entry.created_at,
    });
  }

  function buildFailedEnvelope(outboxId, entry, effectiveMaxAttempts, error, opts) {
    const errorText = error === undefined || error === null ? null : String(error);
    const failNowMs = isoMs(opts.now ?? clock(), Date.now());
    const deferCount = entryDeferCount(entry);
    const maxDefersBound = entryMaxDefers(entry);
    const existingWebhookDeliveredAt = entryWebhookDeliveredAt(entry);
    const webhookDeliveredAt =
      typeof opts?.webhookDeliveredAt === 'string' && opts.webhookDeliveredAt.trim() !== ''
        ? opts.webhookDeliveredAt
        : existingWebhookDeliveredAt;
    if (entry.attempts >= effectiveMaxAttempts) {
      return buildEnvelope(outboxId, entry.kind, 'dead_letter', {
        attempts: entry.attempts,
        maxAttempts: effectiveMaxAttempts,
        deferCount,
        maxDefers: maxDefersBound,
        webhookDeliveredAt,
        error: errorText,
        payload: entry.payload,
        identity: entry.identity,
        nowMs: failNowMs,
        createdAt: entry.created_at,
      });
    }
    const rawBackoff =
      opts.backoffMs !== undefined
        ? typeof opts.backoffMs === 'function'
          ? opts.backoffMs(entry.attempts)
          : opts.backoffMs
        : opts.baseBackoffMs !== undefined || opts.maxBackoffMs !== undefined
          ? Math.min(
              opts.maxBackoffMs ?? maxBackoffResolved,
              (opts.baseBackoffMs ?? baseBackoffResolved) * 2 ** Math.max(0, entry.attempts - 1),
            )
          : backoffFn(entry.attempts);
    if (!Number.isFinite(rawBackoff) || rawBackoff < 0) {
      throw new TypeError('backoffMs must resolve to a non-negative number.');
    }
    const backoff = rawBackoff;
    return buildEnvelope(outboxId, entry.kind, 'pending', {
      attempts: entry.attempts,
      maxAttempts: entry.max_attempts,
      deferCount,
      maxDefers: maxDefersBound,
      webhookDeliveredAt,
      nextAttemptAt: new Date(failNowMs + backoff).toISOString(),
      error: errorText,
      payload: entry.payload,
      identity: entry.identity,
      nowMs: failNowMs,
      createdAt: entry.created_at,
    });
  }

  function buildDeferEnvelope(outboxId, entry, opts) {
    const deferNowMs = isoMs(opts.now ?? clock(), Date.now());
    const rawDelay =
      opts.delayMs !== undefined
        ? opts.delayMs
        : opts.baseBackoffMs !== undefined
          ? opts.baseBackoffMs
          : baseBackoffResolved;
    if (!Number.isFinite(rawDelay) || rawDelay < 0) {
      throw new TypeError('delayMs must resolve to a non-negative number.');
    }
    const reasonText = opts.reason === undefined || opts.reason === null ? null : String(opts.reason);
    const currentMaxDefers = entryMaxDefers(entry);
    const effectiveMaxDefers =
      Number.isInteger(opts.maxDefers) && opts.maxDefers >= 1 && opts.maxDefers < currentMaxDefers
        ? opts.maxDefers
        : currentMaxDefers;
    const nextDeferCount = entryDeferCount(entry) + 1;
    const existingWebhookDeliveredAt = entryWebhookDeliveredAt(entry);
    const nextWebhookDeliveredAt =
      typeof opts.webhookDeliveredAt === 'string' && opts.webhookDeliveredAt.trim() !== ''
        ? opts.webhookDeliveredAt
        : existingWebhookDeliveredAt;

    if (nextDeferCount >= effectiveMaxDefers) {
      return buildEnvelope(outboxId, entry.kind, 'dead_letter', {
        attempts: Math.max(0, entry.attempts - 1),
        maxAttempts: entry.max_attempts,
        deferCount: nextDeferCount,
        maxDefers: effectiveMaxDefers,
        webhookDeliveredAt: nextWebhookDeliveredAt,
        leaseId: null,
        generation: entry.generation,
        nextAttemptAt: null,
        leaseExpiresAt: null,
        error: reasonText ?? 'max_defers_exceeded',
        payload: entry.payload,
        identity: entry.identity,
        nowMs: deferNowMs,
        createdAt: entry.created_at,
      });
    }

    return buildEnvelope(outboxId, entry.kind, 'pending', {
      attempts: Math.max(0, entry.attempts - 1),
      maxAttempts: entry.max_attempts,
      deferCount: nextDeferCount,
      maxDefers: currentMaxDefers,
      webhookDeliveredAt: nextWebhookDeliveredAt,
      leaseId: null,
      generation: entry.generation,
      nextAttemptAt: new Date(deferNowMs + rawDelay).toISOString(),
      leaseExpiresAt: null,
      error: reasonText,
      payload: entry.payload,
      identity: entry.identity,
      nowMs: deferNowMs,
      createdAt: entry.created_at,
    });
  }

  function markDelivered(outboxId, leaseId, opts = {}) {
    return fencedMark(outboxId, leaseId, opts, (entry, effectiveMaxAttempts) =>
      buildDeliveredEnvelope(outboxId, entry, effectiveMaxAttempts, opts),
    );
  }

  function markDeliveredAsync(outboxId, leaseId, opts = {}) {
    return fencedMarkAsync(outboxId, leaseId, opts, (entry, effectiveMaxAttempts) =>
      buildDeliveredEnvelope(outboxId, entry, effectiveMaxAttempts, opts),
    );
  }

  function markFailed(outboxId, leaseId, error, opts = {}) {
    return fencedMark(outboxId, leaseId, opts, (entry, effectiveMaxAttempts) =>
      buildFailedEnvelope(outboxId, entry, effectiveMaxAttempts, error, opts),
    );
  }

  function markFailedAsync(outboxId, leaseId, error, opts = {}) {
    return fencedMarkAsync(outboxId, leaseId, opts, (entry, effectiveMaxAttempts) =>
      buildFailedEnvelope(outboxId, entry, effectiveMaxAttempts, error, opts),
    );
  }

  /**
   * Bounded deferral transition: returns an `in_flight` entry to `pending`
   * with `attempts` restored to its pre-claim count while incrementing
   * `defer_count`, persisting any post-2xx `webhook_delivered_at` checkpoint,
   * and transitioning to `dead_letter` once `defer_count >= effectiveMaxDefers`.
   * @param {string} outboxId
   * @param {string} leaseId
   * @param {{
   *   generation?: number,
   *   now?: any,
   *   delayMs?: number,
   *   baseBackoffMs?: number,
   *   reason?: string | null,
   *   maxDefers?: number,
   *   webhookDeliveredAt?: string | null,
   * }} [opts]
   */
  function defer(outboxId, leaseId, opts = {}) {
    return fencedMark(outboxId, leaseId, opts, (entry) => buildDeferEnvelope(outboxId, entry, opts));
  }

  /**
   * Async variant of `defer`.
   * @param {string} outboxId
   * @param {string} leaseId
   * @param {{
   *   generation?: number,
   *   now?: any,
   *   delayMs?: number,
   *   baseBackoffMs?: number,
   *   reason?: string | null,
   *   maxDefers?: number,
   *   webhookDeliveredAt?: string | null,
   * }} [opts]
   */
  function deferAsync(outboxId, leaseId, opts = {}) {
    return fencedMarkAsync(outboxId, leaseId, opts, (entry) => buildDeferEnvelope(outboxId, entry, opts));
  }

  function buildExpiredLeaseEnvelope(outboxId, entry, nowMs) {
    const deferCount = entryDeferCount(entry);
    const maxDefersBound = entryMaxDefers(entry);
    const webhookDeliveredAt = entryWebhookDeliveredAt(entry);
    if (entry.attempts >= entry.max_attempts || deferCount >= maxDefersBound) {
      // B-02 lock: expired lease at the bound dead-letters directly.
      const deadReason =
        deferCount >= maxDefersBound ? 'max_defers_exceeded_after_crash' : 'max_attempts_exceeded_after_crash';
      const dead = buildEnvelope(outboxId, entry.kind, 'dead_letter', {
        attempts: entry.attempts,
        maxAttempts: entry.max_attempts,
        deferCount,
        maxDefers: maxDefersBound,
        webhookDeliveredAt,
        error: deadReason,
        payload: entry.payload,
        identity: entry.identity,
        nowMs,
        createdAt: entry.created_at,
      });
      dead.revision = entry.revision + 1;
      return { next: dead, isDeadLetter: true };
    }
    const next = buildEnvelope(outboxId, entry.kind, 'pending', {
      attempts: entry.attempts,
      maxAttempts: entry.max_attempts,
      deferCount,
      maxDefers: maxDefersBound,
      webhookDeliveredAt,
      generation: entry.generation,
      nextAttemptAt: entry.next_attempt_at,
      payload: entry.payload,
      identity: entry.identity,
      nowMs,
      createdAt: entry.created_at,
    });
    next.revision = entry.revision + 1;
    return { next, isDeadLetter: false };
  }

  function reclaimExpiredLease(outboxId, nowValue) {
    const current = highestRevision(outboxId);
    const entry = current.entry;
    if (!entry) {
      throw new OutboxStoreError(`Outbox entry not found: ${outboxId}`);
    }
    if (entry.state !== 'in_flight') return entry;
    const nowMs = isoMs(nowValue, Date.now());
    if (isoMs(entry.lease_expires_at, NaN) > nowMs) return entry;
    const { next, isDeadLetter } = buildExpiredLeaseEnvelope(outboxId, entry, nowMs);
    const published = publish(next.revision, next);
    if (!published.ok) {
      const fresh = highestRevision(outboxId, { forceScan: true });
      return fresh.entry ?? entry;
    }
    if (isDeadLetter) {
      auditEvent('outbox_dead_letter', {
        outbox_id: outboxId,
        kind: entry.kind,
        state: 'dead_letter',
        request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null,
      });
    }
    return published.entry ?? next;
  }

  function recover(nowValue) {
    if (!storeDir || readOnly) return { recovered: 0, dead_lettered: 0 };
    const nowMs = isoMs(nowValue, Date.now());
    const { index, names } = syncHotIndex({ withNames: true });
    sweepOrphanTemps(storeDir, names, {
      prefixes: [TMP_FILE_PREFIX],
      nowMs,
      maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
    });
    let recovered = 0;
    let deadLettered = 0;
    for (const outboxId of [...nonTerminalIds]) {
      const record = index.get(outboxId);
      const entry = record?.entry;
      if (!entry || record.corrupt) continue;
      if (TERMINAL_STATES.has(entry.state)) continue;
      if (entry.state !== 'in_flight') continue;
      if (isoMs(entry.lease_expires_at, NaN) <= nowMs) {
        const { next, isDeadLetter } = buildExpiredLeaseEnvelope(outboxId, entry, nowMs);
        const published = publish(next.revision, next);
        if (!published.ok) continue;
        if (isDeadLetter) {
          auditEvent('outbox_dead_letter', {
            outbox_id: outboxId,
            kind: entry.kind,
            state: 'dead_letter',
            request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null,
          });
          deadLettered += 1;
        } else {
          recovered += 1;
        }
      }
    }
    return { recovered, dead_lettered: deadLettered };
  }

  /**
   * Async non-blocking variant of `recover`. Uses `syncHotIndexAsync`,
   * `sweepOrphanTempsAsync`, `publishAsync`, and `inFlightClaimIds` guards
   * with `AbortSignal` support.
   * @param {any} [nowValue]
   * @param {{ signal?: AbortSignal }} [opts]
   */
  async function recoverAsync(nowValue, opts = {}) {
    const signal = opts?.signal;
    if (!storeDir || readOnly) return { recovered: 0, dead_lettered: 0 };
    if (signal?.aborted) return { recovered: 0, dead_lettered: 0, cancelled: true };
    const nowMs = isoMs(nowValue, Date.now());
    const { index, names } = await syncHotIndexAsync({ withNames: true });
    if (signal?.aborted) return { recovered: 0, dead_lettered: 0, cancelled: true };
    await sweepOrphanTempsAsync(storeDir, names, {
      prefixes: [TMP_FILE_PREFIX],
      nowMs,
      maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
    });
    if (signal?.aborted) return { recovered: 0, dead_lettered: 0, cancelled: true };
    let recovered = 0;
    let deadLettered = 0;
    let cancelled = false;
    for (const outboxId of [...nonTerminalIds]) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      if (inFlightClaimIds.has(outboxId)) continue;
      const record = index.get(outboxId);
      const entry = record?.entry;
      if (!entry || record.corrupt) continue;
      if (TERMINAL_STATES.has(entry.state)) continue;
      if (entry.state !== 'in_flight') continue;
      if (isoMs(entry.lease_expires_at, NaN) > nowMs) continue;
      const { next, isDeadLetter } = buildExpiredLeaseEnvelope(outboxId, entry, nowMs);
      if (inFlightClaimIds.has(outboxId)) continue;
      inFlightClaimIds.add(outboxId);
      let published;
      try {
        published = await publishAsync(next.revision, next);
      } finally {
        inFlightClaimIds.delete(outboxId);
      }
      if (!published.ok) continue;
      if (isDeadLetter) {
        auditEvent('outbox_dead_letter', {
          outbox_id: outboxId,
          kind: entry.kind,
          state: 'dead_letter',
          request_id: entry.identity?.request_id ?? entry.payload?.request_id ?? null,
        });
        deadLettered += 1;
      } else {
        recovered += 1;
      }
    }
    return cancelled
      ? { recovered, dead_lettered: deadLettered, cancelled: true }
      : { recovered, dead_lettered: deadLettered };
  }

  function archiveTombstone(outboxId, revision, envelope) {
    const archiveTarget = entryPath(archiveDir, outboxId, revision);
    const archived = publishCasFile({
      dir: archiveDir,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: archiveTarget,
      payload: envelope,
      fsync: true,
      onError: (error) =>
        new OutboxStoreError(`Unable to archive outbox tombstone (${archiveTarget}).`, { cause: error }),
    });
    if (archived.ok || archived.conflict) {
      archiveDirEnsured = true;
      upsertArchiveIndexItem(outboxId, revision);
      if (!archiveIndexDirty) {
        const stat = statDirSafe(archiveDir);
        if (stat) {
          archiveCachedStat = snapshotStat(stat);
          archiveSnapshotRacy = false;
        }
      }
      return { ok: true, created: archived.ok === true, conflict: archived.conflict === true };
    }
    return { ok: false, created: false, conflict: false };
  }

  async function archiveTombstoneAsync(outboxId, revision, envelope) {
    const archiveTarget = entryPath(archiveDir, outboxId, revision);
    let archived;
    try {
      archived = await publishCasFileAsync({
        dir: archiveDir,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: !archiveDirEnsured,
        targetPath: archiveTarget,
        payload: envelope,
        fsync: true,
        onError: (error) =>
          new OutboxStoreError(`Unable to archive outbox tombstone (${archiveTarget}).`, { cause: error }),
      });
      archiveDirEnsured = true;
    } catch (error) {
      if (archiveDirEnsured && error?.cause?.code === 'ENOENT') {
        archiveDirEnsured = false;
        archived = await publishCasFileAsync({
          dir: archiveDir,
          tmpPrefix: TMP_FILE_PREFIX,
          ensureDir: true,
          targetPath: archiveTarget,
          payload: envelope,
          fsync: true,
          onError: (err) =>
            new OutboxStoreError(`Unable to archive outbox tombstone (${archiveTarget}).`, { cause: err }),
        });
        archiveDirEnsured = true;
      } else {
        throw error;
      }
    }
    if (archived.ok || archived.conflict) {
      upsertArchiveIndexItem(outboxId, revision);
      if (!archiveIndexDirty) {
        const stat = await statDirSafeAsync(archiveDir);
        if (stat) {
          archiveCachedStat = snapshotStat(stat);
          archiveSnapshotRacy = false;
        }
      }
      return { ok: true, created: archived.ok === true, conflict: archived.conflict === true };
    }
    return { ok: false, created: false, conflict: false };
  }

  function compact(nowValue, opts = {}) {
    const retentionOpt =
      opts?.tombstoneRetentionMs !== undefined ? opts.tombstoneRetentionMs : tombstoneRetentionResolved;
    if (retentionOpt !== null && (!Number.isFinite(retentionOpt) || retentionOpt < 0)) {
      throw new TypeError('tombstoneRetentionMs must be a non-negative number.');
    }
    if (!storeDir || readOnly) return { compacted: 0, pruned: 0 };
    const nowMs = isoMs(nowValue, Date.now());
    let compacted = 0;
    let pruned = 0;
    const hotNames = readDirNames(storeDir);
    const hadArchiveDir = hotNames.includes('archive');
    const preArchiveStat = hadArchiveDir ? statDirSafe(archiveDir) : null;
    if (!hadArchiveDir) {
      archiveIndex.clear();
      archiveIndexDirty = false;
    }
    let archiveTouched = hadArchiveDir;
    let newlyArchivedCount = 0;
    let hadArchiveConflict = false;
    for (const [outboxId, items] of groupEntries(hotNames).entries()) {
      const entry = readLatestEntry(items);
      if (!entry) continue;
      if (!TERMINAL_STATES.has(entry.state)) continue;
      if (entry.state === 'compacted') {
        if (retentionOpt !== null && isoMs(entry.updated_at, NaN) <= nowMs - retentionOpt) {
          for (const item of items) {
            unlinkBestEffort(path.join(storeDir, item.name));
          }
          deleteHotIndexRecord(outboxId);
          hotMutationVersion += 1;
          hotIndexDirty = true;
          pruned += 1;
        } else {
          const archivedRes = archiveTombstone(outboxId, entry.revision, entry);
          if (archivedRes.ok) {
            archiveTouched = true;
            if (archivedRes.created) newlyArchivedCount += 1;
            if (archivedRes.conflict || items[0].revision > 1) hadArchiveConflict = true;
            for (const item of items) {
              unlinkBestEffort(path.join(storeDir, item.name));
            }
            deleteHotIndexRecord(outboxId);
            hotMutationVersion += 1;
            hotIndexDirty = true;
          }
        }
        continue;
      }
      if (isoMs(entry.updated_at, NaN) > nowMs - OUTBOX_COMPACT_AFTER_MS) continue;
      // Tombstone fence FIRST: a concurrent completion gets EEXIST and aborts.
      const tombstone = buildEnvelope(outboxId, entry.kind, 'compacted', {
        attempts: entry.attempts,
        maxAttempts: entry.max_attempts,
        deferCount: entryDeferCount(entry),
        maxDefers: entryMaxDefers(entry),
        webhookDeliveredAt: entryWebhookDeliveredAt(entry),
        payload: {},
        identity: entry.identity,
        nowMs,
        createdAt: entry.created_at,
      });
      tombstone.revision = entry.revision + 1;
      const published = publish(tombstone.revision, tombstone);
      if (!published.ok) continue;
      const archivedRes = archiveTombstone(outboxId, tombstone.revision, published.entry ?? tombstone);
      for (let revision = 1; revision <= entry.revision; revision += 1) {
        unlinkBestEffort(entryPath(storeDir, outboxId, revision));
      }
      if (archivedRes.ok) {
        archiveTouched = true;
        if (archivedRes.created) newlyArchivedCount += 1;
        if (archivedRes.conflict || items[0].revision > 1) hadArchiveConflict = true;
        unlinkBestEffort(entryPath(storeDir, outboxId, tombstone.revision));
        deleteHotIndexRecord(outboxId);
      }
      hotMutationVersion += 1;
      hotIndexDirty = true;
      compacted += 1;
    }
    if (archiveTouched) {
      let summaryCounts = null;
      if (retentionOpt === null && !hadArchiveConflict) {
        if (!hadArchiveDir) {
          summaryCounts = emptyStatusCounts();
          summaryCounts.compacted = newlyArchivedCount;
        } else if (preArchiveStat && !archiveIndexDirty) {
          const existingSummary = readArchiveSummary();
          if (existingSummary && statMatches(preArchiveStat, existingSummary.archive_stat)) {
            summaryCounts = { ...existingSummary.counts };
            summaryCounts.compacted += newlyArchivedCount;
          }
        }
      }
      if (summaryCounts === null) {
        summaryCounts = emptyStatusCounts();
        const nextArchiveIndex = new Map();
        for (const [outboxId, items] of groupEntries(readDirNames(archiveDir), OUTBOX_REV_PREFIX_RE).entries()) {
          const scan = readRevisionsInDir(archiveDir, outboxId, items);
          if (scan.corruptCount > 0 || scan.entries.length === 0) {
            summaryCounts.corrupt += 1;
            nextArchiveIndex.set(outboxId, items);
            continue;
          }
          const entry = scan.entries[scan.entries.length - 1];
          if (
            retentionOpt !== null &&
            entry.state === 'compacted' &&
            isoMs(entry.updated_at, NaN) <= nowMs - retentionOpt
          ) {
            for (const item of items) {
              unlinkBestEffort(path.join(archiveDir, item.name));
            }
            pruned += 1;
            continue;
          }
          if (summaryCounts[entry.state] !== undefined) summaryCounts[entry.state] += 1;
          nextArchiveIndex.set(outboxId, items);
        }
        archiveIndex = nextArchiveIndex;
      }
      const postArchiveStat = statDirSafe(archiveDir);
      if (postArchiveStat?.isDirectory()) {
        archiveCachedStat = snapshotStat(postArchiveStat);
        archiveSnapshotRacy = false;
        archiveIndexDirty = false;
        writeArchiveSummary(summaryCounts, postArchiveStat);
      }
    }
    return { compacted, pruned };
  }

  /**
   * Async yielding variant of `compact`. Uses `publishAsync` and
   * `archiveTombstoneAsync` with bounded batches, yields via `setImmediate`
   * between batches so the live event loop is never starved, and stops
   * promptly when `opts.signal` is aborted.
   * @param {any} nowValue
   * @param {{ tombstoneRetentionMs?: number | null, signal?: AbortSignal | null }} [opts]
   * @returns {Promise<{ compacted: number, pruned: number, cancelled?: boolean }>}
   */
  async function compactAsync(nowValue, opts = {}) {
    const retentionOpt =
      opts?.tombstoneRetentionMs !== undefined ? opts.tombstoneRetentionMs : tombstoneRetentionResolved;
    if (retentionOpt !== null && (!Number.isFinite(retentionOpt) || retentionOpt < 0)) {
      throw new TypeError('tombstoneRetentionMs must be a non-negative number.');
    }
    const signal = opts?.signal ?? null;
    if (!storeDir || readOnly) return { compacted: 0, pruned: 0 };
    if (signal?.aborted) return { compacted: 0, pruned: 0, cancelled: true };
    const nowMs = isoMs(nowValue, Date.now());
    let compacted = 0;
    let pruned = 0;
    let cancelled = false;
    const hotNames = await readDirNamesAsync(storeDir);
    const hadArchiveDir = hotNames.includes('archive');
    const preArchiveStat = hadArchiveDir ? await statDirSafeAsync(archiveDir) : null;
    if (!hadArchiveDir) {
      archiveIndex.clear();
      archiveIndexDirty = false;
    }
    let archiveTouched = hadArchiveDir;
    let newlyArchivedCount = 0;
    let hadArchiveConflict = false;
    const hotEntries = [...groupEntries(hotNames).entries()];
    for (let offset = 0; offset < hotEntries.length; offset += COMPACT_ASYNC_BATCH_SIZE) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      const batch = hotEntries.slice(offset, offset + COMPACT_ASYNC_BATCH_SIZE);
      await Promise.all(
        batch.map(async ([outboxId, items]) => {
          if (signal?.aborted) {
            cancelled = true;
            return;
          }
          const entry = await readLatestEntryAsync(items);
          if (!entry) return;
          if (!TERMINAL_STATES.has(entry.state)) return;
          if (entry.state === 'compacted') {
            if (retentionOpt !== null && isoMs(entry.updated_at, NaN) <= nowMs - retentionOpt) {
              await Promise.all(items.map((item) => unlinkBestEffortAsync(path.join(storeDir, item.name))));
              deleteHotIndexRecord(outboxId);
              hotMutationVersion += 1;
              hotIndexDirty = true;
              pruned += 1;
            } else {
              const archivedRes = await archiveTombstoneAsync(outboxId, entry.revision, entry);
              if (archivedRes.ok) {
                archiveTouched = true;
                if (archivedRes.created) newlyArchivedCount += 1;
                if (archivedRes.conflict || items[0].revision > 1) hadArchiveConflict = true;
                await Promise.all(items.map((item) => unlinkBestEffortAsync(path.join(storeDir, item.name))));
                deleteHotIndexRecord(outboxId);
                hotMutationVersion += 1;
                hotIndexDirty = true;
              }
            }
            return;
          }
          if (isoMs(entry.updated_at, NaN) > nowMs - OUTBOX_COMPACT_AFTER_MS) return;
          if (signal?.aborted) {
            cancelled = true;
            return;
          }
          // Tombstone fence FIRST: a concurrent completion gets EEXIST and aborts.
          const tombstone = buildEnvelope(outboxId, entry.kind, 'compacted', {
            attempts: entry.attempts,
            maxAttempts: entry.max_attempts,
            deferCount: entryDeferCount(entry),
            maxDefers: entryMaxDefers(entry),
            webhookDeliveredAt: entryWebhookDeliveredAt(entry),
            payload: {},
            identity: entry.identity,
            nowMs,
            createdAt: entry.created_at,
          });
          tombstone.revision = entry.revision + 1;
          const published = await publishAsync(tombstone.revision, tombstone);
          if (!published.ok) return;
          const archivedRes = await archiveTombstoneAsync(outboxId, tombstone.revision, published.entry ?? tombstone);
          const unlinks = [];
          for (let revision = 1; revision <= entry.revision; revision += 1) {
            unlinks.push(unlinkBestEffortAsync(entryPath(storeDir, outboxId, revision)));
          }
          await Promise.all(unlinks);
          if (archivedRes.ok) {
            archiveTouched = true;
            if (archivedRes.created) newlyArchivedCount += 1;
            if (archivedRes.conflict || items[0].revision > 1) hadArchiveConflict = true;
            await unlinkBestEffortAsync(entryPath(storeDir, outboxId, tombstone.revision));
            deleteHotIndexRecord(outboxId);
          }
          hotMutationVersion += 1;
          hotIndexDirty = true;
          compacted += 1;
        }),
      );
      if (offset + COMPACT_ASYNC_BATCH_SIZE < hotEntries.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    if (!cancelled && archiveTouched) {
      let summaryCounts = null;
      if (retentionOpt === null && !hadArchiveConflict) {
        if (!hadArchiveDir) {
          summaryCounts = emptyStatusCounts();
          summaryCounts.compacted = newlyArchivedCount;
        } else if (preArchiveStat && !archiveIndexDirty) {
          const existingSummary = await readArchiveSummaryAsync();
          if (existingSummary && statMatches(preArchiveStat, existingSummary.archive_stat)) {
            summaryCounts = { ...existingSummary.counts };
            summaryCounts.compacted += newlyArchivedCount;
          }
        }
      }
      if (summaryCounts === null) {
        summaryCounts = emptyStatusCounts();
        const nextArchiveIndex = new Map();
        const archiveNames = await readDirNamesAsync(archiveDir);
        const archiveEntries = [...groupEntries(archiveNames, OUTBOX_REV_PREFIX_RE).entries()];
        for (let offset = 0; offset < archiveEntries.length; offset += COMPACT_ASYNC_BATCH_SIZE) {
          if (signal?.aborted) {
            cancelled = true;
            break;
          }
          const batch = archiveEntries.slice(offset, offset + COMPACT_ASYNC_BATCH_SIZE);
          await Promise.all(
            batch.map(async ([outboxId, items]) => {
              if (signal?.aborted) {
                cancelled = true;
                return;
              }
              const scan = await readRevisionsInDirAsync(archiveDir, outboxId, items);
              if (scan.corruptCount > 0 || scan.entries.length === 0) {
                summaryCounts.corrupt += 1;
                nextArchiveIndex.set(outboxId, items);
                return;
              }
              const entry = scan.entries[scan.entries.length - 1];
              if (
                retentionOpt !== null &&
                entry.state === 'compacted' &&
                isoMs(entry.updated_at, NaN) <= nowMs - retentionOpt
              ) {
                await Promise.all(items.map((item) => unlinkBestEffortAsync(path.join(archiveDir, item.name))));
                pruned += 1;
                return;
              }
              if (summaryCounts[entry.state] !== undefined) summaryCounts[entry.state] += 1;
              nextArchiveIndex.set(outboxId, items);
            }),
          );
          if (offset + COMPACT_ASYNC_BATCH_SIZE < archiveEntries.length) {
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
        if (!cancelled) {
          archiveIndex = nextArchiveIndex;
        }
      }
      if (!cancelled) {
        const postArchiveStat = await statDirSafeAsync(archiveDir);
        if (postArchiveStat?.isDirectory()) {
          archiveCachedStat = snapshotStat(postArchiveStat);
          archiveSnapshotRacy = false;
          archiveIndexDirty = false;
          await writeArchiveSummaryAsync(summaryCounts, postArchiveStat);
        }
      }
    }
    return cancelled ? { compacted, pruned, cancelled: true } : { compacted, pruned };
  }

  function archiveDedupCandidateRevs({ minRev, maxRev }) {
    const candidates = [maxRev + 1, maxRev];
    if (minRev > 1 && minRev - 1 !== maxRev) {
      candidates.push(minRev - 1);
    }
    return candidates;
  }

  function deduplicateArchiveSummaryCounts(archiveCounts, seenHotRevs) {
    for (const [outboxId, revRange] of seenHotRevs.entries()) {
      for (const candidateRev of archiveDedupCandidateRevs(revRange)) {
        const candidatePath = entryPath(archiveDir, outboxId, candidateRev);
        if (!probePathExists(candidatePath)) continue;
        const read = readText(candidatePath);
        if (read.quarantined || read.text === null) continue;
        try {
          const parsed = parseEnvelope(read.text, candidatePath);
          if (archiveCounts[parsed.state] !== undefined && archiveCounts[parsed.state] > 0) {
            archiveCounts[parsed.state] -= 1;
          }
          break;
        } catch {
          // corrupt archive entry stays counted in corrupt
        }
      }
    }
  }

  async function deduplicateArchiveSummaryCountsAsync(archiveCounts, seenHotRevs) {
    for (const [outboxId, revRange] of seenHotRevs.entries()) {
      for (const candidateRev of archiveDedupCandidateRevs(revRange)) {
        const candidatePath = entryPath(archiveDir, outboxId, candidateRev);
        if (!(await probePathExistsAsync(candidatePath))) continue;
        const read = await readTextAsync(candidatePath);
        if (read.quarantined || read.text === null) continue;
        try {
          const parsed = parseEnvelope(read.text, candidatePath);
          if (archiveCounts[parsed.state] !== undefined && archiveCounts[parsed.state] > 0) {
            archiveCounts[parsed.state] -= 1;
          }
          break;
        } catch {
          // corrupt archive entry stays counted in corrupt
        }
      }
    }
  }

  function status() {
    const counts = emptyStatusCounts();
    if (!storeDir) return counts;
    const hotNames = readDirNames(storeDir);
    const seenHotIds = new Set();
    const seenHotRevs = new Map();
    for (const [outboxId, items] of groupEntries(hotNames, OUTBOX_REV_PREFIX_RE).entries()) {
      seenHotIds.add(outboxId);
      seenHotRevs.set(outboxId, {
        minRev: items[0].revision,
        maxRev: items[items.length - 1].revision,
      });
      const scan = readRevisions(outboxId, items);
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
    if (hotNames.includes('archive')) {
      const archiveStat = statDirSafe(archiveDir);
      if (archiveStat?.isDirectory() && !isRacyStat(archiveStat, Date.now())) {
        const summary = readArchiveSummary();
        if (summary && statMatches(archiveStat, summary.archive_stat)) {
          const archiveCounts = { ...summary.counts };
          if (summary.total_entries > 0 && seenHotRevs.size > 0) {
            deduplicateArchiveSummaryCounts(archiveCounts, seenHotRevs);
          }
          for (const key of STATUS_STATE_KEYS) {
            counts[key] += archiveCounts[key] ?? 0;
          }
          return counts;
        }
      }
      for (const [outboxId, items] of groupEntries(readDirNames(archiveDir), OUTBOX_REV_PREFIX_RE).entries()) {
        const scan = readRevisionsInDir(archiveDir, outboxId, items);
        if (scan.corruptCount > 0) {
          counts.corrupt += 1;
          continue;
        }
        if (seenHotIds.has(outboxId)) continue;
        const entry = scan.entries[scan.entries.length - 1];
        if (!entry) {
          counts.corrupt += 1;
          continue;
        }
        if (counts[entry.state] !== undefined) counts[entry.state] += 1;
      }
    }
    return counts;
  }

  async function scanHighestRevisionsAsync(dir, grouped) {
    const entries = [...grouped.entries()];
    return mapBoundedAsync(
      entries,
      async ([outboxId, items]) => {
        if (!items || items.length === 0) {
          return { outboxId, entry: null, corrupt: true };
        }
        const maxRevision = items[items.length - 1].revision;
        let lastEntry = null;
        let corrupt = false;
        for (let i = items.length - 1; i >= 0 && items[i].revision === maxRevision; i -= 1) {
          const file = path.join(dir, items[i].name);
          const read = await readTextAsync(file);
          if (read.quarantined || read.text === null) {
            corrupt = true;
            continue;
          }
          try {
            const parsed = parseEnvelope(read.text, file);
            if (lastEntry === null) lastEntry = parsed;
          } catch {
            corrupt = true;
          }
        }
        if (corrupt || !lastEntry) {
          return { outboxId, entry: null, corrupt: true };
        }
        return { outboxId, entry: lastEntry, corrupt: false };
      },
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
  }

  async function statusAsync() {
    const counts = emptyStatusCounts();
    if (!storeDir) return counts;
    const hotNames = await readDirNamesAsync(storeDir);
    const seenHotIds = new Set();
    const seenHotRevs = new Map();
    const hotGrouped = groupEntries(hotNames, OUTBOX_REV_PREFIX_RE);
    for (const [outboxId, items] of hotGrouped.entries()) {
      seenHotRevs.set(outboxId, {
        minRev: items[0].revision,
        maxRev: items[items.length - 1].revision,
      });
    }
    const hotResults = await scanHighestRevisionsAsync(storeDir, hotGrouped);
    for (const res of hotResults) {
      seenHotIds.add(res.outboxId);
      if (res.corrupt || !res.entry) {
        counts.corrupt += 1;
        continue;
      }
      if (counts[res.entry.state] !== undefined) counts[res.entry.state] += 1;
    }
    if (hotNames.includes('archive')) {
      const archiveStat = await statDirSafeAsync(archiveDir);
      if (archiveStat?.isDirectory() && !isRacyStat(archiveStat, Date.now())) {
        const summary = await readArchiveSummaryAsync();
        if (summary && statMatches(archiveStat, summary.archive_stat)) {
          const archiveCounts = { ...summary.counts };
          if (summary.total_entries > 0 && seenHotRevs.size > 0) {
            await deduplicateArchiveSummaryCountsAsync(archiveCounts, seenHotRevs);
          }
          for (const key of STATUS_STATE_KEYS) {
            counts[key] += archiveCounts[key] ?? 0;
          }
          return counts;
        }
      }
      const archiveNames = await readDirNamesAsync(archiveDir);
      const archiveGrouped = groupEntries(archiveNames, OUTBOX_REV_PREFIX_RE);
      const archiveResults = await scanHighestRevisionsAsync(archiveDir, archiveGrouped);
      for (const res of archiveResults) {
        if (res.corrupt) {
          counts.corrupt += 1;
          continue;
        }
        if (seenHotIds.has(res.outboxId)) continue;
        if (!res.entry) {
          counts.corrupt += 1;
          continue;
        }
        if (counts[res.entry.state] !== undefined) counts[res.entry.state] += 1;
      }
    }
    return counts;
  }

  function list({ state = null, limit = 100 } = {}) {
    if (!storeDir) return [];
    const out = [];
    const hotNames = readDirNames(storeDir);
    const seenHotIds = new Set();
    for (const [outboxId, items] of groupEntries(hotNames, OUTBOX_REV_PREFIX_RE).entries()) {
      seenHotIds.add(outboxId);
      const scan = readRevisions(outboxId, items);
      if (scan.corruptCount > 0) continue;
      const entry = scan.entries[scan.entries.length - 1];
      if (!entry) continue;
      if (state !== null && entry.state !== state) continue;
      out.push({ ...entry, outbox_id: outboxId });
    }
    if (hotNames.includes('archive') && (state === null || state === 'compacted')) {
      for (const [outboxId, items] of groupEntries(readDirNames(archiveDir), OUTBOX_REV_PREFIX_RE).entries()) {
        if (seenHotIds.has(outboxId)) continue;
        const scan = readRevisionsInDir(archiveDir, outboxId, items);
        if (scan.corruptCount > 0) continue;
        const entry = scan.entries[scan.entries.length - 1];
        if (!entry) continue;
        if (state !== null && entry.state !== state) continue;
        out.push({ ...entry, outbox_id: outboxId });
      }
    }
    out.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
    return out.slice(0, limit);
  }

  // Tag built-in synchronous methods so worker/scheduler can prefer async
  // counterparts while still honoring monkey-patched sync overrides in tests.
  for (const fn of [claimNext, markDelivered, markFailed, defer, compact, recover]) {
    Object.defineProperty(fn, DEFAULT_SYNC_METHOD_SYMBOL, { value: true });
  }

  // Recovery runs on open (unless read-only): expired in_flight leases
  // return to pending (attempts intact) unless the bound is reached, in
  // which case the entry dead-letters directly (B-02 lock at both
  // recovery points).
  if (!readOnly) recover(clock());

  return {
    enqueueUnique,
    claimNext,
    claimNextAsync,
    markDelivered,
    markDeliveredAsync,
    markFailed,
    markFailedAsync,
    defer,
    deferAsync,
    reclaimExpiredLease,
    compact,
    compactAsync,
    recover,
    recoverAsync,
    status,
    statusAsync,
    list,
    get filePath() {
      return resolvedPath;
    },
  };
}
