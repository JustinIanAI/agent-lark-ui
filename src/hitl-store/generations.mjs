/**
 * Subject-generation file allocation, parsing, bound-Gmax computation, and
 * bounded write-path/maintenance generation pruning for `src/hitl-store/`.
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_ASYNC_CONCURRENCY, isoMs, mapBoundedAsync, publishCasFile } from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  GENERATION_ALLOC_ATTEMPTS,
  HitlStoreError,
  PRUNE_SUBJECT_GENERATIONS_BATCH,
  PRUNE_SUBJECT_GENERATIONS_THRESHOLD,
  SHARD_DIR_RE,
  STORE_VERSION,
  SUBJECTS_SUBDIR,
  SUBJECT_GEN_FILE_RE,
  TERMINAL_STATUSES,
  TMP_FILE_PREFIX,
  subjectGenPath,
  subjectShardDir,
} from './policy.mjs';

export function createHitlGenerations(ctx, storage, asyncStorage = null) {
  const { readdirSafe, readText, readState, ensureShardDir } = storage;

  function parseSubjectGenerationEnvelope(text, file) {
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

  function parseSubjectGenerationFile(file) {
    return parseSubjectGenerationEnvelope(readText(file), file);
  }

  async function parseSubjectGenerationFileAsync(file) {
    const text = await asyncStorage.readTextAsync(file);
    return parseSubjectGenerationEnvelope(text, file);
  }

  function listSubjectGenerationEntries(subjectHash, rootNamesOverride = null) {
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
    const subDir = subjectShardDir(ctx.storeDirPath, subjectHash);
    scan(subDir, readdirSafe(subDir), false);
    const rootNames = rootNamesOverride ?? readdirSafe(ctx.storeDirPath);
    scan(ctx.storeDirPath, rootNames, true);
    return [...byGen.values()];
  }

  function allocateSubjectGeneration(subject, requestId, revision, atIso) {
    const subjectHash = sha256Hex(subject);
    for (let attempt = 0; attempt < GENERATION_ALLOC_ATTEMPTS; attempt += 1) {
      const entries = listSubjectGenerationEntries(subjectHash);
      let highest = 0;
      for (const entry of entries) {
        if (entry.generation > highest) highest = entry.generation;
      }
      const generation = highest + 1;
      if (generation > 999999) {
        throw new HitlStoreError('Subject generation limit exceeded.');
      }
      ensureShardDir(SUBJECTS_SUBDIR, subjectHash);
      const target = subjectGenPath(ctx.storeDirPath, subject, generation);
      const envelope = {
        store_version: STORE_VERSION,
        generation,
        subject_id: subject,
        request_id: requestId,
        subject_revision: revision,
        created_at: atIso,
      };
      const published = publishCasFile({
        dir: ctx.storeDirPath,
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

  function pruneSubjectGenerationsForEntries(entries, { maxPrune = Infinity, rootNames = null } = {}) {
    if (!entries || entries.length <= 1) return 0;
    const descending = [...entries].sort((a, b) => b.generation - a.generation);
    let gmax = 0;
    let gmaxSubject = null;
    let gmaxIndex = -1;
    for (let i = 0; i < descending.length; i += 1) {
      const entry = descending[i];
      const envelope = parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      const subjectId = envelope.subject_id;
      const state = readState(envelope.request_id, rootNames);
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
      const envelope = parseSubjectGenerationFile(entry.file);
      if (!envelope || envelope.subject_id !== gmaxSubject) continue;
      const state = readState(envelope.request_id, rootNames);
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

  function pruneAllSubjectGenerations(rootNamesOverride = null) {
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
    const subjectsRoot = path.join(ctx.storeDirPath, SUBJECTS_SUBDIR);
    const shards = readdirSafe(subjectsRoot);
    if (shards) {
      for (const shard of shards) {
        if (!SHARD_DIR_RE.test(shard)) continue;
        const shardDir = path.join(subjectsRoot, shard);
        scan(shardDir, readdirSafe(shardDir));
      }
    }
    const rootNames = rootNamesOverride ?? readdirSafe(ctx.storeDirPath);
    scan(ctx.storeDirPath, rootNames);
    for (const entries of bySubject.values()) {
      if (entries.length <= 1) continue;
      totalPruned += pruneSubjectGenerationsForEntries(entries);
    }
    return totalPruned;
  }

  async function pruneSubjectGenerationsForEntriesAsync(entries, { maxPrune = Infinity, rootNames = null } = {}) {
    if (!entries || entries.length <= 1) return 0;
    const descending = [...entries].sort((a, b) => b.generation - a.generation);
    let gmax = 0;
    let gmaxSubject = null;
    let gmaxIndex = -1;
    for (let i = 0; i < descending.length; i += 1) {
      if (i > 0 && i % DEFAULT_ASYNC_CONCURRENCY === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const entry = descending[i];
      const envelope = await parseSubjectGenerationFileAsync(entry.file);
      if (!envelope) continue;
      const subjectId = envelope.subject_id;
      const state = await asyncStorage.readStateAsync(envelope.request_id, rootNames);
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
      if (i > gmaxIndex + 1 && (i - gmaxIndex - 1) % DEFAULT_ASYNC_CONCURRENCY === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const entry = descending[i];
      if (entry.generation >= gmax) continue;
      const envelope = await parseSubjectGenerationFileAsync(entry.file);
      if (!envelope || envelope.subject_id !== gmaxSubject) continue;
      const state = await asyncStorage.readStateAsync(envelope.request_id, rootNames);
      const prunable = state.compacted || (state.found && TERMINAL_STATUSES.has(state.record.status));
      if (!prunable) continue;
      try {
        await fsPromises.unlink(entry.file);
        pruned += 1;
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // best-effort pruning
        }
      }
    }
    return pruned;
  }

  async function pruneAllSubjectGenerationsAsync(rootNamesOverride = null) {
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
    const subjectsRoot = path.join(ctx.storeDirPath, SUBJECTS_SUBDIR);
    const [shards, rootNames] = await Promise.all([
      asyncStorage.readdirSafeAsync(subjectsRoot),
      rootNamesOverride !== null ? Promise.resolve(rootNamesOverride) : asyncStorage.readdirSafeAsync(ctx.storeDirPath),
    ]);
    if (shards) {
      const validShards = shards.filter((shard) => SHARD_DIR_RE.test(shard));
      const shardResults = await mapBoundedAsync(
        validShards,
        async (shard) => {
          const shardDir = path.join(subjectsRoot, shard);
          const names = await asyncStorage.readdirSafeAsync(shardDir);
          return { shardDir, names };
        },
        { concurrency: DEFAULT_ASYNC_CONCURRENCY },
      );
      for (const { shardDir, names } of shardResults) {
        scan(shardDir, names);
      }
    }
    scan(ctx.storeDirPath, rootNames);
    const candidates = [...bySubject.values()].filter((entries) => entries.length > 1);
    const counts = await mapBoundedAsync(
      candidates,
      (entries) => pruneSubjectGenerationsForEntriesAsync(entries, { rootNames }),
      { concurrency: DEFAULT_ASYNC_CONCURRENCY },
    );
    let totalPruned = 0;
    for (const count of counts) totalPruned += count;
    return totalPruned;
  }

  function computeBoundGmax(subject) {
    const subjectHash = sha256Hex(subject);
    const entries = listSubjectGenerationEntries(subjectHash);
    entries.sort((a, b) => b.generation - a.generation);
    for (const entry of entries) {
      const envelope = parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      if (envelope.subject_id !== subject) continue;
      const state = readState(envelope.request_id);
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

  function afterWrite(_opNow, { subjectHash = null } = {}) {
    if (!ctx.filePath || !subjectHash) return;
    const subjectEntries = listSubjectGenerationEntries(subjectHash);
    if (subjectEntries.length > PRUNE_SUBJECT_GENERATIONS_THRESHOLD) {
      pruneSubjectGenerationsForEntries(subjectEntries, {
        maxPrune: PRUNE_SUBJECT_GENERATIONS_BATCH,
      });
    }
  }

  return {
    parseSubjectGenerationFile,
    listSubjectGenerationEntries,
    allocateSubjectGeneration,
    pruneSubjectGenerationsForEntries,
    pruneAllSubjectGenerations,
    pruneSubjectGenerationsForEntriesAsync,
    pruneAllSubjectGenerationsAsync,
    computeBoundGmax,
    afterWrite,
  };
}
