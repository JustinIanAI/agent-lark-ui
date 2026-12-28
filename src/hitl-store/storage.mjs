/**
 * Synchronous sharded CAS revision storage, legacy v1 JSON read fallback,
 * post-link re-scan publish, and single-request CAS mutation for
 * `src/hitl-store/`.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  isoMs,
  isoNow as nowIso,
  publishCasFile,
  readDirSafe,
  readHardenedText,
} from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  ACTIVE_SUBDIR,
  COMPACTED_STATUS,
  HITL_MAX_ENTRY_BYTES,
  HITL_MAX_LEGACY_FILE_BYTES,
  HitlStoreError,
  MESSAGES_SUBDIR,
  MESSAGE_INDEX_FILE_RE,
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
  messageShardDir,
  normalizeLegacyRecord,
  normalizeMessageId,
  normalizeRecord,
  parseLegacyFileText,
  parseMessageIndexText,
  parseRevisionText,
  revisionPath,
  shardPrefix,
  tombstoneRevisionPath,
  tombstoneShardDir,
} from './policy.mjs';

export function createHitlStorage(ctx) {
  let onAfterWrite = (_opNow) => {};

  function setAfterWrite(fn) {
    onAfterWrite = fn;
  }

  function rememberCompactedHash(hash) {
    if (ctx.knownCompactedHashes.has(hash)) return;
    while (ctx.knownCompactedHashes.size >= ctx.maxKnownCompactedHashes) {
      const oldest = ctx.knownCompactedHashes.values().next().value;
      if (oldest === undefined) break;
      ctx.knownCompactedHashes.delete(oldest);
    }
    ctx.knownCompactedHashes.add(hash);
  }

  function readdirSafe(dir) {
    return readDirSafe(dir, {
      emptyValue: null,
      onError: (error) =>
        new HitlStoreError(`Unable to read HITL store directory (${dir}).`, {
          cause: error,
        }),
    });
  }

  function readText(file) {
    const read = readHardenedText(file, { maxBytes: HITL_MAX_ENTRY_BYTES });
    if (read.quarantined) {
      throw new HitlStoreError(`HITL store file is corrupt or unreadable (${file}).`);
    }
    return read.text;
  }

  function readLegacyFile() {
    if (!ctx.filePath) return null;
    const read = readHardenedText(ctx.filePath, {
      maxBytes: HITL_MAX_LEGACY_FILE_BYTES,
    });
    if (read.quarantined) {
      throw new HitlStoreError(`Unable to read legacy HITL request store (${ctx.filePath}).`);
    }
    if (read.text === null) return null;
    return parseLegacyFileText(read.text, ctx.filePath);
  }

  function collectRevisionMatchesForHash(hash, rootNamesOverride = null) {
    const dir = ctx.storeDirPath;
    const actDir = activeShardDir(dir, hash);
    const tombDir = tombstoneShardDir(dir, hash);
    const actNames = readdirSafe(actDir);
    const tombNames = readdirSafe(tombDir);
    const rootNames = rootNamesOverride ?? readdirSafe(dir);
    return mergeRevisionMatches(hash, actDir, actNames, tombDir, tombNames, dir, rootNames);
  }

  function hasTombstoneForHash(hash) {
    const tombDir = tombstoneShardDir(ctx.storeDirPath, hash);
    const names = readdirSafe(tombDir);
    if (!names) return false;
    const prefix = `r-${hash}.r`;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = REVISION_FILE_RE.exec(name);
      if (match && match[1] === hash) return true;
    }
    return false;
  }

  function readRevisionEntriesForRequest(requestId, rootNamesOverride = null) {
    const hash = sha256Hex(requestId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const matched = collectRevisionMatchesForHash(hash, attempt === 0 ? rootNamesOverride : null);
      if (matched.length === 0) return { hash, highest: null, revisionSet: [] };
      const highestMeta = matched[matched.length - 1];
      const text = readText(highestMeta.file);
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

  function collectActiveRevisionFiles(rootNamesOverride = null, { includeKnownCompacted = false } = {}) {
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
    const activeShards = readdirSafe(activeRoot);
    if (activeShards) {
      for (const shard of activeShards) {
        if (!SHARD_DIR_RE.test(shard)) continue;
        const shardDir = path.join(activeRoot, shard);
        addFromDir(shardDir, readdirSafe(shardDir), false);
      }
    }
    const rootNames = rootNamesOverride ?? readdirSafe(dir);
    addFromDir(dir, rootNames, true);
    return groups;
  }

  function attachMatchingTombstones(groups) {
    if (groups.size === 0) return;
    const shardsNeeded = new Set();
    for (const hash of groups.keys()) {
      shardsNeeded.add(shardPrefix(hash));
    }
    const tombRoot = path.join(ctx.storeDirPath, TOMBSTONES_SUBDIR);
    for (const shard of shardsNeeded) {
      const shardDir = path.join(tombRoot, shard);
      const names = readdirSafe(shardDir);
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

  function readAllRevisionGroups(namesOverride = null) {
    const groups = collectActiveRevisionFiles(namesOverride);
    attachMatchingTombstones(groups);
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
        const text = readText(item.file);
        if (text === null) continue;
        const parsed = parseRevisionText(text, item.file, {
          expectedHash: hash,
          expectedRevision: item.revision,
        });
        highest = { ...parsed, ...item };
        break;
      }
      if (!highest) continue;
      const id = highest.record.request_id;
      const compacted = highest.record.status === COMPACTED_STATUS;
      if (compacted) rememberCompactedHash(hash);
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

  function readMemoryState(requestId) {
    const entry = ctx.memory.get(requestId);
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

  function readActiveCandidateState(requestId, rootNamesOverride = null, activeShardNames = null) {
    if (!ctx.filePath) return readMemoryState(requestId);
    const hash = sha256Hex(requestId);
    if (ctx.knownCompactedHashes.has(hash)) {
      return { found: true, compacted: true, revision: 0, record: null, revisionSet: [] };
    }
    const dir = ctx.storeDirPath;
    const prefix = `r-${hash}.r`;
    const shard = hash.slice(0, 2);
    const hasActive =
      activeShardNames !== null && !activeShardNames.has(shard)
        ? false
        : Boolean(readdirSafe(activeShardDir(dir, hash))?.some((name) => name.startsWith(prefix)));
    const rootNames = rootNamesOverride ?? readdirSafe(dir);
    const hasFlat = Boolean(rootNames?.some((name) => name.startsWith(prefix)));
    if (!hasActive && !hasFlat) {
      return { found: false, compacted: false, revision: 0, record: null, revisionSet: [] };
    }
    return readState(requestId, rootNames);
  }

  function readState(requestId, rootNamesOverride = null) {
    if (!ctx.filePath) return readMemoryState(requestId);
    const { highest, revisionSet } = readRevisionEntriesForRequest(requestId, rootNamesOverride);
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

  function readAllActiveStates(namesOverride = null) {
    if (!ctx.filePath) {
      const map = new Map();
      for (const [id] of ctx.memory.entries()) {
        const state = readMemoryState(id);
        if (state.found && !state.compacted) map.set(id, state);
      }
      return map;
    }
    const all = readAllRevisionGroups(namesOverride);
    const map = new Map();
    for (const [id, state] of all.entries()) {
      if (!state.compacted) map.set(id, state);
    }
    return map;
  }

  function mergedReadMap() {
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
    const revisions = readAllRevisionGroups();
    const merged = new Map();
    for (const [id, state] of revisions.entries()) {
      if (state.compacted) continue;
      merged.set(id, normalizeRecord(state.record));
    }
    const legacy = ctx.legacyAbsent ? null : readLegacyFile();
    if (legacy) {
      for (const [id, raw] of legacy.requests.entries()) {
        if (revisions.has(id)) continue;
        if (hasTombstoneForHash(sha256Hex(id))) continue;
        if (!raw || typeof raw !== 'object') continue;
        merged.set(id, normalizeLegacyRecord(raw, id));
      }
    }
    return merged;
  }

  function getRevisionState(requestId) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    if (!ctx.filePath) {
      const state = readMemoryState(requestId);
      return {
        found: state.found,
        compacted: state.compacted,
        revision: state.revision,
        record: state.found && !state.compacted ? normalizeRecord(state.record) : null,
      };
    }
    const state = readState(requestId);
    if (state.compacted) {
      return { found: true, compacted: true, revision: state.revision, record: null };
    }
    if (state.found) {
      return { found: true, compacted: false, revision: state.revision, record: normalizeRecord(state.record) };
    }
    const legacy = ctx.legacyAbsent ? null : readLegacyFile();
    if (!legacy) {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    const raw = legacy.requests.get(requestId);
    if (!raw || typeof raw !== 'object') {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    return { found: true, compacted: false, revision: 0, record: normalizeLegacyRecord(raw, requestId) };
  }

  function get(requestId) {
    return getRevisionState(requestId).record;
  }

  function list() {
    const merged = mergedReadMap();
    return [...merged.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, record]) => record);
  }

  function getStatus(requestId) {
    const record = typeof requestId === 'string' && requestId !== '' ? get(requestId) : null;
    return formatStatus(requestId, record);
  }

  function indexMemoryMessage(record) {
    const msgId = normalizeMessageId(record?.message_id);
    if (!msgId || typeof record?.request_id !== 'string' || record.request_id === '') return;
    let ids = ctx.memoryByMessageId.get(msgId);
    if (!ids) {
      ids = new Set();
      ctx.memoryByMessageId.set(msgId, ids);
    }
    ids.add(record.request_id);
  }

  function unindexMemoryMessage(requestId, previousRecord) {
    const msgId = normalizeMessageId(previousRecord?.message_id);
    if (!msgId) return;
    const ids = ctx.memoryByMessageId.get(msgId);
    if (!ids) return;
    ids.delete(requestId);
    if (ids.size === 0) ctx.memoryByMessageId.delete(msgId);
  }

  function messagesIndexMarkerPath() {
    return path.join(ctx.storeDirPath, MESSAGE_INDEX_MARKER);
  }

  function hasMessagesIndexMarker() {
    if (!ctx.storeDirPath) return false;
    return fs.existsSync(messagesIndexMarkerPath());
  }

  function hasAnyActiveRevisionFiles() {
    if (!ctx.storeDirPath) return false;
    const activeRoot = path.join(ctx.storeDirPath, ACTIVE_SUBDIR);
    const activeShards = readdirSafe(activeRoot);
    if (activeShards) {
      for (const shard of activeShards) {
        if (!SHARD_DIR_RE.test(shard)) continue;
        const names = readdirSafe(path.join(activeRoot, shard));
        if (!names) continue;
        for (const name of names) {
          if (name.startsWith('r-') && REVISION_FILE_RE.test(name)) return true;
        }
      }
    }
    const rootNames = readdirSafe(ctx.storeDirPath);
    if (rootNames) {
      for (const name of rootNames) {
        if (name.startsWith('r-') && REVISION_FILE_RE.test(name)) return true;
      }
    }
    return false;
  }

  function publishMessageIndex(messageId, requestId, stampMs = null) {
    if (!ctx.filePath) return { ok: false, skipped: true };
    const trimmed = normalizeMessageId(messageId);
    if (!trimmed || typeof requestId !== 'string' || requestId === '') {
      return { ok: false, skipped: true };
    }
    const msgHash = sha256Hex(trimmed);
    ensureShardDir(MESSAGES_SUBDIR, msgHash);
    const target = messageIndexPath(ctx.storeDirPath, trimmed, requestId);
    const envelope = {
      store_version: STORE_VERSION,
      message_id: trimmed,
      request_id: requestId,
    };
    const published = publishCasFile({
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

  function writeMessagesIndexMarker(opNow = ctx.now()) {
    if (!ctx.filePath) return false;
    if (hasMessagesIndexMarker()) return true;
    const stampMs = isoMs(opNow, Date.now());
    const target = messagesIndexMarkerPath();
    try {
      const published = publishCasFile({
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

  function findRequestIdByMessageId(messageId) {
    const trimmed = normalizeMessageId(messageId);
    if (trimmed === null) return null;

    if (!ctx.filePath) {
      const ids = ctx.memoryByMessageId.get(trimmed);
      if (!ids || ids.size === 0) return null;
      const matches = [];
      for (const requestId of ids) {
        const state = readMemoryState(requestId);
        if (!state.found || state.compacted) continue;
        if (normalizeMessageId(state.record?.message_id) !== trimmed) continue;
        matches.push(requestId);
      }
      if (matches.length === 0) return null;
      matches.sort();
      return matches[0];
    }

    if (!hasMessagesIndexMarker() && hasAnyActiveRevisionFiles()) {
      const merged = mergedReadMap();
      const matches = [];
      for (const [requestId, record] of merged.entries()) {
        if (normalizeMessageId(record?.message_id) === trimmed) {
          matches.push(requestId);
        }
      }
      if (matches.length === 0) return null;
      matches.sort();
      return matches[0];
    }

    const msgHash = sha256Hex(trimmed);
    const shardDir = messageShardDir(ctx.storeDirPath, msgHash);
    const names = readdirSafe(shardDir);
    const prefix = `m-${msgHash}.`;
    const matchedSet = new Set();

    if (names) {
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const match = MESSAGE_INDEX_FILE_RE.exec(name);
        if (!match || match[1] !== msgHash) continue;
        const reqHash = match[2];
        if (ctx.knownCompactedHashes.has(reqHash)) continue;
        const file = path.join(shardDir, name);
        const text = readText(file);
        if (text === null) continue;
        const entry = parseMessageIndexText(text, file, {
          expectedMessageHash: msgHash,
          expectedRequestHash: reqHash,
        });
        const state = readState(entry.requestId);
        if (!state.found || state.compacted) continue;
        if (normalizeMessageId(state.record?.message_id) !== trimmed) continue;
        matchedSet.add(state.record.request_id);
      }
    }

    const legacy = ctx.legacyAbsent ? null : readLegacyFile();
    if (legacy) {
      for (const [legacyId, raw] of legacy.requests.entries()) {
        if (!raw || typeof raw !== 'object') continue;
        if (normalizeMessageId(raw.message_id) !== trimmed) continue;
        const requestId = typeof raw.request_id === 'string' && raw.request_id !== '' ? raw.request_id : legacyId;
        const state = readState(requestId);
        if (state.compacted) continue;
        if (state.found) {
          if (normalizeMessageId(state.record?.message_id) === trimmed) {
            matchedSet.add(state.record.request_id);
          }
          continue;
        }
        matchedSet.add(requestId);
      }
    }

    if (matchedSet.size === 0) return null;
    const matches = [...matchedSet];
    matches.sort();
    return matches[0];
  }

  function ensureStoreDir() {
    ensurePrivateDir(ctx.storeDirPath);
  }

  function ensureShardDir(category, hash) {
    ensureStoreDir();
    const categoryDir = path.join(ctx.storeDirPath, category);
    ensurePrivateDir(categoryDir);
    const shardDir = path.join(categoryDir, shardPrefix(hash));
    ensurePrivateDir(shardDir);
    return shardDir;
  }

  function moveTombstoneToShard(hash, revision, sourcePath) {
    ensureShardDir(TOMBSTONES_SUBDIR, hash);
    const tombTarget = tombstoneRevisionPath(ctx.storeDirPath, hash, revision);
    if (path.resolve(sourcePath) !== path.resolve(tombTarget)) {
      try {
        fs.linkSync(sourcePath, tombTarget);
      } catch (error) {
        if (error?.code !== 'EEXIST') return sourcePath;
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

  function publishRevision(requestId, nextRevision, nextRecord, stampMs = null, { markIndexReady = true } = {}) {
    if (!ctx.filePath) {
      const previous = ctx.memory.get(requestId)?.record ?? null;
      ctx.memory.set(requestId, {
        revision: nextRevision,
        record: structuredClone(nextRecord),
      });
      if (nextRecord.status === COMPACTED_STATUS) {
        unindexMemoryMessage(requestId, previous);
      } else if (nextRevision === 1) {
        indexMemoryMessage(nextRecord);
      }
      return { ok: true, revision: nextRevision };
    }
    const publishingTombstone = nextRecord.status === COMPACTED_STATUS;
    const wasEmptyStore =
      markIndexReady &&
      nextRevision === 1 &&
      !publishingTombstone &&
      !hasMessagesIndexMarker() &&
      !hasAnyActiveRevisionFiles();
    const hash = sha256Hex(requestId);
    ensureShardDir(ACTIVE_SUBDIR, hash);
    const target = revisionPath(ctx.storeDirPath, requestId, nextRevision);
    const envelope = {
      store_version: STORE_VERSION,
      revision: nextRevision,
      write_id: randomUUID(),
      record: nextRecord,
    };
    const published = publishCasFile({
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
    const state = readState(requestId);
    if (state.found && state.revision === nextRevision && state.compacted === publishingTombstone) {
      if (nextRevision === 1 && !publishingTombstone) {
        publishMessageIndex(nextRecord.message_id, nextRecord.request_id, stampMs);
        if (wasEmptyStore) {
          writeMessagesIndexMarker(stampMs ?? ctx.now());
        }
      }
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

  function mutateRequest(requestId, opNow, evaluate, { retryOnConflict = false } = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    if (!ctx.filePath) {
      const state = readMemoryState(requestId);
      if (state.compacted) return { ok: false, reason: 'compacted', record: null };
      const decision = evaluate(state, opNow);
      if (decision.result !== undefined) return decision.result;
      const nextRevision = state.revision + 1;
      publishRevision(requestId, nextRevision, decision.nextRecord);
      return decision.afterSuccess
        ? decision.afterSuccess(decision.nextRecord)
        : { ok: true, record: structuredClone(decision.nextRecord) };
    }
    const state = readState(requestId);
    if (state.compacted) return { ok: false, reason: 'compacted', record: null };
    const decision = evaluate(state, opNow);
    if (decision.result !== undefined) return decision.result;
    const nextRevision = (state.found ? state.revision : 0) + 1;
    const stampMs = isoMs(opNow, Date.now());
    const pub = publishRevision(requestId, nextRevision, decision.nextRecord, stampMs);
    if (pub.ok) {
      onAfterWrite(opNow);
      return decision.afterSuccess
        ? decision.afterSuccess(decision.nextRecord)
        : { ok: true, record: structuredClone(decision.nextRecord) };
    }
    if (pub.conflict) {
      const reread = readState(requestId);
      if (reread.compacted) return { ok: false, reason: 'compacted', record: null };
      if (!reread.found) return { ok: false, reason: 'conflict', record: null };
      const second = evaluate(reread, opNow);
      if (second.result !== undefined) return second.result;
      if (retryOnConflict) {
        const retryRev = reread.revision + 1;
        const retryPub = publishRevision(requestId, retryRev, second.nextRecord, stampMs);
        if (retryPub.ok) {
          onAfterWrite(opNow);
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
          const third = readState(requestId);
          if (third.compacted) return { ok: false, reason: 'compacted', record: null };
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

  function finalRecord(requestId, fallback) {
    const state = readState(requestId);
    if (state.found && !state.compacted) return normalizeRecord(state.record);
    return fallback ? structuredClone(fallback) : null;
  }

  return {
    setAfterWrite,
    rememberCompactedHash,
    readdirSafe,
    readText,
    parseLegacyFileText,
    readLegacyFile,
    parseRevisionText,
    mergeRevisionMatches,
    collectRevisionMatchesForHash,
    hasTombstoneForHash,
    readRevisionEntriesForRequest,
    collectActiveRevisionFiles,
    attachMatchingTombstones,
    readAllRevisionGroups,
    readMemoryState,
    readActiveCandidateState,
    readState,
    readAllActiveStates,
    mergedReadMap,
    get,
    getRevisionState,
    findRequestIdByMessageId,
    list,
    getStatus,
    indexMemoryMessage,
    hasMessagesIndexMarker,
    publishMessageIndex,
    writeMessagesIndexMarker,
    ensureStoreDir,
    ensureShardDir,
    moveTombstoneToShard,
    publishRevision,
    mutateRequest,
    finalRecord,
  };
}
