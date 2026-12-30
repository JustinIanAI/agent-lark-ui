/**
 * Background maintenance (`maintain`, `compact`), orphan temp cleanup,
 * crash-leftover revision cleanup, and legacy v1 JSON clean-cutover migration
 * (`migrate`, `runWrite`) for `src/hitl-store/`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ASYNC_CONCURRENCY,
  isoMs,
  mapBoundedAsync,
  isoNow as nowIso,
  publishCasFile,
  sweepOrphanTemps,
  sweepOrphanTempsAsync,
  unlinkBestEffort,
  unlinkBestEffortAsync,
} from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  COMPACTED_STATUS,
  COMPACTION_STATUSES,
  COMPACT_AFTER_RECORDS,
  COMPACT_MIN_AGE_MS,
  ORPHAN_TMP_MAX_AGE_MS,
  RESOLVED_COMPACT_MIN_AGE_MS,
  STORE_VERSION,
  TERMINAL_STATUSES,
  TMP_FILE_PREFIX,
  activeShardDir,
  messageIndexPath,
  normalizeLegacyRecord,
  normalizeMessageId,
} from './policy.mjs';

export function createHitlMaintenance(ctx, storage, generations, asyncStorage = null) {
  const {
    rememberCompactedHash,
    readdirSafe,
    readText,
    readLegacyFile,
    parseRevisionText,
    hasTombstoneForHash,
    collectActiveRevisionFiles,
    attachMatchingTombstones,
    readAllRevisionGroups,
    readAllActiveStates,
    readState,
    hasMessagesIndexMarker,
    publishMessageIndex,
    writeMessagesIndexMarker,
    moveTombstoneToShard,
    publishRevision,
  } = storage;
  const { pruneAllSubjectGenerations, pruneAllSubjectGenerationsAsync } = generations;

  function cleanupCompactedLeftovers(rootNames) {
    let cleaned = 0;
    const groups = collectActiveRevisionFiles(rootNames, {
      includeKnownCompacted: true,
    });
    attachMatchingTombstones(groups);
    for (const [groupHash, files] of groups.entries()) {
      if (files.length < 2) continue;
      files.sort(
        (a, b) =>
          a.revision - b.revision ||
          Number(a.isTombstoneDir) - Number(b.isTombstoneDir) ||
          Number(b.isFlat) - Number(a.isFlat),
      );
      const highest = files[files.length - 1];
      const text = readText(highest.file);
      if (text === null) continue;
      const parsed = parseRevisionText(text, highest.file, {
        expectedRevision: highest.revision,
        expectedHash: groupHash,
      });
      if (parsed.record.status !== COMPACTED_STATUS) continue;
      const tombstoneRequestId = parsed.record.request_id;
      const toUnlink = [];
      const messageIdsToUnlink = new Set();
      for (const item of files) {
        if (item.file === highest.file) continue;
        if (item.revision > highest.revision) continue;
        const lowerText = readText(item.file);
        if (lowerText === null) continue;
        const lowerParsed = parseRevisionText(lowerText, item.file, {
          expectedRevision: item.revision,
          expectedHash: groupHash,
          requestedId: tombstoneRequestId,
        });
        const lowerMsgId = normalizeMessageId(lowerParsed.record?.message_id);
        if (lowerMsgId) messageIdsToUnlink.add(lowerMsgId);
        toUnlink.push(item.file);
      }
      if (!highest.isTombstoneDir) {
        moveTombstoneToShard(groupHash, highest.revision, highest.file);
      }
      rememberCompactedHash(groupHash);
      for (const msgId of messageIdsToUnlink) {
        unlinkBestEffort(messageIndexPath(ctx.storeDirPath, msgId, tombstoneRequestId));
      }
      for (const lower of toUnlink) {
        if (unlinkBestEffort(lower)) cleaned += 1;
      }
    }
    return cleaned;
  }

  function compactEligibleRecords(nowMs, opNow, names) {
    const activeGroups = collectActiveRevisionFiles(names);
    if (activeGroups.size <= COMPACT_AFTER_RECORDS) {
      return { compacted: 0, prunedGenerations: 0 };
    }
    const allGroups = readAllRevisionGroups(names);
    const active = new Map();
    for (const [id, state] of allGroups.entries()) {
      if (state.compacted) {
        if (!state.isTombstoneDir && state.highestFile) {
          moveTombstoneToShard(state.hash, state.revision, state.highestFile);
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
      const current = readState(candidate.id);
      if (!current.found || current.compacted) continue;
      if (current.record.status !== candidate.state.record.status) continue;
      if (current.record.updated_at !== candidate.state.record.updated_at) continue;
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
      const pub = publishRevision(candidate.id, current.revision + 1, tombstone, nowMs);
      if (!pub.ok) continue;
      const hash = sha256Hex(candidate.id);
      moveTombstoneToShard(hash, current.revision + 1, pub.path);
      rememberCompactedHash(hash);
      compacted += 1;
      const compactedMsgId = normalizeMessageId(current.record?.message_id);
      if (compactedMsgId) {
        unlinkBestEffort(messageIndexPath(ctx.storeDirPath, compactedMsgId, candidate.id));
      }
      const actDir = activeShardDir(ctx.storeDirPath, hash);
      for (let rev = 1; rev <= current.revision; rev += 1) {
        const padded = String(rev).padStart(6, '0');
        const filename = `r-${hash}.r${padded}.json`;
        unlinkBestEffort(path.join(actDir, filename));
        unlinkBestEffort(path.join(ctx.storeDirPath, filename));
      }
    }
    const prunedGenerations = pruneAllSubjectGenerations(names);
    return { compacted, prunedGenerations };
  }

  function backfillMessagesIndex(opNow, rootNames = null) {
    if (!ctx.filePath || hasMessagesIndexMarker()) return 0;
    const stampMs = isoMs(opNow, Date.now());
    const activeStates = readAllActiveStates(rootNames);
    let indexed = 0;
    for (const state of activeStates.values()) {
      const msgId = normalizeMessageId(state.record?.message_id);
      if (!msgId) continue;
      const res = publishMessageIndex(msgId, state.record.request_id, stampMs);
      if (res.ok && !res.existed) indexed += 1;
    }
    writeMessagesIndexMarker(opNow);
    return indexed;
  }

  /**
   * Explicit background maintenance: sweeps stale orphan `.tmp-*` files,
   * cleans up crash-leftover lower revisions beneath valid tombstones, and
   * compacts eligible terminal records above `COMPACT_AFTER_RECORDS`.
   *
   * @param {{ now?: Date|string|number }} [options]
   */
  function maintain({ now } = {}) {
    if (!ctx.filePath) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const opNow = now ?? ctx.now();
    const names = readdirSafe(ctx.storeDirPath);
    if (!names) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const realNowMs = Date.now();
    const nowMs = isoMs(opNow, realNowMs);
    const sweptTemps = sweepOrphanTemps(ctx.storeDirPath, names, {
      prefixes: [TMP_FILE_PREFIX],
      nowMs,
      realNowMs,
      maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
      checkOwnerAlive: true,
    });
    const cleanedLeftovers = cleanupCompactedLeftovers(names);
    const { compacted, prunedGenerations } = compactEligibleRecords(nowMs, opNow, names);
    if (!hasMessagesIndexMarker()) {
      backfillMessagesIndex(opNow, names);
    }
    return {
      ok: true,
      compacted,
      swept_temps: sweptTemps,
      cleaned_leftovers: cleanedLeftovers,
      pruned_generations: prunedGenerations,
    };
  }

  function compact(options = {}) {
    return maintain(options);
  }

  async function cleanupCompactedLeftoversAsync(rootNames) {
    const groups = await asyncStorage.collectActiveRevisionFilesAsync(rootNames, {
      includeKnownCompacted: true,
    });
    await asyncStorage.attachMatchingTombstonesAsync(groups);
    const multiRevisionGroups = [];
    for (const entry of groups.entries()) {
      if (entry[1].length >= 2) multiRevisionGroups.push(entry);
    }
    const counts = await mapBoundedAsync(
      multiRevisionGroups,
      async ([groupHash, files]) => {
        files.sort(
          (a, b) =>
            a.revision - b.revision ||
            Number(a.isTombstoneDir) - Number(b.isTombstoneDir) ||
            Number(b.isFlat) - Number(a.isFlat),
        );
        const highest = files[files.length - 1];
        const text = await asyncStorage.readTextAsync(highest.file);
        if (text === null) return 0;
        const parsed = parseRevisionText(text, highest.file, {
          expectedRevision: highest.revision,
          expectedHash: groupHash,
        });
        if (parsed.record.status !== COMPACTED_STATUS) return 0;
        const tombstoneRequestId = parsed.record.request_id;
        const toUnlink = [];
        const messageIdsToUnlink = new Set();
        for (const item of files) {
          if (item.file === highest.file) continue;
          if (item.revision > highest.revision) continue;
          const lowerText = await asyncStorage.readTextAsync(item.file);
          if (lowerText === null) continue;
          const lowerParsed = parseRevisionText(lowerText, item.file, {
            expectedRevision: item.revision,
            expectedHash: groupHash,
            requestedId: tombstoneRequestId,
          });
          const lowerMsgId = normalizeMessageId(lowerParsed.record?.message_id);
          if (lowerMsgId) messageIdsToUnlink.add(lowerMsgId);
          toUnlink.push(item.file);
        }
        if (!highest.isTombstoneDir) {
          await asyncStorage.moveTombstoneToShardAsync(groupHash, highest.revision, highest.file);
        }
        rememberCompactedHash(groupHash);
        for (const msgId of messageIdsToUnlink) {
          await unlinkBestEffortAsync(messageIndexPath(ctx.storeDirPath, msgId, tombstoneRequestId));
        }
        let cleaned = 0;
        for (const lower of toUnlink) {
          if (await unlinkBestEffortAsync(lower)) cleaned += 1;
        }
        return cleaned;
      },
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    let totalCleaned = 0;
    for (const count of counts) totalCleaned += count;
    return totalCleaned;
  }

  async function compactEligibleRecordsAsync(nowMs, opNow, names) {
    const activeGroups = await asyncStorage.collectActiveRevisionFilesAsync(names);
    if (activeGroups.size <= COMPACT_AFTER_RECORDS) {
      return { compacted: 0, prunedGenerations: 0 };
    }
    const allGroups = await asyncStorage.readAllRevisionGroupsAsync(names);
    const active = new Map();
    const tombstonesToMove = [];
    for (const [id, state] of allGroups.entries()) {
      if (state.compacted) {
        if (!state.isTombstoneDir && state.highestFile) {
          tombstonesToMove.push(state);
        }
        continue;
      }
      active.set(id, state);
    }
    if (tombstonesToMove.length > 0) {
      await mapBoundedAsync(
        tombstonesToMove,
        (state) => asyncStorage.moveTombstoneToShardAsync(state.hash, state.revision, state.highestFile),
        { concurrency: DEFAULT_ASYNC_CONCURRENCY },
      );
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
    const toCompact = candidates.slice(0, excess);
    const compactedResults = await mapBoundedAsync(
      toCompact,
      async (candidate) => {
        const current = await asyncStorage.readStateAsync(candidate.id);
        if (!current.found || current.compacted) return 0;
        if (current.record.status !== candidate.state.record.status) return 0;
        if (current.record.updated_at !== candidate.state.record.updated_at) return 0;
        if (current.revision !== candidate.state.revision) return 0;
        if (
          current.revisionSet.length !== candidate.state.revisionSet.length ||
          current.revisionSet.some((value, index) => value !== candidate.state.revisionSet[index])
        ) {
          return 0;
        }
        const tombstone = {
          request_id: candidate.id,
          status: COMPACTED_STATUS,
          compacted_at: nowIso(opNow),
        };
        const pub = await asyncStorage.publishRevisionAsync(candidate.id, current.revision + 1, tombstone, nowMs);
        if (!pub.ok) return 0;
        const hash = sha256Hex(candidate.id);
        await asyncStorage.moveTombstoneToShardAsync(hash, current.revision + 1, pub.path);
        rememberCompactedHash(hash);
        const compactedMsgId = normalizeMessageId(current.record?.message_id);
        if (compactedMsgId) {
          await unlinkBestEffortAsync(messageIndexPath(ctx.storeDirPath, compactedMsgId, candidate.id));
        }
        const actDir = activeShardDir(ctx.storeDirPath, hash);
        for (let rev = 1; rev <= current.revision; rev += 1) {
          const padded = String(rev).padStart(6, '0');
          const filename = `r-${hash}.r${padded}.json`;
          await unlinkBestEffortAsync(path.join(actDir, filename));
          await unlinkBestEffortAsync(path.join(ctx.storeDirPath, filename));
        }
        return 1;
      },
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    let compacted = 0;
    for (const count of compactedResults) compacted += count;
    const prunedGenerations = await pruneAllSubjectGenerationsAsync(names);
    return { compacted, prunedGenerations };
  }

  async function backfillMessagesIndexAsync(opNow, rootNames = null) {
    if (!ctx.filePath || (await asyncStorage.hasMessagesIndexMarkerAsync())) return 0;
    const stampMs = isoMs(opNow, Date.now());
    const activeStates = await asyncStorage.readAllActiveStatesAsync(rootNames);
    const entries = [];
    for (const state of activeStates.values()) {
      const msgId = normalizeMessageId(state.record?.message_id);
      if (!msgId) continue;
      entries.push({ msgId, requestId: state.record.request_id });
    }
    const results = await mapBoundedAsync(
      entries,
      ({ msgId, requestId }) => asyncStorage.publishMessageIndexAsync(msgId, requestId, stampMs),
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    let indexed = 0;
    for (const res of results) {
      if (res.ok && !res.existed) indexed += 1;
    }
    await asyncStorage.writeMessagesIndexMarkerAsync(opNow);
    return indexed;
  }

  /**
   * Async background maintenance: non-blocking counterpart to `maintain()`
   * using `node:fs/promises` and bounded-concurrency batches with event-loop
   * yields so periodic bridge maintenance stays below the 50 ms Fast-ACK
   * callback budget.
   *
   * @param {{ now?: Date|string|number }} [options]
   */
  async function maintainAsync({ now } = {}) {
    if (!ctx.filePath) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const opNow = now ?? ctx.now();
    const names = await asyncStorage.readdirSafeAsync(ctx.storeDirPath);
    if (!names) {
      return { ok: true, compacted: 0, swept_temps: 0, cleaned_leftovers: 0, pruned_generations: 0 };
    }
    const realNowMs = Date.now();
    const nowMs = isoMs(opNow, realNowMs);
    const sweptTemps = await sweepOrphanTempsAsync(ctx.storeDirPath, names, {
      prefixes: [TMP_FILE_PREFIX],
      nowMs,
      realNowMs,
      maxAgeMs: ORPHAN_TMP_MAX_AGE_MS,
      checkOwnerAlive: true,
    });
    const cleanedLeftovers = await cleanupCompactedLeftoversAsync(names);
    const { compacted, prunedGenerations } = await compactEligibleRecordsAsync(nowMs, opNow, names);
    if (!(await asyncStorage.hasMessagesIndexMarkerAsync())) {
      await backfillMessagesIndexAsync(opNow, names);
    }
    return {
      ok: true,
      compacted,
      swept_temps: sweptTemps,
      cleaned_leftovers: cleanedLeftovers,
      pruned_generations: prunedGenerations,
    };
  }

  function writeMigrationMarker(legacy, importedCount, opNow) {
    try {
      publishCasFile({
        dir: ctx.storeDirPath,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: true,
        targetPath: path.join(ctx.storeDirPath, '.migration-v2.json'),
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

  function migrateWritePath(opNow, { forceLegacyCheck = false } = {}) {
    if (!ctx.filePath) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    if (!forceLegacyCheck && ctx.legacyAbsent) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    const legacy = readLegacyFile();
    let imported = 0;
    let skipped = 0;
    let failureReason = null;
    if (!legacy) {
      ctx.legacyAbsent = true;
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    ctx.legacyAbsent = false;
    const existingGroups = collectActiveRevisionFiles(null, {
      includeKnownCompacted: true,
    });
    const existingHashes = new Set(existingGroups.keys());
    for (const [legacyId, raw] of legacy.requests.entries()) {
      if (!raw || typeof raw !== 'object') continue;
      const requestId = typeof raw.request_id === 'string' && raw.request_id !== '' ? raw.request_id : legacyId;
      const hash = sha256Hex(requestId);
      if (existingHashes.has(hash) || hasTombstoneForHash(hash)) {
        skipped += 1;
        continue;
      }
      const record = normalizeLegacyRecord(raw, requestId);
      record.request_id = requestId;
      const pub = publishRevision(requestId, 1, record, isoMs(opNow, Date.now()), { markIndexReady: false });
      if (pub.ok) {
        imported += 1;
        existingHashes.add(hash);
      } else if (pub.conflict) {
        skipped += 1;
      } else {
        if (failureReason === null) {
          failureReason = pub.reason ?? 'revision_conflict';
        }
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
    const markerPath = path.join(ctx.storeDirPath, '.migration-v2.json');
    if (imported > 0 || !fs.existsSync(markerPath)) {
      writeMigrationMarker(legacy, imported, opNow);
    }
    if (!hasMessagesIndexMarker()) {
      backfillMessagesIndex(opNow);
    }
    return { ok: true, imported, skipped, legacy_found: true };
  }

  function migrate() {
    if (!ctx.filePath) {
      return { ok: true, imported: 0, skipped: 0, legacy_found: false };
    }
    const opNow = ctx.now();
    const res = migrateWritePath(opNow, { forceLegacyCheck: true });
    if (res.ok && fs.existsSync(ctx.storeDirPath) && !hasMessagesIndexMarker()) {
      backfillMessagesIndex(opNow);
    }
    return res;
  }

  function runWrite(nowValue, fn) {
    const opNow = nowValue ?? ctx.now();
    if (ctx.filePath) {
      migrateWritePath(opNow);
    }
    return fn(opNow);
  }

  return {
    maintain,
    maintainAsync,
    compact,
    migrate,
    runWrite,
  };
}
