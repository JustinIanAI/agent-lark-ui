/**
 * Asynchronous bounded-concurrency storage operations (`getAsync`,
 * `listAsync`, `getStatusAsync`, plus async maintenance primitives) for
 * `src/hitl-store/`.
 */

import { randomUUID } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ASYNC_CONCURRENCY,
  ensurePrivateDirAsync,
  isoMs,
  mapBoundedAsync,
  isoNow as nowIso,
  publishCasFileAsync,
  readDirSafeAsync,
  readHardenedTextAsync,
  unlinkBestEffortAsync,
} from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  ACTIVE_SUBDIR,
  COMPACTED_STATUS,
  HITL_MAX_ENTRY_BYTES,
  HITL_MAX_LEGACY_FILE_BYTES,
  HitlStoreError,
  MESSAGES_SUBDIR,
  MESSAGE_INDEX_MARKER,
  REVISION_FILE_RE,
  SHARD_DIR_RE,
  STORE_VERSION,
  TMP_FILE_PREFIX,
  TOMBSTONES_SUBDIR,
  activeShardDir,
  formatStatus,
  mergeRevisionMatches,
  messageIndexPath,
  normalizeLegacyRecord,
  normalizeMessageId,
  normalizeRecord,
  normalizeRecordInPlace,
  parseLegacyFileText,
  parseRevisionText,
  revisionPath,
  shardPrefix,
  tombstoneRevisionPath,
  tombstoneShardDir,
} from './policy.mjs';

export function createHitlAsyncStorage(ctx, storage) {
  const { readMemoryState, rememberCompactedHash } = storage;

  function readdirSafeAsync(dir) {
    return readDirSafeAsync(dir, {
      emptyValue: null,
      onError: (error) =>
        new HitlStoreError(`Unable to read HITL store directory (${dir}).`, {
          cause: error,
        }),
    });
  }

  async function readTextAsync(file) {
    const read = await readHardenedTextAsync(file, { maxBytes: HITL_MAX_ENTRY_BYTES });
    if (read.quarantined) {
      throw new HitlStoreError(`HITL store file is corrupt or unreadable (${file}).`);
    }
    return read.text;
  }

  async function readLegacyFileAsync() {
    if (!ctx.filePath) return null;
    const read = await readHardenedTextAsync(ctx.filePath, {
      maxBytes: HITL_MAX_LEGACY_FILE_BYTES,
    });
    if (read.quarantined) {
      throw new HitlStoreError(`Unable to read legacy HITL request store (${ctx.filePath}).`);
    }
    if (read.text === null) return null;
    return parseLegacyFileText(read.text, ctx.filePath);
  }

  async function collectRevisionMatchesForHashAsync(hash, rootNamesOverride = null) {
    const dir = ctx.storeDirPath;
    const actDir = activeShardDir(dir, hash);
    const tombDir = tombstoneShardDir(dir, hash);
    const [actNames, tombNames, rootNames] = await Promise.all([
      readdirSafeAsync(actDir),
      readdirSafeAsync(tombDir),
      rootNamesOverride !== null ? Promise.resolve(rootNamesOverride) : readdirSafeAsync(dir),
    ]);
    return mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, dir, rootNames);
  }

  async function readRevisionEntriesForRequestAsync(requestId, rootNamesOverride = null) {
    const hash = sha256Hex(requestId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const matched = await collectRevisionMatchesForHashAsync(hash, attempt === 0 ? rootNamesOverride : null);
      if (matched.length === 0) return { hash, highest: null, revisionSet: [] };
      const highestMeta = matched[matched.length - 1];
      const text = await readTextAsync(highestMeta.file);
      if (text === null) continue;
      const parsed = parseRevisionText(text, highestMeta.file, {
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

  async function collectActiveRevisionFilesAsync(rootNamesOverride = null, { includeKnownCompacted = false } = {}) {
    const dir = ctx.storeDirPath;
    const groups = new Map();
    const addFromDir = (scanDir, names, isFlat) => {
      if (!names) return;
      for (const name of names) {
        if (name.startsWith(TMP_FILE_PREFIX) || !name.startsWith('r-')) continue;
        const match = REVISION_FILE_RE.exec(name);
        if (!match) continue;
        const hash = match[1];
        if (!includeKnownCompacted && ctx.knownCompactedHashes.has(hash)) continue;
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
      readdirSafeAsync(activeRoot),
      rootNamesOverride !== null ? Promise.resolve(rootNamesOverride) : readdirSafeAsync(dir),
    ]);
    if (activeShards) {
      const validShards = activeShards.filter((shard) => SHARD_DIR_RE.test(shard));
      const shardResults = await mapBoundedAsync(
        validShards,
        async (shard) => {
          const shardDir = path.join(activeRoot, shard);
          const names = await readdirSafeAsync(shardDir);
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

  async function attachMatchingTombstonesAsync(groups) {
    if (groups.size === 0) return;
    const shardsNeeded = new Set();
    for (const hash of groups.keys()) {
      shardsNeeded.add(shardPrefix(hash));
    }
    const tombRoot = path.join(ctx.storeDirPath, TOMBSTONES_SUBDIR);
    const shardResults = await mapBoundedAsync(
      shardsNeeded,
      async (shard) => {
        const shardDir = path.join(tombRoot, shard);
        const names = await readdirSafeAsync(shardDir);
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

  async function readAllRevisionGroupsAsync(namesOverride = null) {
    const groups = await collectActiveRevisionFilesAsync(namesOverride);
    await attachMatchingTombstonesAsync(groups);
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
          const text = await readTextAsync(item.file);
          if (text === null) continue;
          const parsed = parseRevisionText(text, item.file, {
            expectedHash: hash,
            expectedRevision: item.revision,
          });
          highest = { ...parsed, ...item };
          break;
        }
        if (!highest) return null;
        const id = highest.record.request_id;
        const compacted = highest.record.status === COMPACTED_STATUS;
        if (compacted) rememberCompactedHash(hash);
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

  async function readStateAsync(requestId, rootNamesOverride = null) {
    if (!ctx.filePath) return readMemoryState(requestId);
    const { highest, revisionSet } = await readRevisionEntriesForRequestAsync(requestId, rootNamesOverride);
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

  async function mergedReadMapAsync() {
    if (!ctx.filePath) {
      const map = new Map();
      for (const [id] of ctx.memory.entries()) {
        const state = readMemoryState(id);
        if (state.found && !state.compacted) {
          map.set(id, normalizeRecord(state.record));
        }
      }
      return map;
    }
    const revisions = await readAllRevisionGroupsAsync();
    const merged = new Map();
    for (const [id, state] of revisions.entries()) {
      if (state.compacted) continue;
      merged.set(id, normalizeRecordInPlace(state.record));
    }
    const legacy = ctx.legacyAbsent ? null : await readLegacyFileAsync();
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
      const tombRoot = path.join(ctx.storeDirPath, TOMBSTONES_SUBDIR);
      const tombHashes = new Set();
      if (tombShardsNeeded.size > 0) {
        const shardResults = await mapBoundedAsync(
          tombShardsNeeded,
          async (shard) => readdirSafeAsync(path.join(tombRoot, shard)),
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

  async function getAsync(requestId) {
    if (typeof requestId !== 'string' || requestId === '') return null;
    if (!ctx.filePath) {
      const state = readMemoryState(requestId);
      return state.found && !state.compacted ? normalizeRecord(state.record) : null;
    }
    const [state, legacy] = await Promise.all([
      readStateAsync(requestId),
      ctx.legacyAbsent ? Promise.resolve(null) : readLegacyFileAsync(),
    ]);
    if (state.compacted) return null;
    if (state.found) return normalizeRecord(state.record);
    if (!legacy) return null;
    const raw = legacy.requests.get(requestId);
    if (!raw || typeof raw !== 'object') return null;
    return normalizeLegacyRecord(raw, requestId);
  }

  async function listAsync() {
    const merged = await mergedReadMapAsync();
    return [...merged.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, record]) => record);
  }

  async function getStatusAsync(requestId) {
    const record = typeof requestId === 'string' && requestId !== '' ? await getAsync(requestId) : null;
    return formatStatus(requestId, record);
  }

  async function ensureStoreDirAsync() {
    await ensurePrivateDirAsync(ctx.storeDirPath);
  }

  async function ensureShardDirAsync(category, hash) {
    await ensureStoreDirAsync();
    const categoryDir = path.join(ctx.storeDirPath, category);
    await ensurePrivateDirAsync(categoryDir);
    const shardDir = path.join(categoryDir, shardPrefix(hash));
    await ensurePrivateDirAsync(shardDir);
    return shardDir;
  }

  async function moveTombstoneToShardAsync(hash, revision, sourcePath) {
    await ensureShardDirAsync(TOMBSTONES_SUBDIR, hash);
    const tombTarget = tombstoneRevisionPath(ctx.storeDirPath, hash, revision);
    if (path.resolve(sourcePath) !== path.resolve(tombTarget)) {
      try {
        await fsPromises.link(sourcePath, tombTarget);
      } catch (error) {
        if (error?.code !== 'EEXIST') return sourcePath;
      }
      try {
        await fsPromises.unlink(sourcePath);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // best-effort cleanup of old tombstone copy
        }
      }
    }
    return tombTarget;
  }

  async function publishRevisionAsync(requestId, nextRevision, nextRecord, stampMs = null) {
    if (!ctx.filePath) {
      ctx.memory.set(requestId, {
        revision: nextRevision,
        record: structuredClone(nextRecord),
      });
      return { ok: true, revision: nextRevision };
    }
    const hash = sha256Hex(requestId);
    await ensureShardDirAsync(ACTIVE_SUBDIR, hash);
    const target = revisionPath(ctx.storeDirPath, requestId, nextRevision);
    const envelope = {
      store_version: STORE_VERSION,
      revision: nextRevision,
      write_id: randomUUID(),
      record: nextRecord,
    };
    const published = await publishCasFileAsync({
      dir: ctx.storeDirPath,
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
    const state = await readStateAsync(requestId);
    const publishingTombstone = nextRecord.status === COMPACTED_STATUS;
    if (state.found && state.revision === nextRevision && state.compacted === publishingTombstone) {
      return { ok: true, revision: nextRevision, path: target };
    }
    if (state.compacted && !publishingTombstone) {
      if (state.revision === nextRevision) {
        await unlinkBestEffortAsync(target);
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

  async function readAllActiveStatesAsync(namesOverride = null) {
    if (!ctx.filePath) {
      const map = new Map();
      for (const [id] of ctx.memory.entries()) {
        const state = readMemoryState(id);
        if (state.found && !state.compacted) map.set(id, state);
      }
      return map;
    }
    const all = await readAllRevisionGroupsAsync(namesOverride);
    const map = new Map();
    for (const [id, state] of all.entries()) {
      if (!state.compacted) map.set(id, state);
    }
    return map;
  }

  function messagesIndexMarkerPath() {
    return path.join(ctx.storeDirPath, MESSAGE_INDEX_MARKER);
  }

  async function hasMessagesIndexMarkerAsync() {
    if (!ctx.storeDirPath) return false;
    try {
      await fsPromises.access(messagesIndexMarkerPath());
      return true;
    } catch {
      return false;
    }
  }

  async function publishMessageIndexAsync(messageId, requestId, stampMs = null) {
    if (!ctx.filePath) return { ok: false, skipped: true };
    const trimmed = normalizeMessageId(messageId);
    if (!trimmed || typeof requestId !== 'string' || requestId === '') {
      return { ok: false, skipped: true };
    }
    const msgHash = sha256Hex(trimmed);
    await ensureShardDirAsync(MESSAGES_SUBDIR, msgHash);
    const target = messageIndexPath(ctx.storeDirPath, trimmed, requestId);
    const envelope = {
      store_version: STORE_VERSION,
      message_id: trimmed,
      request_id: requestId,
    };
    const published = await publishCasFileAsync({
      dir: ctx.storeDirPath,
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
        new HitlStoreError(`Unable to publish HITL message index (${target}): ${error?.message ?? error}`, {
          cause: error,
        }),
    });
    if (!published.ok && published.conflict) {
      return { ok: true, existed: true };
    }
    return { ok: true, existed: false };
  }

  async function writeMessagesIndexMarkerAsync(opNow = ctx.now()) {
    if (!ctx.filePath) return false;
    if (await hasMessagesIndexMarkerAsync()) return true;
    const stampMs = isoMs(opNow, Date.now());
    const target = messagesIndexMarkerPath();
    try {
      const published = await publishCasFileAsync({
        dir: ctx.storeDirPath,
        tmpPrefix: TMP_FILE_PREFIX,
        ensureDir: true,
        targetPath: target,
        payload: {
          store_version: STORE_VERSION,
          index: 'messages',
          version: 1,
          ready_at: nowIso(opNow),
        },
        fsync: true,
        stampMs,
      });
      return Boolean(published.ok || published.conflict);
    } catch {
      // marker is non-fatal; readers will safely fall back until written
      return false;
    }
  }

  return {
    readdirSafeAsync,
    readTextAsync,
    collectActiveRevisionFilesAsync,
    attachMatchingTombstonesAsync,
    readAllRevisionGroupsAsync,
    readAllActiveStatesAsync,
    readStateAsync,
    hasMessagesIndexMarkerAsync,
    publishMessageIndexAsync,
    writeMessagesIndexMarkerAsync,
    moveTombstoneToShardAsync,
    publishRevisionAsync,
    getAsync,
    listAsync,
    getStatusAsync,
  };
}
