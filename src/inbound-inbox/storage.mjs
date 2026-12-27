/**
 * Partitioned CAS revision storage for `src/inbound-inbox/` (`active/`,
 * `terminal/`, and legacy flat root).
 *
 * Owns directory scanning, highest-revision resolution, kernel-atomic
 * `linkSync` publish with mandatory post-link re-scan, and whole-envelope
 * scrubbing before every write.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  publishCasFile,
  readDirSafe,
  readHardenedText,
  unlinkBestEffort,
} from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  DELIVERY_STATES,
  INBOUND_INBOX_VERSION,
  INBOUND_MAX_RECORD_BYTES,
  RECORD_RE,
  TMP_FILE_PREFIX,
  canonicalTuple,
  inboxError,
  isTerminalState,
  withRecordDefaults,
} from './policy.mjs';

export function createInboxStorage({
  inboxDir,
  scrubber,
  ensureDirOnCreate = true,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  mkdirSync = fs.mkdirSync,
  readdirSync = fs.readdirSync,
  unlinkSync = fs.unlinkSync,
  linkSync = fs.linkSync,
}) {
  const activeDir = path.join(inboxDir, 'active');
  const terminalDir = path.join(inboxDir, 'terminal');
  const hotDirs = [activeDir, inboxDir];
  const allDirs = [activeDir, terminalDir, inboxDir];
  const customReadFileSync = readFileSync !== fs.readFileSync ? readFileSync : null;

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

  /**
   * wx temp + fsync + linkSync CAS publish. Returns { ok: false, conflict:
   * true } on EEXIST — a stale writer loses the race, never a silent
   * overwrite. Other I/O failures (including fsync) throw INBOX_IO_ERROR
   * and are NOT swallowed.
   */
  function publish(messageId, envelope, rev) {
    const terminal = isTerminalState(envelope?.state);
    const targetDir = terminal ? terminalDir : activeDir;
    const target = recordPath(messageId, rev, targetDir);
    const published = publishCasFile({
      dir: targetDir,
      tmpPrefix: TMP_FILE_PREFIX,
      ensureDir: true,
      targetPath: target,
      payload: envelope,
      fsync: true,
      mkdirSync,
      writeFileSync,
      linkSync,
      unlinkSync,
      onError: (error) => inboxError('INBOX_IO_ERROR', 'Unable to publish inbox revision.', { cause: error }),
    });
    if (!published.ok) return { ok: false, conflict: true };
    // Mandatory post-link highest-revision re-scan across active, terminal, and legacy root.
    const fresh = readHighestWithCandidates(messageId);
    const sameRevInOtherDir = fresh.candidates.some(
      (candidate) => candidate.revision === rev && candidate.dir !== targetDir,
    );
    if (!sameRevInOtherDir && fresh.entry && fresh.revision === rev && fresh.dir === targetDir) {
      if (terminal) {
        // Best-effort cleanup of superseded revisions in active/ and legacy root.
        for (const candidate of fresh.candidates) {
          if ((candidate.dir === activeDir || candidate.dir === inboxDir) && candidate.revision < rev) {
            unlinkBestEffort(path.join(candidate.dir, candidate.name), unlinkSync);
          }
        }
      }
      return { ok: true, revision: rev, entry: fresh.entry, conflict: false };
    }
    unlinkBestEffort(target, unlinkSync);
    return { ok: false, conflict: true, revision: rev, entry: fresh.entry };
  }

  /**
   * Whole-envelope scrubbing (ADR-RID-010): serialize → scrub the ENTIRE
   * JSON string → parse back, so EVERY string field is scrubbed.
   */
  function scrubEnvelope(envelope) {
    return JSON.parse(scrubber(JSON.stringify(envelope)));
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
    return scanRecords(hotDirs);
  }

  function allHistoryRecords() {
    return scanRecords(allDirs);
  }

  function watermarkPath(chatId) {
    return path.join(inboxDir, 'watermarks', `${sha256Hex(chatId)}.json`);
  }

  return {
    inboxDir,
    activeDir,
    terminalDir,
    hotDirs,
    allDirs,
    ensureDir,
    readdirSafe,
    recordPath,
    collectRevisionGroupsFromDirEntries,
    collectRevisionGroups,
    candidateFilesForHash,
    readRevisionCandidate,
    readHighestFromCandidates,
    readHighestWithCandidates,
    readHighest,
    readRecord,
    publish,
    scrubEnvelope,
    readFileSafe,
    scanRecords,
    liveRecords,
    allHistoryRecords,
    watermarkPath,
  };
}
