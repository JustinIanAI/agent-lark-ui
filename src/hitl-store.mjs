/**
 * Lock-free, immutable per-request revision store for `agent_hitl_v1`.
 *
 * State lives under `<dirname(filePath)>/<basename(filePath)>.d/` in bounded
 * prefix-sharded subdirectories:
 * - `active/<hash[0..1]>/r-<sha256_hex(request_id)>.r<6-digit-revision>.json`
 * - `tombstones/<hash[0..1]>/r-<sha256_hex(request_id)>.r<6-digit-revision>.json`
 * - `subjects/<hash[0..1]>/s-<sha256_hex(subject_id)>.g<6-digit-generation>.json`
 * Legacy flat `r-*.json` and `s-*.json` files directly under `.d/` remain
 * transparently readable with lazy write-path migration.
 * Writers publish by hard-linking a complete, fully written temp file into
 * place (`fs.linkSync`), which the kernel resolves atomically without
 * clobbering an existing revision. There are no external lock files, no
 * reclaim mutex and no claim files.
 *
 * Pure reads (`get`, `list`, `getStatus`) never write to disk: they merge the
 * highest valid revision files with the read-only legacy single-file store in
 * memory. Legacy import is lazy on write paths or via explicit `migrate()`.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ASYNC_CONCURRENCY,
  ensurePrivateDir,
  isoMs,
  isoNow as nowIso,
  mapBoundedAsync,
  publishCasFile,
  readDirSafe,
  readDirSafeAsync,
  readHardenedText,
  readHardenedTextAsync,
  sweepOrphanTemps,
  unlinkBestEffort,
} from './internal/cas-fs.mjs';
import { sha256Hex } from './internal/utils.mjs';
import { replaceConfiguredSecrets, scrubConfiguredSecrets } from './secret-scrub.mjs';
import { redactSensitiveText } from './security/redact.mjs';

export const STORE_VERSION = 2;
export const HITL_MAX_ENTRY_BYTES = 1_048_576;
export const HITL_MAX_LEGACY_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PROCESSING_LEASE_MS = 120_000;
export const COMPACT_AFTER_RECORDS = 2000;
export const COMPACT_MIN_AGE_MS = 60_000;
export const RESOLVED_COMPACT_MIN_AGE_MS = 86_400_000;
export const COMPACTED_STATUS = 'compacted';
export const DEFAULT_MAX_KNOWN_COMPACTED_HASHES = 10_000;

const TERMINAL_STATUSES = new Set(['resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled']);
const COMPACTION_STATUSES = new Set(['applied', 'failed', 'invalidated', 'cancelled', 'expired', 'resolved']);
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const SINGLE_LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const REVISION_FILE_RE = /^r-([0-9a-f]{64})\.r(\d{6})\.json$/;
const SUBJECT_GEN_FILE_RE = /^s-([0-9a-f]{64})\.g(\d{6})\.json$/;
const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const ACTIVE_SUBDIR = 'active';
const TOMBSTONES_SUBDIR = 'tombstones';
const SUBJECTS_SUBDIR = 'subjects';
const TMP_FILE_PREFIX = '.tmp-';
const ORPHAN_TMP_MAX_AGE_MS = 10 * 60_000;
const GENERATION_ALLOC_ATTEMPTS = 8;
const PRUNE_SUBJECT_GENERATIONS_THRESHOLD = 64;
const PRUNE_SUBJECT_GENERATIONS_BATCH = 32;

const SUMMARY_MAX_CHARS = 500;
const REPORTED_BY_MAX_CHARS = 128;
const EXECUTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EXECUTION_OUTCOMES = new Set(['applied', 'failed']);

export { redactSensitiveText, replaceConfiguredSecrets, scrubConfiguredSecrets };

export class HitlStoreError extends Error {
  constructor(message, { cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HitlStoreError';
  }
}

function validateLeaseMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new HitlStoreError('processingLeaseMs must be a positive finite integer.');
  }
  return value;
}

function validateMaxKnownCompactedHashes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new HitlStoreError('maxKnownCompactedHashes must be a positive finite integer.');
  }
  return value;
}

function cleanSingleLine(value, field, fallback = null) {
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

function leaseIdFrom(options) {
  if (typeof options === 'string') return options;
  if (options && typeof options === 'object' && Object.hasOwn(options, 'lease_id')) {
    return options.lease_id;
  }
  return undefined;
}

function normalizeRecordInPlace(record) {
  if (record.execution === undefined) record.execution = null;
  if (record.processing === undefined) record.processing = null;
  if (record.resolution === undefined) record.resolution = null;
  return record;
}

function normalizeRecord(record) {
  return normalizeRecordInPlace(structuredClone(record));
}

function normalizeLegacyRecord(raw, key) {
  const next = structuredClone(raw);
  if (typeof next.request_id !== 'string' || next.request_id === '') {
    next.request_id = key;
  }
  if (next.execution === undefined) next.execution = null;
  return next;
}

function shardPrefix(hash) {
  return hash.slice(0, 2);
}

function activeShardDir(storeDir, hash) {
  return path.join(storeDir, ACTIVE_SUBDIR, shardPrefix(hash));
}

function tombstoneShardDir(storeDir, hash) {
  return path.join(storeDir, TOMBSTONES_SUBDIR, shardPrefix(hash));
}

function subjectShardDir(storeDir, subjectHash) {
  return path.join(storeDir, SUBJECTS_SUBDIR, shardPrefix(subjectHash));
}

function revisionPath(storeDir, requestId, revision) {
  const hash = sha256Hex(requestId);
  const padded = String(revision).padStart(6, '0');
  return path.join(activeShardDir(storeDir, hash), `r-${hash}.r${padded}.json`);
}

function tombstoneRevisionPath(storeDir, hash, revision) {
  const padded = String(revision).padStart(6, '0');
  return path.join(tombstoneShardDir(storeDir, hash), `r-${hash}.r${padded}.json`);
}

function subjectGenPath(storeDir, subjectId, generation) {
  const hash = sha256Hex(subjectId);
  const padded = String(generation).padStart(6, '0');
  return path.join(subjectShardDir(storeDir, hash), `s-${hash}.g${padded}.json`);
}

function terminalGuard(method, record) {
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

function prepareUnboundBindRecord(record) {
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

export class HitlRequestStore {
  #filePath;
  #storeDirPath;
  #now;
  #processingLeaseMs;
  #scrubber;
  #memory = new Map();
  #memoryGeneration = new Map();
  #memoryAllocations = new Map();
  #knownCompactedHashes = new Set();
  #maxKnownCompactedHashes;
  #legacyAbsent = false;

  /**
   * @param {object} [options]
   * @param {string|null} [options.filePath] null keeps an in-memory store
   * @param {() => (Date|string|number)} [options.now]
   * @param {number} [options.processingLeaseMs]
   * @param {(text: string) => string} [options.scrubber]
   * @param {number} [options.maxKnownCompactedHashes]
   */
  constructor({
    filePath = null,
    now = () => new Date(),
    processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
    scrubber = null,
    maxKnownCompactedHashes = DEFAULT_MAX_KNOWN_COMPACTED_HASHES,
  } = {}) {
    this.#filePath = filePath ? path.resolve(filePath) : null;
    this.#storeDirPath = this.#filePath
      ? path.join(path.dirname(this.#filePath), `${path.basename(this.#filePath)}.d`)
      : null;
    this.#now = now;
    this.#processingLeaseMs = validateLeaseMs(processingLeaseMs);
    this.#maxKnownCompactedHashes = validateMaxKnownCompactedHashes(maxKnownCompactedHashes);
    if (scrubber !== null && typeof scrubber !== 'function') {
      throw new HitlStoreError('scrubber must be a function.');
    }
    this.#scrubber = scrubber;
    if (this.#filePath) {
      // Constructor is read-only, but a corrupt legacy store still fails closed.
      this.#legacyAbsent = this.#readLegacyFile() === null;
    }
  }

  get filePath() {
    return this.#filePath;
  }

  get processingLeaseMs() {
    return this.#processingLeaseMs;
  }

  get knownCompactedHashCount() {
    return this.#knownCompactedHashes.size;
  }

  get maxKnownCompactedHashes() {
    return this.#maxKnownCompactedHashes;
  }

  #rememberCompactedHash(hash) {
    if (this.#knownCompactedHashes.has(hash)) return;
    while (this.#knownCompactedHashes.size >= this.#maxKnownCompactedHashes) {
      const oldest = this.#knownCompactedHashes.values().next().value;
      if (oldest === undefined) break;
      this.#knownCompactedHashes.delete(oldest);
    }
    this.#knownCompactedHashes.add(hash);
  }

  // -------------------------------------------------------------------------
  // Low-level read helpers (pure, zero writes)
  // -------------------------------------------------------------------------

  #readdirSafe(dir) {
    return readDirSafe(dir, {
      emptyValue: null,
      onError: (error) =>
        new HitlStoreError(`Unable to read HITL store directory (${dir}).`, {
          cause: error,
        }),
    });
  }

  #readdirSafeAsync(dir) {
    return readDirSafeAsync(dir, {
      emptyValue: null,
      onError: (error) =>
        new HitlStoreError(`Unable to read HITL store directory (${dir}).`, {
          cause: error,
        }),
    });
  }

  #readText(file) {
    const read = readHardenedText(file, { maxBytes: HITL_MAX_ENTRY_BYTES });
    if (read.quarantined) {
      throw new HitlStoreError(`HITL store file is corrupt or unreadable (${file}).`);
    }
    return read.text;
  }

  async #readTextAsync(file) {
    const read = await readHardenedTextAsync(file, { maxBytes: HITL_MAX_ENTRY_BYTES });
    if (read.quarantined) {
      throw new HitlStoreError(`HITL store file is corrupt or unreadable (${file}).`);
    }
    return read.text;
  }

  #parseLegacyFileText(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new HitlStoreError(`HITL request store is corrupt (${this.#filePath}); refusing to read.`, {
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
      throw new HitlStoreError(`HITL request store is corrupt (${this.#filePath}); expected {"requests": {...}}.`);
    }
    const requests = new Map(Object.entries(parsed.requests));
    return {
      raw,
      fingerprint: sha256Hex(raw),
      requests,
    };
  }

  #readLegacyFile() {
    if (!this.#filePath) return null;
    const read = readHardenedText(this.#filePath, {
      maxBytes: HITL_MAX_LEGACY_FILE_BYTES,
    });
    if (read.quarantined) {
      throw new HitlStoreError(`Unable to read legacy HITL request store (${this.#filePath}).`);
    }
    if (read.text === null) return null;
    return this.#parseLegacyFileText(read.text);
  }

  async #readLegacyFileAsync() {
    if (!this.#filePath) return null;
    const read = await readHardenedTextAsync(this.#filePath, {
      maxBytes: HITL_MAX_LEGACY_FILE_BYTES,
    });
    if (read.quarantined) {
      throw new HitlStoreError(`Unable to read legacy HITL request store (${this.#filePath}).`);
    }
    if (read.text === null) return null;
    return this.#parseLegacyFileText(read.text);
  }

  #parseRevisionText(text, file, { expectedHash, expectedRevision, requestedId = undefined }) {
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

  #mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, rootDir, rootNames) {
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
        // Tombstone shard always wins same-revision ties; sharded active wins over flat.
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

  #collectRevisionMatchesForHash(hash, rootNamesOverride = null) {
    const dir = this.#storeDirPath;
    const actDir = activeShardDir(dir, hash);
    const tombDir = tombstoneShardDir(dir, hash);
    const actNames = this.#readdirSafe(actDir);
    const tombNames = this.#readdirSafe(tombDir);
    const rootNames = rootNamesOverride ?? this.#readdirSafe(dir);
    return this.#mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, dir, rootNames);
  }

  async #collectRevisionMatchesForHashAsync(hash, rootNamesOverride = null) {
    const dir = this.#storeDirPath;
    const actDir = activeShardDir(dir, hash);
    const tombDir = tombstoneShardDir(dir, hash);
    const [actNames, tombNames, rootNames] = await Promise.all([
      this.#readdirSafeAsync(actDir),
      this.#readdirSafeAsync(tombDir),
      rootNamesOverride !== null ? Promise.resolve(rootNamesOverride) : this.#readdirSafeAsync(dir),
    ]);
    return this.#mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, dir, rootNames);
  }

  #hasTombstoneForHash(hash) {
    const tombDir = tombstoneShardDir(this.#storeDirPath, hash);
    const names = this.#readdirSafe(tombDir);
    if (!names) return false;
    const prefix = `r-${hash}.r`;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = REVISION_FILE_RE.exec(name);
      if (match && match[1] === hash) return true;
    }
    return false;
  }

  #readRevisionEntriesForRequest(requestId, rootNamesOverride = null) {
    const hash = sha256Hex(requestId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const matched = this.#collectRevisionMatchesForHash(hash, attempt === 0 ? rootNamesOverride : null);
      if (matched.length === 0) return { hash, highest: null, revisionSet: [] };
      const highestMeta = matched[matched.length - 1];
      const text = this.#readText(highestMeta.file);
      if (text === null) {
        // Concurrent compaction may have unlinked this slot after publishing a
        // higher tombstone; re-scan once to pick up the new highest revision.
        continue;
      }
      const parsed = this.#parseRevisionText(text, highestMeta.file, {
        expectedHash: hash,
        expectedRevision: highestMeta.revision,
        requestedId: requestId,
      });
      return {
        hash,
        highest: {
          ...parsed,
          file: highestMeta.file,
          isTombstoneDir: highestMeta.isTombstoneDir,
          isFlat: highestMeta.isFlat,
        },
        revisionSet: matched.map((item) => item.revision),
      };
    }
    return { hash, highest: null, revisionSet: [] };
  }

  async #readRevisionEntriesForRequestAsync(requestId, rootNamesOverride = null) {
    const hash = sha256Hex(requestId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const matched = await this.#collectRevisionMatchesForHashAsync(hash, attempt === 0 ? rootNamesOverride : null);
      if (matched.length === 0) return { hash, highest: null, revisionSet: [] };
      const highestMeta = matched[matched.length - 1];
      const text = await this.#readTextAsync(highestMeta.file);
      if (text === null) {
        continue;
      }
      const parsed = this.#parseRevisionText(text, highestMeta.file, {
        expectedHash: hash,
        expectedRevision: highestMeta.revision,
        requestedId: requestId,
      });
      return {
        hash,
        highest: {
          ...parsed,
          file: highestMeta.file,
          isTombstoneDir: highestMeta.isTombstoneDir,
          isFlat: highestMeta.isFlat,
        },
        revisionSet: matched.map((item) => item.revision),
      };
    }
    return { hash, highest: null, revisionSet: [] };
  }

  #collectActiveRevisionFiles(rootNamesOverride = null, { includeKnownCompacted = false } = {}) {
    const dir = this.#storeDirPath;
    const groups = new Map();
    const addFromDir = (scanDir, names, isFlat) => {
      if (!names) return;
      for (const name of names) {
        if (name.startsWith(TMP_FILE_PREFIX) || !name.startsWith('r-')) continue;
        const match = REVISION_FILE_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (!includeKnownCompacted && this.#knownCompactedHashes.has(hash)) continue;
        if (!groups.has(hash)) groups.set(hash, []);
        groups.get(hash).push({
          name,
          file: path.join(scanDir, name),
          revision: Number(match[2]),
          isTombstoneDir: false,
          isFlat,
        });
      }
    };
    const activeRoot = path.join(dir, ACTIVE_SUBDIR);
    const activeShards = this.#readdirSafe(activeRoot);
    if (activeShards) {
      for (const shard of activeShards) {
        if (!SHARD_DIR_RE.test(shard)) continue;
        const shardDir = path.join(activeRoot, shard);
        addFromDir(shardDir, this.#readdirSafe(shardDir), false);
      }
    }
    const rootNames = rootNamesOverride ?? this.#readdirSafe(dir);
    addFromDir(dir, rootNames, true);
    return groups;
  }

  #attachMatchingTombstones(groups) {
    if (groups.size === 0) return;
    const shardsNeeded = new Set();
    for (const hash of groups.keys()) {
      shardsNeeded.add(shardPrefix(hash));
    }
    const tombRoot = path.join(this.#storeDirPath, TOMBSTONES_SUBDIR);
    for (const shard of shardsNeeded) {
      const shardDir = path.join(tombRoot, shard);
      const names = this.#readdirSafe(shardDir);
      if (!names) continue;
      for (const name of names) {
        if (!name.startsWith('r-')) continue;
        const match = REVISION_FILE_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (!groups.has(hash)) continue;
        groups.get(hash).push({
          name,
          file: path.join(shardDir, name),
          revision: Number(match[2]),
          isTombstoneDir: true,
          isFlat: false,
        });
      }
    }
  }

  #readAllRevisionGroups(namesOverride = null) {
    const groups = this.#collectActiveRevisionFiles(namesOverride);
    this.#attachMatchingTombstones(groups);
    const result = new Map();
    for (const [hash, files] of groups.entries()) {
      files.sort(
        (a, b) =>
          a.revision - b.revision ||
          Number(a.isTombstoneDir) - Number(b.isTombstoneDir) ||
          Number(b.isFlat) - Number(a.isFlat),
      );
      let highest = null;
      for (let i = files.length - 1; i >= 0; i -= 1) {
        const item = files[i];
        const text = this.#readText(item.file);
        if (text === null) continue;
        const parsed = this.#parseRevisionText(text, item.file, {
          expectedHash: hash,
          expectedRevision: item.revision,
        });
        highest = { ...parsed, ...item };
        break;
      }
      if (!highest) continue;
      const id = highest.record.request_id;
      const compacted = highest.record.status === COMPACTED_STATUS;
      if (compacted) {
        this.#rememberCompactedHash(hash);
      }
      const revSet = [...new Set(files.map((entry) => entry.revision))].sort((a, b) => a - b);
      result.set(id, {
        found: true,
        compacted,
        revision: highest.revision,
        record: compacted ? null : highest.record,
        tombstone: compacted ? highest.record : null,
        revisionSet: revSet,
        highestFile: highest.file,
        isTombstoneDir: highest.isTombstoneDir,
        hash,
      });
    }
    return result;
  }

  async #collectActiveRevisionFilesAsync(rootNamesOverride = null, { includeKnownCompacted = false } = {}) {
    const dir = this.#storeDirPath;
    const groups = new Map();
    const addFromDir = (scanDir, names, isFlat) => {
      if (!names) return;
      for (const name of names) {
        if (name.startsWith(TMP_FILE_PREFIX) || !name.startsWith('r-')) continue;
        const match = REVISION_FILE_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (!includeKnownCompacted && this.#knownCompactedHashes.has(hash)) continue;
        if (!groups.has(hash)) groups.set(hash, []);
        groups.get(hash).push({
          name,
          file: path.join(scanDir, name),
          revision: Number(match[2]),
          isTombstoneDir: false,
          isFlat,
        });
      }
    };
    const activeRoot = path.join(dir, ACTIVE_SUBDIR);
    const [activeShards, rootNames] = await Promise.all([
      this.#readdirSafeAsync(activeRoot),
      rootNamesOverride !== null ? Promise.resolve(rootNamesOverride) : this.#readdirSafeAsync(dir),
    ]);
    if (activeShards) {
      const validShards = activeShards.filter((shard) => SHARD_DIR_RE.test(shard));
      const shardResults = await mapBoundedAsync(
        validShards,
        async (shard) => {
          const shardDir = path.join(activeRoot, shard);
          const names = await this.#readdirSafeAsync(shardDir);
          return { shardDir, names };
        },
        { concurrency: DEFAULT_ASYNC_CONCURRENCY },
      );
      for (const { shardDir, names } of shardResults) {
        addFromDir(shardDir, names, false);
      }
    }
    addFromDir(dir, rootNames, true);
    return groups;
  }

  async #attachMatchingTombstonesAsync(groups) {
    if (groups.size === 0) return;
    const shardsNeeded = new Set();
    for (const hash of groups.keys()) {
      shardsNeeded.add(shardPrefix(hash));
    }
    const tombRoot = path.join(this.#storeDirPath, TOMBSTONES_SUBDIR);
    const shardResults = await mapBoundedAsync(
      shardsNeeded,
      async (shard) => {
        const shardDir = path.join(tombRoot, shard);
        const names = await this.#readdirSafeAsync(shardDir);
        return { shardDir, names };
      },
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    for (const { shardDir, names } of shardResults) {
      if (!names) continue;
      for (const name of names) {
        if (!name.startsWith('r-')) continue;
        const match = REVISION_FILE_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (!groups.has(hash)) continue;
        groups.get(hash).push({
          name,
          file: path.join(shardDir, name),
          revision: Number(match[2]),
          isTombstoneDir: true,
          isFlat: false,
        });
      }
    }
  }

  async #readAllRevisionGroupsAsync(namesOverride = null) {
    const groups = await this.#collectActiveRevisionFilesAsync(namesOverride);
    await this.#attachMatchingTombstonesAsync(groups);
    const entries = [...groups.entries()];
    const resolved = await mapBoundedAsync(
      entries,
      async ([hash, files]) => {
        files.sort(
          (a, b) =>
            a.revision - b.revision ||
            Number(a.isTombstoneDir) - Number(b.isTombstoneDir) ||
            Number(b.isFlat) - Number(a.isFlat),
        );
        let highest = null;
        for (let i = files.length - 1; i >= 0; i -= 1) {
          const item = files[i];
          const text = await this.#readTextAsync(item.file);
          if (text === null) continue;
          const parsed = this.#parseRevisionText(text, item.file, {
            expectedHash: hash,
            expectedRevision: item.revision,
          });
          highest = { ...parsed, ...item };
          break;
        }
        if (!highest) return null;
        const id = highest.record.request_id;
        const compacted = highest.record.status === COMPACTED_STATUS;
        if (compacted) {
          this.#knownCompactedHashes.add(hash);
        }
        const revSet = [...new Set(files.map((entry) => entry.revision))].sort((a, b) => a - b);
        return [
          id,
          {
            found: true,
            compacted,
            revision: highest.revision,
            record: compacted ? null : highest.record,
            tombstone: compacted ? highest.record : null,
            revisionSet: revSet,
            highestFile: highest.file,
            isTombstoneDir: highest.isTombstoneDir,
            hash,
          },
        ];
      },
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    const result = new Map();
    for (const pair of resolved) {
      if (pair) result.set(pair[0], pair[1]);
    }
    return result;
  }

  #readMemoryState(requestId) {
    const entry = this.#memory.get(requestId);
    if (!entry) {
      return {
        found: false,
        compacted: false,
        revision: 0,
        record: null,
        revisionSet: [],
      };
    }
    const compacted = entry.record.status === COMPACTED_STATUS;
    return {
      found: true,
      compacted,
      revision: entry.revision,
      record: compacted ? null : structuredClone(entry.record),
      tombstone: compacted ? structuredClone(entry.record) : null,
      revisionSet: [entry.revision],
    };
  }

  #readActiveCandidateState(requestId, rootNamesOverride = null, activeShardNames = null) {
    if (!this.#filePath) return this.#readMemoryState(requestId);
    const hash = sha256Hex(requestId);
    if (this.#knownCompactedHashes.has(hash)) {
      return { found: true, compacted: true, revision: 0, record: null, revisionSet: [] };
    }
    const dir = this.#storeDirPath;
    const prefix = `r-${hash}.r`;
    const shard = hash.slice(0, 2);
    const hasActive =
      activeShardNames !== null && !activeShardNames.has(shard)
        ? false
        : Boolean(this.#readdirSafe(activeShardDir(dir, hash))?.some((name) => name.startsWith(prefix)));
    const rootNames = rootNamesOverride ?? this.#readdirSafe(dir);
    const hasFlat = Boolean(rootNames?.some((name) => name.startsWith(prefix)));
    if (!hasActive && !hasFlat) {
      return { found: false, compacted: false, revision: 0, record: null, revisionSet: [] };
    }
    return this.#readState(requestId, rootNames);
  }

  #readState(requestId, rootNamesOverride = null) {
    if (!this.#filePath) return this.#readMemoryState(requestId);
    const { highest, revisionSet } = this.#readRevisionEntriesForRequest(requestId, rootNamesOverride);
    if (!highest) {
      return {
        found: false,
        compacted: false,
        revision: 0,
        record: null,
        revisionSet: [],
      };
    }
    const compacted = highest.record.status === COMPACTED_STATUS;
    return {
      found: true,
      compacted,
      revision: highest.revision,
      record: compacted ? null : highest.record,
      tombstone: compacted ? highest.record : null,
      revisionSet,
    };
  }

  async #readStateAsync(requestId, rootNamesOverride = null) {
    if (!this.#filePath) return this.#readMemoryState(requestId);
    const { highest, revisionSet } = await this.#readRevisionEntriesForRequestAsync(requestId, rootNamesOverride);
    if (!highest) {
      return {
        found: false,
        compacted: false,
        revision: 0,
        record: null,
        revisionSet: [],
      };
    }
    const compacted = highest.record.status === COMPACTED_STATUS;
    return {
      found: true,
      compacted,
      revision: highest.revision,
      record: compacted ? null : highest.record,
      tombstone: compacted ? highest.record : null,
      revisionSet,
    };
  }

  #readAllActiveStates(namesOverride = null) {
    if (!this.#filePath) {
      const map = new Map();
      for (const [id] of this.#memory.entries()) {
        const state = this.#readMemoryState(id);
        if (state.found && !state.compacted) map.set(id, state);
      }
      return map;
    }
    const all = this.#readAllRevisionGroups(namesOverride);
    const map = new Map();
    for (const [id, state] of all.entries()) {
      if (!state.compacted) map.set(id, state);
    }
    return map;
  }

  #mergedReadMap() {
    if (!this.#filePath) {
      const map = new Map();
      for (const [id] of this.#memory.entries()) {
        const state = this.#readMemoryState(id);
        if (state.found && !state.compacted) {
          map.set(id, normalizeRecord(state.record));
        }
      }
      return map;
    }
    const revisions = this.#readAllRevisionGroups();
    const merged = new Map();
    for (const [id, state] of revisions.entries()) {
      if (state.compacted) continue;
      merged.set(id, normalizeRecord(state.record));
    }
    const legacy = this.#legacyAbsent ? null : this.#readLegacyFile();
    if (legacy) {
      for (const [id, raw] of legacy.requests.entries()) {
        if (revisions.has(id)) continue;
        if (this.#hasTombstoneForHash(sha256Hex(id))) continue;
        if (!raw || typeof raw !== 'object') continue;
        merged.set(id, normalizeLegacyRecord(raw, id));
      }
    }
    return merged;
  }

  async #mergedReadMapAsync() {
    if (!this.#filePath) {
      const map = new Map();
      for (const [id] of this.#memory.entries()) {
        const state = this.#readMemoryState(id);
        if (state.found && !state.compacted) {
          map.set(id, normalizeRecord(state.record));
        }
      }
      return map;
    }
    const revisions = await this.#readAllRevisionGroupsAsync();
    const merged = new Map();
    for (const [id, state] of revisions.entries()) {
      if (state.compacted) continue;
      merged.set(id, normalizeRecordInPlace(state.record));
    }
    const legacy = this.#legacyAbsent ? null : await this.#readLegacyFileAsync();
    if (legacy) {
      const candidates = [];
      const tombShardsNeeded = new Set();
      for (const [id, raw] of legacy.requests.entries()) {
        if (revisions.has(id)) continue;
        if (!raw || typeof raw !== 'object') continue;
        const hash = sha256Hex(id);
        candidates.push({ id, raw, hash });
        tombShardsNeeded.add(shardPrefix(hash));
      }
      const tombRoot = path.join(this.#storeDirPath, TOMBSTONES_SUBDIR);
      const tombHashes = new Set();
      if (tombShardsNeeded.size > 0) {
        const shardResults = await mapBoundedAsync(
          tombShardsNeeded,
          async (shard) => this.#readdirSafeAsync(path.join(tombRoot, shard)),
          { concurrency: DEFAULT_ASYNC_CONCURRENCY },
        );
        for (const names of shardResults) {
          if (!names) continue;
          for (const name of names) {
            if (!name.startsWith('r-')) continue;
            const match = REVISION_FILE_RE.exec(name);
            if (match) tombHashes.add(match[1]);
          }
        }
      }
      for (const { id, raw, hash } of candidates) {
        if (tombHashes.has(hash)) continue;
        merged.set(id, normalizeLegacyRecord(raw, id));
      }
    }
    return merged;
  }

  // -------------------------------------------------------------------------
  // Pure-read public API (zero disk writes)
  // -------------------------------------------------------------------------

  get(requestId) {
    if (typeof requestId !== 'string' || requestId === '') return null;
    if (!this.#filePath) {
      const state = this.#readMemoryState(requestId);
      return state.found && !state.compacted ? normalizeRecord(state.record) : null;
    }
    const state = this.#readState(requestId);
    if (state.compacted) return null;
    if (state.found) return normalizeRecord(state.record);
    const legacy = this.#legacyAbsent ? null : this.#readLegacyFile();
    if (!legacy) return null;
    const raw = legacy.requests.get(requestId);
    if (!raw || typeof raw !== 'object') return null;
    return normalizeLegacyRecord(raw, requestId);
  }

  /**
   * Pure-read revision inspection that distinguishes `compacted` tombstones
   * from untracked `not_found` requests and exposes the monotonic envelope
   * revision without performing any disk writes.
   *
   * @param {string} requestId
   * @returns {{ found: boolean, compacted: boolean, revision: number, record: any }}
   */
  getRevisionState(requestId) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    if (!this.#filePath) {
      const state = this.#readMemoryState(requestId);
      return {
        found: state.found,
        compacted: state.compacted,
        revision: state.revision,
        record: state.found && !state.compacted ? normalizeRecord(state.record) : null,
      };
    }
    const state = this.#readState(requestId);
    if (state.compacted) {
      return {
        found: true,
        compacted: true,
        revision: state.revision,
        record: null,
      };
    }
    if (state.found) {
      return {
        found: true,
        compacted: false,
        revision: state.revision,
        record: normalizeRecord(state.record),
      };
    }
    const legacy = this.#legacyAbsent ? null : this.#readLegacyFile();
    if (!legacy) {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    const raw = legacy.requests.get(requestId);
    if (!raw || typeof raw !== 'object') {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    return {
      found: true,
      compacted: false,
      revision: 0,
      record: normalizeLegacyRecord(raw, requestId),
    };
  }

  async getAsync(requestId) {
    if (typeof requestId !== 'string' || requestId === '') return null;
    if (!this.#filePath) {
      const state = this.#readMemoryState(requestId);
      return state.found && !state.compacted ? normalizeRecord(state.record) : null;
    }
    const [state, legacy] = await Promise.all([
      this.#readStateAsync(requestId),
      this.#legacyAbsent ? Promise.resolve(null) : this.#readLegacyFileAsync(),
    ]);
    if (state.compacted) return null;
    if (state.found) return normalizeRecord(state.record);
    if (!legacy) return null;
    const raw = legacy.requests.get(requestId);
    if (!raw || typeof raw !== 'object') return null;
    return normalizeLegacyRecord(raw, requestId);
  }

  list() {
    const merged = this.#mergedReadMap();
    return [...merged.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, record]) => record);
  }

  async listAsync() {
    const merged = await this.#mergedReadMapAsync();
    return [...merged.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, record]) => record);
  }

  #formatStatus(requestId, record) {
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

  getStatus(requestId) {
    const record = typeof requestId === 'string' && requestId !== '' ? this.get(requestId) : null;
    return this.#formatStatus(requestId, record);
  }

  async getStatusAsync(requestId) {
    const record = typeof requestId === 'string' && requestId !== '' ? await this.getAsync(requestId) : null;
    return this.#formatStatus(requestId, record);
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

  #isStaleInternal(record, nowValue, leaseOverride) {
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
    return nowMs - startedAt >= this.#processingLeaseMs;
  }

  /**
   * A `processing` record is stale when its reservation lease has expired or
   * its bounds are missing/invalid. Explicit `leaseMs` overrides the stored
   * `lease_expires_at` for legacy callers.
   */
  isProcessingStale(record, now = this.#now(), leaseMs) {
    if (leaseMs === undefined) return this.#isStaleInternal(record, now);
    return this.#isStaleInternal(record, now, leaseMs);
  }

  // -------------------------------------------------------------------------
  // Write-path helpers
  // -------------------------------------------------------------------------

  #ensureStoreDir() {
    ensurePrivateDir(this.#storeDirPath);
  }

  #ensureShardDir(category, hash) {
    this.#ensureStoreDir();
    const categoryDir = path.join(this.#storeDirPath, category);
    ensurePrivateDir(categoryDir);
    const shardDir = path.join(categoryDir, shardPrefix(hash));
    ensurePrivateDir(shardDir);
    return shardDir;
  }

  #moveTombstoneToShard(hash, revision, sourcePath) {
    this.#ensureShardDir(TOMBSTONES_SUBDIR, hash);
    const tombTarget = tombstoneRevisionPath(this.#storeDirPath, hash, revision);
    if (path.resolve(sourcePath) !== path.resolve(tombTarget)) {
      try {
        fs.linkSync(sourcePath, tombTarget);
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          return sourcePath;
        }
      }
      try {
        fs.unlinkSync(sourcePath);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // best-effort cleanup of old tombstone copy
        }
      }
    }
    return tombTarget;
  }

  #publishRevision(requestId, nextRevision, nextRecord, stampMs = null) {
    if (!this.#filePath) {
      this.#memory.set(requestId, {
        revision: nextRevision,
        record: structuredClone(nextRecord),
      });
      return { ok: true, revision: nextRevision };
    }
    const hash = sha256Hex(requestId);
    this.#ensureShardDir(ACTIVE_SUBDIR, hash);
    const target = revisionPath(this.#storeDirPath, requestId, nextRevision);
    const envelope = {
      store_version: STORE_VERSION,
      revision: nextRevision,
      write_id: randomUUID(),
      record: nextRecord,
    };
    const published = publishCasFile({
      dir: this.#storeDirPath,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: target,
      payload: envelope,
      fsync: true,
      stampMs,
      onWriteError: (error, { tempPath }) =>
        new HitlStoreError(`Unable to write HITL store temp file (${tempPath}): ${error?.message ?? error}`, {
          cause: error,
        }),
      onLinkError: (error) =>
        new HitlStoreError(`Unable to publish HITL revision (${target}): ${error?.message ?? error}`, { cause: error }),
    });
    if (!published.ok) return { ok: false, conflict: true };
    // Mandatory post-link highest-revision re-scan.
    const state = this.#readState(requestId);
    const publishingTombstone = nextRecord.status === COMPACTED_STATUS;
    if (state.found && state.revision === nextRevision && state.compacted === publishingTombstone) {
      return { ok: true, revision: nextRevision, path: target };
    }
    if (state.compacted && !publishingTombstone) {
      if (state.revision === nextRevision) {
        try {
          fs.unlinkSync(target);
        } catch {
          // best-effort cleanup of inert dominated file
        }
      }
      return {
        ok: false,
        dominated: true,
        revision: nextRevision,
        maxRevision: state.revision,
        reason: 'compacted',
      };
    }
    if (state.revision > nextRevision) {
      return {
        ok: false,
        dominated: true,
        revision: nextRevision,
        maxRevision: state.revision,
        reason: state.compacted ? 'compacted' : 'revision_conflict',
      };
    }
    return {
      ok: false,
      dominated: true,
      revision: nextRevision,
      reason: 'revision_conflict',
    };
  }

  #mutateRequest(requestId, opNow, evaluate, { retryOnConflict = false } = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    if (!this.#filePath) {
      const state = this.#readMemoryState(requestId);
      if (state.compacted) return { ok: false, reason: 'compacted', record: null };
      const decision = evaluate(state, opNow);
      if (decision.result !== undefined) return decision.result;
      const nextRevision = state.revision + 1;
      this.#publishRevision(requestId, nextRevision, decision.nextRecord);
      return decision.afterSuccess
        ? decision.afterSuccess(decision.nextRecord)
        : { ok: true, record: structuredClone(decision.nextRecord) };
    }
    const state = this.#readState(requestId);
    if (state.compacted) return { ok: false, reason: 'compacted', record: null };
    const decision = evaluate(state, opNow);
    if (decision.result !== undefined) return decision.result;
    const nextRevision = (state.found ? state.revision : 0) + 1;
    const stampMs = isoMs(opNow, Date.now());
    const pub = this.#publishRevision(requestId, nextRevision, decision.nextRecord, stampMs);
    if (pub.ok) {
      this.#afterWrite(opNow);
      return decision.afterSuccess
        ? decision.afterSuccess(decision.nextRecord)
        : { ok: true, record: structuredClone(decision.nextRecord) };
    }
    if (pub.conflict) {
      const reread = this.#readState(requestId);
      if (reread.compacted) {
        return { ok: false, reason: 'compacted', record: null };
      }
      if (!reread.found) {
        return { ok: false, reason: 'conflict', record: null };
      }
      const second = evaluate(reread, opNow);
      if (second.result !== undefined) return second.result;
      if (retryOnConflict) {
        // Bounded single fresh attempt for metadata-only patch updates; status
        // and outcome never change on this path.
        const retryRev = reread.revision + 1;
        const retryPub = this.#publishRevision(requestId, retryRev, second.nextRecord, stampMs);
        if (retryPub.ok) {
          this.#afterWrite(opNow);
          return second.afterSuccess
            ? second.afterSuccess(second.nextRecord)
            : { ok: true, record: structuredClone(second.nextRecord) };
        }
        if (retryPub.dominated) {
          return {
            ok: false,
            reason: retryPub.reason ?? 'revision_conflict',
            record: null,
          };
        }
        if (retryPub.conflict) {
          const third = this.#readState(requestId);
          if (third.compacted) {
            return { ok: false, reason: 'compacted', record: null };
          }
          if (third.found) {
            const last = evaluate(third, opNow);
            if (last.result !== undefined) return last.result;
            return {
              ok: false,
              reason: 'conflict',
              record: normalizeRecord(third.record),
            };
          }
        }
      }
      return {
        ok: false,
        reason: 'conflict',
        record: structuredClone(reread.record),
      };
    }
    if (pub.dominated) {
      return { ok: false, reason: pub.reason ?? 'revision_conflict', record: null };
    }
    return { ok: false, reason: 'conflict', record: null };
  }

  #buildInitialRecord(request, meta, requestId, createdAt, extra = {}) {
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

  #cleanupCompactedLeftovers(rootNames) {
    let cleaned = 0;
    const groups = this.#collectActiveRevisionFiles(rootNames, {
      includeKnownCompacted: true,
    });
    this.#attachMatchingTombstones(groups);
    for (const [groupHash, files] of groups.entries()) {
      if (files.length < 2) continue;
      files.sort(
        (a, b) =>
          a.revision - b.revision ||
          Number(a.isTombstoneDir) - Number(b.isTombstoneDir) ||
          Number(b.isFlat) - Number(a.isFlat),
      );
      const highest = files[files.length - 1];
      const text = this.#readText(highest.file);
      if (text === null) continue;
      // Validate the full tombstone envelope AND filename/payload hash binding
      // before touching any lower revision.
      const parsed = this.#parseRevisionText(text, highest.file, {
        expectedRevision: highest.revision,
        expectedHash: groupHash,
      });
      if (parsed.record.status !== COMPACTED_STATUS) continue;
      const tombstoneRequestId = parsed.record.request_id;
      const toUnlink = [];
      // Validate every lower revision in the group before any unlink so a
      // corrupt/mismatched member fails closed with zero deletions.
      for (const item of files) {
        if (item.file === highest.file) continue;
        if (item.revision > highest.revision) continue;
        const lowerText = this.#readText(item.file);
        if (lowerText === null) continue;
        this.#parseRevisionText(lowerText, item.file, {
          expectedRevision: item.revision,
          expectedHash: groupHash,
          requestedId: tombstoneRequestId,
        });
        toUnlink.push(item.file);
      }
      if (!highest.isTombstoneDir) {
        this.#moveTombstoneToShard(groupHash, highest.revision, highest.file);
      }
      this.#rememberCompactedHash(groupHash);
      for (const lower of toUnlink) {
        if (unlinkBestEffort(lower)) cleaned += 1;
      }
    }
    return cleaned;
  }

  #afterWrite(_opNow, { subjectHash = null } = {}) {
    if (!this.#filePath || !subjectHash) return;
    // Bounded single-subject generation pruning only (touches a single subject
    // shard; never scans active shards or runs compaction on the write path).
    const subjectEntries = this.#listSubjectGenerationEntries(subjectHash);
    if (subjectEntries.length > PRUNE_SUBJECT_GENERATIONS_THRESHOLD) {
      this.#pruneSubjectGenerationsForEntries(subjectEntries, {
        maxPrune: PRUNE_SUBJECT_GENERATIONS_BATCH,
      });
    }
  }

  #compactEligibleRecords(nowMs, opNow, names) {
    const activeGroups = this.#collectActiveRevisionFiles(names);
    if (activeGroups.size <= COMPACT_AFTER_RECORDS) {
      return { compacted: 0, prunedGenerations: 0 };
    }
    const allGroups = this.#readAllRevisionGroups(names);
    const active = new Map();
    for (const [id, state] of allGroups.entries()) {
      if (state.compacted) {
        // Lazily migrate any legacy flat or active-dir tombstone into tombstones/<shard>/.
        if (!state.isTombstoneDir && state.highestFile) {
          this.#moveTombstoneToShard(state.hash, state.revision, state.highestFile);
        }
        continue;
      }
      active.set(id, state);
    }
    let terminalCount = 0;
    for (const state of active.values()) {
      if (TERMINAL_STATUSES.has(state.record.status)) terminalCount += 1;
    }
    if (terminalCount <= COMPACT_AFTER_RECORDS) {
      return { compacted: 0, prunedGenerations: 0 };
    }
    const candidates = [];
    for (const [id, state] of active.entries()) {
      const record = state.record;
      if (!COMPACTION_STATUSES.has(record.status)) continue;
      const updatedMs = isoMs(record.updated_at, NaN);
      if (!Number.isFinite(updatedMs)) continue;
      const age = nowMs - updatedMs;
      if (age < COMPACT_MIN_AGE_MS) continue;
      if (record.status === 'resolved' && age < RESOLVED_COMPACT_MIN_AGE_MS) {
        continue;
      }
      candidates.push({ id, state, updatedMs });
    }
    candidates.sort((left, right) => left.updatedMs - right.updatedMs || left.id.localeCompare(right.id));
    const excess = terminalCount - COMPACT_AFTER_RECORDS;
    let compacted = 0;
    for (const candidate of candidates.slice(0, excess)) {
      const current = this.#readState(candidate.id);
      if (!current.found || current.compacted) continue;
      if (current.record.status !== candidate.state.record.status) continue;
      if (current.record.updated_at !== candidate.state.record.updated_at) {
        continue;
      }
      if (current.revision !== candidate.state.revision) continue;
      if (
        current.revisionSet.length !== candidate.state.revisionSet.length ||
        current.revisionSet.some((value, index) => value !== candidate.state.revisionSet[index])
      ) {
        continue;
      }
      const tombstone = {
        request_id: candidate.id,
        status: COMPACTED_STATUS,
        compacted_at: nowIso(opNow),
      };
      const pub = this.#publishRevision(candidate.id, current.revision + 1, tombstone, nowMs);
      if (!pub.ok) continue;
      const hash = sha256Hex(candidate.id);
      this.#moveTombstoneToShard(hash, current.revision + 1, pub.path);
      this.#rememberCompactedHash(hash);
      compacted += 1;
      const actDir = activeShardDir(this.#storeDirPath, hash);
      for (let rev = 1; rev <= current.revision; rev += 1) {
        const padded = String(rev).padStart(6, '0');
        const filename = `r-${hash}.r${padded}.json`;
        unlinkBestEffort(path.join(actDir, filename));
        unlinkBestEffort(path.join(this.#storeDirPath, filename));
      }
    }
    const prunedGenerations = this.#pruneAllSubjectGenerations(names);
    return { compacted, prunedGenerations };
  }

  /**
   * Explicit background maintenance: sweeps stale orphan `.tmp-*` files,
   * cleans up crash-leftover lower revisions beneath valid tombstones, and
   * compacts eligible terminal records above `COMPACT_AFTER_RECORDS`.
   *
   * Decoupled from the synchronous write path so Fast-ACK callbacks never
   * block on 256-shard scans.
   *
   * @param {{ now?: Date|string|number }} [options]
   */
  maintain({ now } = {}) {
    if (!this.#filePath) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const opNow = now ?? this.#now();
    const names = this.#readdirSafe(this.#storeDirPath);
    if (!names) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const realNowMs = Date.now();
    const nowMs = isoMs(opNow, realNowMs);
    const sweptTemps = sweepOrphanTemps(this.#storeDirPath, names, {
      prefixes: [TMP_FILE_PREFIX],
      nowMs,
      realNowMs,
      maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
      checkOwnerAlive: true,
    });
    const cleanedLeftovers = this.#cleanupCompactedLeftovers(names);
    const { compacted, prunedGenerations } = this.#compactEligibleRecords(nowMs, opNow, names);
    return {
      ok: true,
      compacted,
      swept_temps: sweptTemps,
      cleaned_leftovers: cleanedLeftovers,
      pruned_generations: prunedGenerations,
    };
  }

  /**
   * Alias for `maintain()` for callers expecting an explicit `compact()` API.
   *
   * @param {{ now?: Date|string|number }} [options]
   */
  compact(options = {}) {
    return this.maintain(options);
  }

  // -------------------------------------------------------------------------
  // Legacy clean-cutover migration (write paths / explicit migrate)
  // -------------------------------------------------------------------------

  #migrateWritePath(opNow, { forceLegacyCheck = false } = {}) {
    if (!this.#filePath) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    if (!forceLegacyCheck && this.#legacyAbsent) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    const legacy = this.#readLegacyFile();
    let imported = 0;
    let skipped = 0;
    let failureReason = null;
    if (!legacy) {
      this.#legacyAbsent = true;
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    this.#legacyAbsent = false;
    const existingGroups = this.#collectActiveRevisionFiles(null, {
      includeKnownCompacted: true,
    });
    const existingHashes = new Set(existingGroups.keys());
    for (const [legacyId, raw] of legacy.requests.entries()) {
      if (!raw || typeof raw !== 'object') continue;
      const requestId = typeof raw.request_id === 'string' && raw.request_id !== '' ? raw.request_id : legacyId;
      const hash = sha256Hex(requestId);
      if (existingHashes.has(hash) || this.#hasTombstoneForHash(hash)) {
        skipped += 1;
        continue;
      }
      const record = normalizeLegacyRecord(raw, requestId);
      record.request_id = requestId;
      // Reuse the unified publish path: wx temp + linkSync CAS + mandatory
      // post-link highest-revision/tombstone re-scan (never report dominated
      // rev 1 as an imported success).
      const pub = this.#publishRevision(requestId, 1, record, isoMs(opNow, Date.now()));
      if (pub.ok) {
        imported += 1;
        existingHashes.add(hash);
      } else if (pub.conflict) {
        skipped += 1;
      } else {
        if (failureReason === null) {
          failureReason = pub.reason ?? 'revision_conflict';
        }
        // Avoid retrying the same legacy id later in this pass.
        existingHashes.add(hash);
      }
    }
    if (failureReason !== null) {
      return {
        ok: false,
        reason: failureReason,
        imported,
        skipped,
        legacy_found: true,
      };
    }
    const markerPath = path.join(this.#storeDirPath, '.migration-v2.json');
    if (imported > 0 || !fs.existsSync(markerPath)) {
      this.#writeMigrationMarker(legacy, imported, opNow);
    }
    return { ok: true, imported, skipped, legacy_found: true };
  }

  #writeMigrationMarker(legacy, importedCount, opNow) {
    try {
      publishCasFile({
        dir: this.#storeDirPath,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: true,
        targetPath: path.join(this.#storeDirPath, '.migration-v2.json'),
        payload: {
          version: STORE_VERSION,
          legacy_fingerprint: legacy.fingerprint,
          imported_count: importedCount,
          completed_at: nowIso(opNow),
        },
        fsync: true,
        stampMs: isoMs(opNow, Date.now()),
        linkSync: fs.renameSync,
      });
    } catch {
      // marker is non-authoritative and non-fatal
    }
  }

  /**
   * Explicit clean-cutover migration. Write path; never modifies legacy file.
   */
  migrate() {
    if (!this.#filePath) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    return this.#migrateWritePath(this.#now(), { forceLegacyCheck: true });
  }

  #runWrite(nowValue, fn) {
    const opNow = nowValue ?? this.#now();
    if (this.#filePath) {
      this.#migrateWritePath(opNow);
    }
    return fn(opNow);
  }

  // -------------------------------------------------------------------------
  // Existing write API (immutable revision CAS)
  // -------------------------------------------------------------------------

  register(request, meta = {}, options = {}) {
    const requestId = request?.request_id;
    if (typeof requestId !== 'string' || requestId === '') {
      throw new HitlStoreError('register requires a request with a request_id.');
    }
    const createdAt = meta.created_at ? nowIso(meta.created_at) : nowIso(this.#now());
    return this.#runWrite(options?.now, (opNow) => {
      const result = this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          const record = this.#buildInitialRecord(request, meta, requestId, createdAt);
          return {
            nextRecord: record,
            afterSuccess: (next) => ({
              ok: true,
              created: true,
              record: structuredClone(next),
            }),
          };
        }
        return {
          result: {
            ok: true,
            created: false,
            record: normalizeRecord(state.record),
          },
        };
      });
      if (result.created === undefined) result.created = false;
      return result;
    });
  }

  #allocateSubjectGeneration(subject, requestId, revision, atIso) {
    const subjectHash = sha256Hex(subject);
    for (let attempt = 0; attempt < GENERATION_ALLOC_ATTEMPTS; attempt += 1) {
      const entries = this.#listSubjectGenerationEntries(subjectHash);
      let highest = 0;
      for (const entry of entries) {
        if (entry.generation > highest) highest = entry.generation;
      }
      const generation = highest + 1;
      if (generation > 999999) {
        throw new HitlStoreError('Subject generation limit exceeded.');
      }
      this.#ensureShardDir(SUBJECTS_SUBDIR, subjectHash);
      const target = subjectGenPath(this.#storeDirPath, subject, generation);
      const envelope = {
        store_version: STORE_VERSION,
        generation,
        subject_id: subject,
        request_id: requestId,
        subject_revision: revision,
        created_at: atIso,
      };
      const published = publishCasFile({
        dir: this.#storeDirPath,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: true,
        targetPath: target,
        payload: envelope,
        fsync: true,
        stampMs: isoMs(atIso, Date.now()),
        onWriteError: (error, { tempPath }) =>
          new HitlStoreError(`Unable to write HITL store temp file (${tempPath}): ${error?.message ?? error}`, {
            cause: error,
          }),
        onLinkError: (error) =>
          new HitlStoreError(`Unable to publish subject generation (${target}): ${error?.message ?? error}`, {
            cause: error,
          }),
      });
      if (published.ok) return generation;
    }
    throw new HitlStoreError('Unable to allocate a unique subject generation after bounded retries.');
  }

  #parseSubjectGenerationFile(file) {
    const text = this.#readText(file);
    if (text === null) return null;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new HitlStoreError(`HITL subject generation file is corrupt (${file}); refusing to read.`, {
        cause: error,
      });
    }
    const basename = path.basename(file);
    const match = SUBJECT_GEN_FILE_RE.exec(basename);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.store_version !== STORE_VERSION ||
      !match ||
      !Number.isInteger(parsed.generation) ||
      parsed.generation !== Number(match[2]) ||
      typeof parsed.subject_id !== 'string' ||
      sha256Hex(parsed.subject_id) !== match[1] ||
      typeof parsed.request_id !== 'string' ||
      parsed.request_id === ''
    ) {
      throw new HitlStoreError(`HITL subject generation file is corrupt (${file}); invalid envelope.`);
    }
    return parsed;
  }

  #listSubjectGenerationEntries(subjectHash, rootNamesOverride = null) {
    const prefix = `s-${subjectHash}.g`;
    const byGen = new Map();
    const scan = (scanDir, names, isFlat) => {
      if (!names) return;
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const match = SUBJECT_GEN_FILE_RE.exec(name);
        if (!match || match[1] !== subjectHash) continue;
        const generation = Number(match[2]);
        const existing = byGen.get(generation);
        if (!existing || (!isFlat && existing.isFlat)) {
          byGen.set(generation, {
            name,
            file: path.join(scanDir, name),
            generation,
            isFlat,
          });
        }
      }
    };
    const subDir = subjectShardDir(this.#storeDirPath, subjectHash);
    scan(subDir, this.#readdirSafe(subDir), false);
    const rootNames = rootNamesOverride ?? this.#readdirSafe(this.#storeDirPath);
    scan(this.#storeDirPath, rootNames, true);
    return [...byGen.values()];
  }

  #pruneSubjectGenerationsForEntries(entries, { maxPrune = Infinity, rootNames = null } = {}) {
    if (!entries || entries.length <= 1) return 0;
    const descending = [...entries].sort((a, b) => b.generation - a.generation);
    // Find the highest bound Gmax in descending order, stopping immediately once
    // found so we avoid scanning/parsing lower generations unnecessarily.
    let gmax = 0;
    let gmaxSubject = null;
    let gmaxIndex = -1;
    for (let i = 0; i < descending.length; i += 1) {
      const entry = descending[i];
      const envelope = this.#parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      const subjectId = envelope.subject_id;
      const state = this.#readState(envelope.request_id, rootNames);
      if (!state.found || state.compacted) continue;
      if (state.record.subject_generation !== envelope.generation) continue;
      const recordSubject = state.record.subject_id ?? state.record.request?.subject_id ?? null;
      if (recordSubject !== subjectId) continue;
      gmax = envelope.generation;
      gmaxSubject = subjectId;
      gmaxIndex = i;
      break;
    }
    if (gmax <= 0 || gmaxIndex < 0) return 0;
    let pruned = 0;
    for (let i = gmaxIndex + 1; i < descending.length && pruned < maxPrune; i += 1) {
      const entry = descending[i];
      if (entry.generation >= gmax) continue;
      const envelope = this.#parseSubjectGenerationFile(entry.file);
      if (!envelope || envelope.subject_id !== gmaxSubject) continue;
      // Only prune generation files strictly below bound Gmax whose request is
      // terminal or compacted. Active bound Gmax and unbound crash-window
      // orphans at or above Gmax are preserved per Rule A.
      const state = this.#readState(envelope.request_id, rootNames);
      const prunable = state.compacted || (state.found && TERMINAL_STATUSES.has(state.record.status));
      if (!prunable) continue;
      try {
        fs.unlinkSync(entry.file);
        pruned += 1;
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // best-effort pruning on write path
        }
      }
    }
    return pruned;
  }

  #pruneAllSubjectGenerations(rootNamesOverride = null) {
    let totalPruned = 0;
    const bySubject = new Map();
    const scan = (scanDir, names) => {
      if (!names) return;
      for (const name of names) {
        if (!name.startsWith('s-')) continue;
        const match = SUBJECT_GEN_FILE_RE.exec(name);
        if (!match) continue;
        const subjectHash = match[1];
        if (!bySubject.has(subjectHash)) bySubject.set(subjectHash, []);
        bySubject.get(subjectHash).push({
          name,
          file: path.join(scanDir, name),
          generation: Number(match[2]),
        });
      }
    };
    const subjectsRoot = path.join(this.#storeDirPath, SUBJECTS_SUBDIR);
    const shards = this.#readdirSafe(subjectsRoot);
    if (shards) {
      for (const shard of shards) {
        if (!SHARD_DIR_RE.test(shard)) continue;
        const shardDir = path.join(subjectsRoot, shard);
        scan(shardDir, this.#readdirSafe(shardDir));
      }
    }
    const rootNames = rootNamesOverride ?? this.#readdirSafe(this.#storeDirPath);
    scan(this.#storeDirPath, rootNames);
    for (const entries of bySubject.values()) {
      if (entries.length <= 1) continue;
      totalPruned += this.#pruneSubjectGenerationsForEntries(entries);
    }
    return totalPruned;
  }

  #computeBoundGmax(subject) {
    const subjectHash = sha256Hex(subject);
    const entries = this.#listSubjectGenerationEntries(subjectHash);
    entries.sort((a, b) => b.generation - a.generation);
    for (const entry of entries) {
      const envelope = this.#parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      if (envelope.subject_id !== subject) continue;
      const state = this.#readState(envelope.request_id);
      if (!state.found || state.compacted) continue;
      if (state.record.subject_generation !== envelope.generation) continue;
      const recordSubject = state.record.subject_id ?? state.record.request?.subject_id ?? null;
      if (recordSubject !== subject) continue;
      return {
        generation: envelope.generation,
        requestId: state.record.request_id,
      };
    }
    return { generation: 0, requestId: null };
  }

  #invalidateOlderGenerations(subject, gmax, excludeRequestId, supersededBy, reason, atIso) {
    if (!Number.isInteger(gmax) || gmax <= 0) return [];
    // Rule A: collect every allocated subject-generation envelope for this
    // subject (`request_id -> max generation`). An unbound candidate
    // (subject_generation null/absent) with an allocated generation >= gmax
    // may be a crash-window orphan and MUST NOT be invalidated by a lower
    // binder. Legacy unbound records with no envelope at or above gmax stay
    // invalidatable.
    const subjectHash = sha256Hex(subject);
    const allocatedByRequest = new Map();
    const candidateIds = new Set();
    const dirNames = this.#readdirSafe(this.#storeDirPath) ?? [];
    const subjectEntries = this.#listSubjectGenerationEntries(subjectHash, dirNames);
    for (const entry of subjectEntries) {
      const envelope = this.#parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      if (envelope.subject_id !== subject) continue;
      candidateIds.add(envelope.request_id);
      if (envelope.generation >= gmax) {
        const existing = allocatedByRequest.get(envelope.request_id) ?? 0;
        if (envelope.generation > existing) {
          allocatedByRequest.set(envelope.request_id, envelope.generation);
        }
      }
    }
    const otherCandidateIds = [...candidateIds]
      .filter((id) => id !== excludeRequestId)
      .sort((left, right) => left.localeCompare(right));
    const useTargetedCandidates = subjectEntries.length > 0 && (gmax > 1 || otherCandidateIds.length > 0);
    let ordered;
    if (useTargetedCandidates) {
      const activeShardNames =
        otherCandidateIds.length > 4
          ? new Set(this.#readdirSafe(path.join(this.#storeDirPath, ACTIVE_SUBDIR)) ?? [])
          : null;
      ordered = otherCandidateIds.map(
        (id) => /** @type {[string, any]} */ ([id, this.#readActiveCandidateState(id, dirNames, activeShardNames)]),
      );
    } else {
      ordered = [...this.#readAllActiveStates(dirNames).entries()].sort(([left], [right]) => left.localeCompare(right));
    }
    const invalidated = [];
    for (const [id, initialState] of ordered) {
      if (id === excludeRequestId) continue;
      let state = initialState;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!state || !state.found || state.compacted) break;
        const record = state.record;
        if (id === excludeRequestId || record.request_id === excludeRequestId) {
          break;
        }
        const recordSubject = record.subject_id ?? record.request?.subject_id;
        if (recordSubject !== subject) break;
        if (record.status !== 'pending' && record.status !== 'processing') break;
        const bound = Number.isInteger(record.subject_generation) ? record.subject_generation : null;
        if (bound === null && (allocatedByRequest.get(id) ?? allocatedByRequest.get(record.request_id) ?? 0) >= gmax) {
          // Rule A: allocated envelope at/above gmax (crash-window orphan).
          break;
        }
        const boundOrZero = bound ?? 0;
        if (boundOrZero >= gmax) break;
        const next = structuredClone(record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = atIso;
        next.invalidated_reason = reason;
        next.superseded_by = supersededBy;
        next.updated_at = atIso;
        const pub = this.#publishRevision(id, state.revision + 1, next, isoMs(atIso, Date.now()));
        if (pub.ok) {
          invalidated.push({
            request_id: id,
            message_id: record.message_id ?? null,
            chat_id: record.chat_id ?? null,
            request: structuredClone(record.request),
            record: structuredClone(next),
          });
          break;
        }
        if (pub.dominated) break;
        state = this.#readState(id);
      }
    }
    return invalidated;
  }

  #finalRecord(requestId, fallback) {
    const state = this.#readState(requestId);
    if (state.found && !state.compacted) return normalizeRecord(state.record);
    return fallback ? structuredClone(fallback) : null;
  }

  #registerAndSupersedeMemory({ requestId, request, meta, subject, createdAt, atIso, reasonValue }) {
    let state = this.#readMemoryState(requestId);
    let created = false;
    if (state.compacted) {
      return { ok: false, reason: 'compacted', created: false, record: null, superseded: [] };
    }
    if (state.found) {
      if (Number.isInteger(state.record.subject_generation)) {
        const G = state.record.subject_generation;
        const superseded = this.#memoryInvalidateOlder(
          subject,
          G,
          requestId,
          state.record.request_id,
          reasonValue,
          atIso,
        );
        return {
          ok: true,
          created: false,
          record: structuredClone(state.record),
          superseded,
        };
      }
      // Unbound (non-integer subject_generation): pending/invalidated are
      // normalized to pending, processing is preserved verbatim, and any
      // other terminal state aborts without overwriting.
      const status = state.record.status;
      if (status !== 'pending' && status !== 'processing' && status !== 'invalidated') {
        return { ok: true, created: false, record: structuredClone(state.record), superseded: [] };
      }
    } else {
      const initial = this.#buildInitialRecord(request, meta, requestId, createdAt, {
        subject_id: subject,
        subject_generation: null,
      });
      this.#memory.set(requestId, { revision: 1, record: structuredClone(initial) });
      state = this.#readMemoryState(requestId);
      created = true;
    }
    const previous = this.#memoryGeneration.get(subject) ?? 0;
    const G = previous + 1;
    this.#memoryGeneration.set(subject, G);
    let allocations = this.#memoryAllocations.get(subject);
    if (!allocations) {
      allocations = new Map();
      this.#memoryAllocations.set(subject, allocations);
    }
    if (G > (allocations.get(requestId) ?? 0)) allocations.set(requestId, G);
    const bound = prepareUnboundBindRecord(state.record);
    bound.subject_generation = G;
    bound.updated_at = atIso;
    this.#memory.set(requestId, { revision: state.revision + 1, record: bound });
    let gmax = 0;
    let gmaxRequestId = null;
    for (const [id] of this.#memory.entries()) {
      const candidate = this.#readMemoryState(id);
      if (!candidate.found || candidate.compacted) continue;
      if (!Number.isInteger(candidate.record.subject_generation)) continue;
      const candidateSubject = candidate.record.subject_id ?? candidate.record.request?.subject_id;
      if (candidateSubject !== subject) continue;
      if (candidate.record.subject_generation > gmax) {
        gmax = candidate.record.subject_generation;
        gmaxRequestId = candidate.record.request_id;
      }
    }
    let finalRecord = bound;
    if (gmax > G) {
      const current = this.#readMemoryState(requestId);
      if (current.found && (current.record.status === 'pending' || current.record.status === 'processing')) {
        const next = structuredClone(current.record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = atIso;
        next.invalidated_reason = reasonValue;
        next.superseded_by = gmaxRequestId;
        next.updated_at = atIso;
        this.#memory.set(requestId, {
          revision: current.revision + 1,
          record: next,
        });
        finalRecord = next;
      }
    }
    const threshold = gmax > 0 ? gmax : G;
    const superseded = this.#memoryInvalidateOlder(
      subject,
      threshold,
      requestId,
      gmaxRequestId ?? requestId,
      reasonValue,
      atIso,
    );
    const latest = this.#readMemoryState(requestId);
    return {
      ok: true,
      created,
      record: latest.found ? structuredClone(latest.record) : structuredClone(finalRecord),
      superseded,
    };
  }

  #memoryInvalidateOlder(subject, gmax, excludeRequestId, supersededBy, reason, atIso) {
    const invalidated = [];
    const ids = [...this.#memory.keys()].sort((a, b) => a.localeCompare(b));
    for (const id of ids) {
      if (id === excludeRequestId) continue;
      const state = this.#readMemoryState(id);
      if (!state.found || state.compacted) continue;
      const record = state.record;
      if (record.request_id === excludeRequestId) continue;
      const recordSubject = record.subject_id ?? record.request?.subject_id;
      if (recordSubject !== subject) continue;
      if (record.status !== 'pending' && record.status !== 'processing') continue;
      const bound = Number.isInteger(record.subject_generation) ? record.subject_generation : null;
      if (bound === null) {
        const allocations = this.#memoryAllocations.get(subject);
        const allocated = allocations?.get(id) ?? 0;
        if (allocated >= gmax) continue; // Rule A crash-window orphan
      }
      const boundOrZero = bound ?? 0;
      if (boundOrZero >= gmax) continue;
      const next = structuredClone(record);
      next.status = 'invalidated';
      next.processing = null;
      next.invalidated_at = atIso;
      next.invalidated_reason = reason;
      next.superseded_by = supersededBy;
      next.updated_at = atIso;
      this.#memory.set(id, { revision: state.revision + 1, record: next });
      invalidated.push({
        request_id: id,
        message_id: record.message_id ?? null,
        chat_id: record.chat_id ?? null,
        request: structuredClone(record.request),
        record: structuredClone(next),
      });
    }
    return invalidated;
  }

  #registerAndSupersedeDisk({ requestId, request, meta, subject, revision, createdAt, atIso, opNow, reasonValue }) {
    let created = false;
    let currentState;
    const initial = this.#buildInitialRecord(request, meta, requestId, createdAt, {
      subject_id: subject,
      subject_generation: null,
    });
    const stampMs = isoMs(opNow, Date.now());
    const pub1 = this.#publishRevision(requestId, 1, initial, stampMs);
    if (pub1.ok) {
      created = true;
      currentState = {
        found: true,
        compacted: false,
        revision: 1,
        record: initial,
        revisionSet: [1],
      };
    } else if (pub1.conflict) {
      const st = this.#readState(requestId);
      if (st.compacted) {
        this.#afterWrite(opNow);
        return { ok: false, reason: 'compacted', created: false, record: null, superseded: [] };
      }
      if (!st.found) {
        return { ok: false, reason: 'conflict', created: false, record: null, superseded: [] };
      }
      if (Number.isInteger(st.record.subject_generation)) {
        const GExisting = st.record.subject_generation;
        const superseded = this.#invalidateOlderGenerations(
          subject,
          GExisting,
          requestId,
          st.record.request_id,
          reasonValue,
          atIso,
        );
        this.#afterWrite(opNow);
        return {
          ok: true,
          created: false,
          record: this.#finalRecord(requestId, st.record),
          superseded,
        };
      }
      if (st.record.subject_generation === null || st.record.subject_generation === undefined) {
        const status = st.record.status;
        if (status !== 'pending' && status !== 'processing' && status !== 'invalidated') {
          return {
            ok: true,
            created: false,
            record: normalizeRecord(st.record),
            superseded: [],
          };
        }
        currentState = st;
      } else {
        return {
          ok: false,
          reason: 'conflict',
          created: false,
          record: normalizeRecord(st.record),
          superseded: [],
        };
      }
    } else {
      return {
        ok: false,
        reason: pub1.reason ?? 'revision_conflict',
        created: false,
        record: null,
        superseded: [],
      };
    }

    const generation = this.#allocateSubjectGeneration(subject, requestId, revision, atIso);
    let bindRecord = currentState.record;
    let bindRevision = currentState.revision;
    let chosenGeneration = null;
    let boundRecord = null;
    let adoptedExisting = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Rule B bind normalization: pending/invalidated unbound candidates are
      // normalized to a clean pending bind (no invalidation fields);
      // processing preserves its status and processing payload verbatim while
      // only subject_generation/updated_at are published.
      const next = prepareUnboundBindRecord(bindRecord);
      next.subject_generation = generation;
      next.updated_at = atIso;
      const pubBind = this.#publishRevision(requestId, bindRevision + 1, next, stampMs);
      if (pubBind.ok) {
        chosenGeneration = generation;
        boundRecord = next;
        break;
      }
      if (pubBind.dominated) {
        this.#afterWrite(opNow);
        return {
          ok: false,
          reason: pubBind.reason ?? 'revision_conflict',
          created,
          record: null,
          superseded: [],
        };
      }
      const st = this.#readState(requestId);
      if (st.compacted) {
        this.#afterWrite(opNow);
        return { ok: false, reason: 'compacted', created, record: null, superseded: [] };
      }
      if (!st.found) {
        return { ok: false, reason: 'conflict', created, record: null, superseded: [] };
      }
      if (Number.isInteger(st.record.subject_generation)) {
        chosenGeneration = st.record.subject_generation;
        boundRecord = st.record;
        adoptedExisting = true;
        break;
      }
      const rereadStatus = st.record.status;
      if (rereadStatus !== 'pending' && rereadStatus !== 'processing' && rereadStatus !== 'invalidated') {
        // Terminal non-invalidation state (resolved/applied/failed/cancelled/
        // expired/compacted): abort without overwriting, liveness resumes on
        // the record's terminal status.
        return {
          ok: true,
          created,
          record: normalizeRecord(st.record),
          superseded: [],
        };
      }
      bindRecord = st.record;
      bindRevision = st.revision;
    }
    if (chosenGeneration === null) {
      const st = this.#readState(requestId);
      return {
        ok: false,
        reason: 'conflict',
        created,
        record: st.found && !st.compacted ? normalizeRecord(st.record) : null,
        superseded: [],
      };
    }
    if (adoptedExisting) {
      const superseded = this.#invalidateOlderGenerations(
        subject,
        chosenGeneration,
        requestId,
        boundRecord.request_id,
        reasonValue,
        atIso,
      );
      this.#afterWrite(opNow);
      return {
        ok: true,
        created,
        record: this.#finalRecord(requestId, boundRecord),
        superseded,
      };
    }

    const gmaxInfo = this.#computeBoundGmax(subject);
    const Gmax = gmaxInfo.generation;
    const gmaxRequestId = gmaxInfo.requestId;
    if (Gmax > chosenGeneration) {
      const selfState = this.#readState(requestId);
      if (
        selfState.found &&
        !selfState.compacted &&
        (selfState.record.status === 'pending' || selfState.record.status === 'processing')
      ) {
        const nextSelf = structuredClone(selfState.record);
        nextSelf.status = 'invalidated';
        nextSelf.processing = null;
        nextSelf.invalidated_at = atIso;
        nextSelf.invalidated_reason = reasonValue;
        nextSelf.superseded_by = gmaxRequestId;
        nextSelf.updated_at = atIso;
        const pubSelf = this.#publishRevision(requestId, selfState.revision + 1, nextSelf, stampMs);
        if (pubSelf.ok) {
          boundRecord = nextSelf;
        } else {
          const reread = this.#readState(requestId);
          if (reread.found && !reread.compacted) {
            boundRecord = reread.record;
          }
        }
      }
    }
    const threshold = Gmax > 0 ? Gmax : chosenGeneration;
    const superseded = this.#invalidateOlderGenerations(
      subject,
      threshold,
      requestId,
      gmaxRequestId ?? requestId,
      reasonValue,
      atIso,
    );
    this.#afterWrite(opNow, { subjectHash: sha256Hex(subject) });
    return {
      ok: true,
      created,
      record: this.#finalRecord(requestId, boundRecord),
      superseded,
    };
  }

  /**
   * Register-first subject supersede with bound-only `Gmax`.
   *
   * @param {object} request normalized DecisionRequest
   * @param {{message_id?: string, chat_id?: string, created_at?: string}} [meta]
   * @param {{now?: Date|string|number, reason?: string}} [options]
   * @returns {{ok: boolean, created: boolean, record: object|null, superseded: object[]}}
   */
  registerAndSupersede(request, meta = {}, options = {}) {
    const { now, reason } = options ?? {};
    const requestId = request?.request_id;
    if (typeof requestId !== 'string' || requestId === '') {
      throw new HitlStoreError('register requires a request with a request_id.');
    }
    const createdAt = meta.created_at ? nowIso(meta.created_at) : nowIso(this.#now());
    const reasonValue = cleanSingleLine(reason, 'reason', '对象版本已更新');
    const subject = cleanSingleLine(request.subject_id, 'subject_id');
    const revision = cleanSingleLine(request.subject_revision, 'subject_revision');
    const atIso = nowIso(now ?? createdAt);
    return this.#runWrite(now, (opNow) => {
      if (subject === null || revision === null) {
        const result = this.#mutateRequest(requestId, opNow, (state) => {
          if (!state.found) {
            const record = this.#buildInitialRecord(request, meta, requestId, createdAt);
            return {
              nextRecord: record,
              afterSuccess: (next) => ({
                ok: true,
                created: true,
                record: structuredClone(next),
              }),
            };
          }
          return {
            result: {
              ok: true,
              created: false,
              record: normalizeRecord(state.record),
            },
          };
        });
        return {
          ok: result.ok,
          ...(result.reason ? { reason: result.reason } : {}),
          created: result.created === true,
          record: result.record ?? null,
          superseded: [],
        };
      }
      if (!this.#filePath) {
        return this.#registerAndSupersedeMemory({
          requestId,
          request,
          meta,
          subject,
          createdAt,
          atIso,
          reasonValue,
        });
      }
      return this.#registerAndSupersedeDisk({
        requestId,
        request,
        meta,
        subject,
        revision,
        createdAt,
        atIso,
        opNow,
        reasonValue,
      });
    });
  }

  resolve(requestId, resolution, now = this.#now()) {
    return this.#runWrite(now, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('resolve', state.record);
        if (terminal) return { result: terminal };
        if (this.isExpired(state.record, opNow)) {
          const next = structuredClone(state.record);
          next.status = 'expired';
          next.expired_reason = 'expires_at passed before resolution';
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: false,
              reason: 'expired',
              record: structuredClone(record),
            }),
          };
        }
        const next = structuredClone(state.record);
        next.status = 'resolved';
        next.resolution = resolution ?? null;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  reclaimStaleProcessing(now = this.#now(), { leaseMs = undefined, requestId = undefined } = {}) {
    const explicitLease = leaseMs === undefined ? undefined : validateLeaseMs(leaseMs);
    return this.#runWrite(now, (opNow) => {
      const at = nowIso(opNow);
      const tryReclaim = (id, state) => {
        if (!state || !state.found || state.compacted) return false;
        if (state.record.status !== 'processing') return false;
        const isStale =
          explicitLease === undefined
            ? this.#isStaleInternal(state.record, opNow)
            : this.#isStaleInternal(state.record, opNow, explicitLease);
        if (!isStale) return false;
        const next = structuredClone(state.record);
        next.status = 'pending';
        next.processing = null;
        next.last_recovered_at = at;
        next.updated_at = at;
        const pub = this.#publishRevision(id, state.revision + 1, next, isoMs(opNow, Date.now()));
        return pub.ok;
      };
      if (requestId !== undefined && requestId !== null) {
        if (typeof requestId !== 'string' || requestId === '') return [];
        const state = this.#readState(requestId);
        const reclaimed = tryReclaim(requestId, state) ? [requestId] : [];
        if (reclaimed.length > 0) this.#afterWrite(opNow);
        return reclaimed;
      }
      const active = this.#readAllActiveStates();
      const ids = [...active.keys()].sort((a, b) => a.localeCompare(b));
      const reclaimed = [];
      for (const id of ids) {
        if (tryReclaim(id, active.get(id))) {
          reclaimed.push(id);
        }
      }
      if (reclaimed.length > 0) this.#afterWrite(opNow);
      return reclaimed;
    });
  }

  invalidate(requestId, { reason = undefined, superseded_by: supersededBy = undefined, now = undefined } = {}) {
    return this.#runWrite(now, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('invalidate', state.record);
        if (terminal) return { result: terminal };
        // Input validation runs only after existence/terminal guards (REQ-TRI-003).
        const reasonValue = cleanSingleLine(reason, 'reason');
        const supersededByValue = cleanSingleLine(supersededBy, 'superseded_by');
        if (state.record.status === 'processing' && !this.#isStaleInternal(state.record, opNow)) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = nowIso(opNow);
        next.invalidated_reason = reasonValue;
        next.superseded_by = supersededByValue;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  cancel(requestId, { reason = undefined, now = undefined } = {}) {
    return this.#runWrite(now, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('cancel', state.record);
        if (terminal) return { result: terminal };
        // Input validation runs only after existence/terminal guards (REQ-TRI-003).
        const reasonValue = cleanSingleLine(reason, 'reason');
        if (state.record.status === 'processing' && !this.#isStaleInternal(state.record, opNow)) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'cancelled';
        next.processing = null;
        next.cancelled_at = nowIso(opNow);
        next.cancelled_reason = reasonValue;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  invalidateSuperseded(
    subjectId,
    currentRevision,
    { superseded_by: supersededBy = undefined, reason = undefined, now = undefined } = {},
  ) {
    return this.#runWrite(now, (opNow) => {
      const reasonValue = cleanSingleLine(reason, 'reason', 'superseded');
      const supersededByValue = cleanSingleLine(supersededBy, 'superseded_by');
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return [];
      if (typeof currentRevision !== 'string' || currentRevision.trim() === '') {
        return [];
      }
      const subject = subjectId.trim();
      const revision = currentRevision.trim();
      const at = now ?? this.#now();
      const atIso = nowIso(at);
      let ordered;
      if (this.#filePath) {
        const dirNames = this.#readdirSafe(this.#storeDirPath) ?? [];
        const subjectEntries = this.#listSubjectGenerationEntries(sha256Hex(subject), dirNames);
        const candidateIds = new Set();
        for (const entry of subjectEntries) {
          const envelope = this.#parseSubjectGenerationFile(entry.file);
          if (!envelope || envelope.subject_id !== subject) continue;
          candidateIds.add(envelope.request_id);
        }
        if (candidateIds.size > 0) {
          const sortedIds = [...candidateIds].sort((left, right) => left.localeCompare(right));
          const activeShardNames =
            sortedIds.length > 4
              ? new Set(this.#readdirSafe(path.join(this.#storeDirPath, ACTIVE_SUBDIR)) ?? [])
              : null;
          ordered = [];
          for (const id of sortedIds) {
            if (supersededByValue && id === supersededByValue) continue;
            const state = this.#readActiveCandidateState(id, dirNames, activeShardNames);
            if (state.found && !state.compacted) {
              ordered.push([id, state]);
            }
          }
        } else {
          const active = this.#readAllActiveStates(dirNames);
          ordered = [...active.entries()].sort(([left], [right]) => left.localeCompare(right));
        }
      } else {
        const active = this.#readAllActiveStates();
        ordered = [...active.entries()].sort(([left], [right]) => left.localeCompare(right));
      }
      const invalidated = [];
      for (const [id, initialState] of ordered) {
        if (supersededByValue && id === supersededByValue) continue;
        let state = initialState;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (!state || !state.found || state.compacted) break;
          const record = state.record;
          if (supersededByValue && record.request_id === supersededByValue) break;
          if (record.request?.subject_id !== subject) break;
          const recordRevision =
            typeof record.request?.subject_revision === 'string' ? record.request.subject_revision.trim() : null;
          if (recordRevision === revision) break;
          if (record.status !== 'pending' && record.status !== 'processing') break;
          if (record.status === 'processing' && !this.#isStaleInternal(record, at)) {
            break;
          }
          const next = structuredClone(record);
          next.status = 'invalidated';
          next.processing = null;
          next.invalidated_at = atIso;
          next.invalidated_reason = reasonValue;
          next.superseded_by = supersededByValue ?? null;
          next.updated_at = atIso;
          const pub = this.#publishRevision(id, state.revision + 1, next, isoMs(at, Date.now()));
          if (pub.ok) {
            invalidated.push({
              request_id: id,
              message_id: record.message_id ?? null,
              chat_id: record.chat_id ?? null,
              request: structuredClone(record.request),
              record: structuredClone(next),
            });
            break;
          }
          if (pub.dominated) break;
          state = this.#readState(id);
        }
      }
      if (invalidated.length > 0) this.#afterWrite(opNow);
      return invalidated;
    });
  }

  beginProcessing(requestId, processing = {}, now = this.#now()) {
    return this.#runWrite(now, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('beginProcessing', state.record);
        if (terminal) return { result: terminal };
        if (state.record.status === 'expired' || this.isExpired(state.record, opNow)) {
          const next = structuredClone(state.record);
          next.status = 'expired';
          next.expired_reason = 'expires_at passed before processing';
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: false,
              reason: 'expired',
              record: structuredClone(record),
            }),
          };
        }
        if (state.record.status === 'processing' && !this.#isStaleInternal(state.record, opNow)) {
          return {
            result: {
              ok: false,
              reason: 'already_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const startedAt = processing.started_at ? nowIso(processing.started_at) : nowIso(opNow);
        const startedAtMs = isoMs(startedAt, isoMs(opNow, Date.now()));
        const leaseExpiresAt = new Date(startedAtMs + this.#processingLeaseMs).toISOString();
        const next = structuredClone(state.record);
        next.status = 'processing';
        next.processing = {
          lease_id: randomUUID(),
          operator_id: processing.operator_id ?? null,
          event_id: processing.event_id ?? null,
          choice_id: processing.choice_id ?? null,
          choice_label: processing.choice_label ?? null,
          input_text: processing.input_text ?? '',
          started_at: startedAt,
          lease_expires_at: leaseExpiresAt,
        };
        next.last_error = null;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  #leaseMatches(record, expectedLeaseId) {
    const currentLeaseId = record?.processing?.lease_id;
    if (currentLeaseId !== undefined && currentLeaseId !== null) {
      return expectedLeaseId === currentLeaseId;
    }
    return expectedLeaseId === undefined;
  }

  /**
   * @param {string} requestId
   * @param {any} resolution
   * @param {Record<string, any> | string} [options]
   */
  commitResolved(requestId, resolution, options = {}) {
    const expectedLeaseId = leaseIdFrom(options);
    const optionNow = options && typeof options === 'object' ? options.now : undefined;
    return this.#runWrite(optionNow, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('commitResolved', state.record);
        if (terminal) return { result: terminal };
        if (state.record.status !== 'processing') {
          return {
            result: {
              ok: false,
              reason: 'not_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (!this.#leaseMatches(state.record, expectedLeaseId)) {
          return {
            result: {
              ok: false,
              reason: 'lease_mismatch',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'resolved';
        next.resolution = resolution ?? null;
        next.processing = null;
        next.updated_at = nowIso(optionNow ?? opNow);
        return { nextRecord: next };
      }),
    );
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any> | string} [options]
   * @param {Record<string, any> | string} [extra]
   */
  rollbackPending(requestId, options = {}, extra = {}) {
    let reason = null;
    let expectedLeaseId;
    let optionNow;
    if (typeof options === 'string') {
      expectedLeaseId = options;
      const extraObj = extra && typeof extra === 'object' ? extra : {};
      reason = extraObj.reason ?? null;
      optionNow = extraObj.now;
    } else {
      const normalized = options ?? {};
      reason = normalized.reason ?? null;
      optionNow = normalized.now;
      if (Object.hasOwn(normalized, 'lease_id')) {
        expectedLeaseId = normalized.lease_id;
      } else if (typeof extra === 'string') {
        expectedLeaseId = extra;
      } else if (extra && typeof extra === 'object' && Object.hasOwn(extra, 'lease_id')) {
        expectedLeaseId = extra.lease_id;
      }
    }
    return this.#runWrite(optionNow, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('rollbackPending', state.record);
        if (terminal) return { result: terminal };
        if (state.record.status !== 'processing') {
          return {
            result: {
              ok: false,
              reason: 'not_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (!this.#leaseMatches(state.record, expectedLeaseId)) {
          return {
            result: {
              ok: false,
              reason: 'lease_mismatch',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'pending';
        next.processing = null;
        next.last_error = reason;
        next.updated_at = nowIso(optionNow ?? opNow);
        return { nextRecord: next };
      }),
    );
  }

  markExpired(requestId, reason = 'expired', now = this.#now()) {
    return this.#runWrite(now, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('markExpired', state.record);
        if (terminal) return { result: terminal };
        const next = structuredClone(state.record);
        next.status = 'expired';
        next.expired_reason = reason;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Slice 2: tri-state execution receipts (resolved -> applied | failed)
  // -------------------------------------------------------------------------

  #scrubFreeText(value, maxLength) {
    if (value === undefined || value === null) {
      return { ok: true, value: null };
    }
    if (typeof value !== 'string') return { ok: false };
    // Scrub BEFORE any length or control-character validation (F9).
    let text = redactSensitiveText(value);
    if (this.#scrubber) {
      let candidate;
      try {
        candidate = this.#scrubber(text);
      } catch {
        return { ok: false };
      }
      if (typeof candidate !== 'string') return { ok: false };
      text = candidate;
    }
    if (text.length > maxLength) return { ok: false };
    if (SINGLE_LINE_CONTROL_RE.test(text)) return { ok: false };
    const trimmed = text.trim();
    if (trimmed === '') return { ok: false };
    return { ok: true, value: trimmed };
  }

  #validateExecution(execution) {
    if (!execution || typeof execution !== 'object' || Array.isArray(execution)) {
      return { ok: false };
    }
    if (!EXECUTION_OUTCOMES.has(execution.outcome)) return { ok: false };
    const summary = this.#scrubFreeText(execution.summary, SUMMARY_MAX_CHARS);
    if (!summary.ok) return { ok: false };
    const reportedBy = this.#scrubFreeText(execution.reported_by, REPORTED_BY_MAX_CHARS);
    if (!reportedBy.ok) return { ok: false };
    let executionId = null;
    if (execution.execution_id !== undefined && execution.execution_id !== null) {
      if (typeof execution.execution_id !== 'string' || !EXECUTION_ID_RE.test(execution.execution_id)) {
        return { ok: false };
      }
      executionId = execution.execution_id;
    }
    return {
      ok: true,
      value: {
        outcome: execution.outcome,
        summary: summary.value,
        execution_id: executionId,
        reported_by: reportedBy.value,
      },
    };
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [execution]
   */
  recordExecution(requestId, execution = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    const executionNow =
      execution && typeof execution === 'object' && !Array.isArray(execution) ? execution.now : undefined;
    return this.#runWrite(executionNow, (opNow) =>
      this.#mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const current = state.record;
        const status = current.status;
        if (status === 'applied' || status === 'failed') {
          const existingId = current.execution?.execution_id ?? null;
          const raw = execution && typeof execution === 'object' && !Array.isArray(execution) ? execution : null;
          const rawOutcome = raw ? raw.outcome : undefined;
          const rawId = raw && raw.execution_id !== undefined && raw.execution_id !== null ? raw.execution_id : null;
          if (rawOutcome === 'applied' || rawOutcome === 'failed') {
            if (rawOutcome !== status) {
              return {
                result: {
                  ok: false,
                  reason: status === 'applied' ? 'already_applied' : 'already_failed',
                  record: normalizeRecord(current),
                },
              };
            }
            if (rawId === existingId) {
              return {
                result: {
                  ok: true,
                  idempotent: true,
                  already: true,
                  record: normalizeRecord(current),
                },
              };
            }
            return {
              result: {
                ok: false,
                reason: 'execution_conflict',
                record: normalizeRecord(current),
              },
            };
          }
          return {
            result: {
              ok: false,
              reason: status === 'applied' ? 'already_applied' : 'already_failed',
              record: normalizeRecord(current),
            },
          };
        }
        if (status === 'resolved') {
          // Exception (a) needs input validation; existence/terminal guards
          // already ran above (REQ-TRI-003).
          const validated = this.#validateExecution(execution);
          if (!validated.ok) {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          const { outcome, summary, execution_id, reported_by } = validated.value;
          const next = structuredClone(current);
          next.status = outcome;
          next.execution = {
            outcome,
            summary,
            execution_id,
            reported_by,
            reported_at: nowIso(opNow),
            card_patched_at: null,
            card_patch_error: null,
          };
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: true,
              changed: true,
              record: normalizeRecord(record),
            }),
          };
        }
        return {
          result: {
            ok: false,
            reason: 'not_resolved',
            record: normalizeRecord(current),
          },
        };
      }),
    );
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  markApplied(requestId, execution = {}, options = {}) {
    const exec = execution === undefined || execution === null ? {} : execution;
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    if (!exec || typeof exec !== 'object' || Array.isArray(exec)) {
      // Defer malformed-input rejection until after existence/terminal guards.
      return this.recordExecution(requestId, { now: opts.now });
    }
    return this.recordExecution(requestId, {
      outcome: 'applied',
      summary: exec.summary,
      execution_id: exec.execution_id,
      reported_by: exec.reported_by,
      now: opts.now ?? exec.now,
    });
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  markFailed(requestId, execution = {}, options = {}) {
    const exec = execution === undefined || execution === null ? {} : execution;
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    if (!exec || typeof exec !== 'object' || Array.isArray(exec)) {
      // Defer malformed-input rejection until after existence/terminal guards.
      return this.recordExecution(requestId, { now: opts.now });
    }
    return this.recordExecution(requestId, {
      outcome: 'failed',
      summary: exec.summary,
      execution_id: exec.execution_id,
      reported_by: exec.reported_by,
      now: opts.now ?? exec.now,
    });
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [patch]
   */
  recordExecutionPatch(requestId, patch = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    const nowValue = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch.now : undefined;
    return this.#runWrite(nowValue, (opNow) =>
      this.#mutateRequest(
        requestId,
        opNow,
        (state) => {
          if (!state.found) {
            return { result: { ok: false, reason: 'not_found', record: null } };
          }
          const current = state.record;
          if (current.status !== 'applied' && current.status !== 'failed') {
            return {
              result: {
                ok: false,
                reason: 'not_resolved',
                record: normalizeRecord(current),
              },
            };
          }
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          if (typeof patch.ok !== 'boolean') {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          let patchError = null;
          if (patch.ok !== true) {
            if (patch.error === undefined || patch.error === null) {
              patchError = 'card patch failed';
            } else {
              const validatedError = this.#scrubFreeText(patch.error, SUMMARY_MAX_CHARS);
              if (!validatedError.ok) {
                return {
                  result: {
                    ok: false,
                    reason: 'invalid_execution',
                    record: normalizeRecord(current),
                  },
                };
              }
              patchError = validatedError.value;
            }
          }
          const next = structuredClone(current);
          const existing =
            next.execution && typeof next.execution === 'object' && !Array.isArray(next.execution)
              ? next.execution
              : {
                  outcome: current.status,
                  summary: null,
                  execution_id: null,
                  reported_by: null,
                  reported_at: current.updated_at ?? nowIso(opNow),
                  card_patched_at: null,
                  card_patch_error: null,
                };
          existing.card_patched_at = patch.ok === true ? nowIso(opNow) : null;
          existing.card_patch_error = patch.ok === true ? null : patchError;
          next.execution = existing;
          next.updated_at = nowIso(opNow);
          return { nextRecord: next };
        },
        { retryOnConflict: true },
      ),
    );
  }
}
