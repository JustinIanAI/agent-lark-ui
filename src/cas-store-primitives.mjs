/**
 * Zero-dependency leaf module for flat-directory CAS persistence primitives:
 * hardened O_NOFOLLOW/bounded reads, wx+fsync+linkSync atomic publish,
 * single-pass revision grouping, and PID-liveness-aware orphan temp cleanup.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ORPHAN_TMP_MAX_AGE_MS = 600_000;
export const DEFAULT_MAX_ENTRY_BYTES = 256_000;
export const DEFAULT_TMP_PREFIX = '.tmp-';

export function ensureStoreDir(dir, { mkdirSync = fs.mkdirSync, chmodSync = fs.chmodSync } = {}) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort mode hardening
  }
}

export function readdirSafe(dir, { readdirSync = fs.readdirSync, missingValue = null, onError = null } = {}) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return missingValue;
    if (onError) throw onError(error);
    throw error;
  }
}

export function readHardenedText(file, { maxBytes = DEFAULT_MAX_ENTRY_BYTES, readFileSync = null } = {}) {
  let fd = null;
  try {
    const lstat = fs.lstatSync(file);
    if (!lstat.isFile()) return { ok: false, kind: 'quarantined', text: null, quarantined: true, error: null };
    if (lstat.size > maxBytes) return { ok: false, kind: 'quarantined', text: null, quarantined: true, error: null };
    if (readFileSync) {
      const text = readFileSync(file, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { ok: false, kind: 'quarantined', text: null, quarantined: true, error: null };
      }
      return { ok: true, kind: 'ok', text, quarantined: false, error: null };
    }
    let flags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') flags |= fs.constants.O_NOFOLLOW;
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return { ok: false, kind: 'quarantined', text: null, quarantined: true, error: null };
    }
    const chunks = [];
    let total = 0;
    while (total < stat.size) {
      const chunk = Buffer.alloc(Math.min(65_536, stat.size - total));
      const read = fs.readSync(fd, chunk, 0, chunk.length, total);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) {
        return { ok: false, kind: 'quarantined', text: null, quarantined: true, error: null };
      }
      chunks.push(chunk.subarray(0, read));
    }
    return { ok: true, kind: 'ok', text: Buffer.concat(chunks).toString('utf8'), quarantined: false, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, kind: 'enoent', text: null, quarantined: false, error };
    return { ok: false, kind: 'quarantined', text: null, quarantined: true, error };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function publishCasFile(
  dir,
  targetPath,
  payload,
  {
    tmpPrefix = DEFAULT_TMP_PREFIX,
    stampMs = null,
    ensureDir = true,
    mkdirSync = fs.mkdirSync,
    chmodSync = fs.chmodSync,
    openSync = fs.openSync,
    writeFileSync = fs.writeFileSync,
    fsyncSync = fs.fsyncSync,
    closeSync = fs.closeSync,
    linkSync = fs.linkSync,
    unlinkSync = fs.unlinkSync,
    utimesSync = fs.utimesSync,
    onError = null,
  } = {},
) {
  if (ensureDir) ensureStoreDir(dir, { mkdirSync, chmodSync });
  const temp = path.join(dir, `${tmpPrefix}${process.pid}-${randomUUID()}`);
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  let fd = null;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (Number.isFinite(stampMs)) {
      try {
        const at = new Date(stampMs);
        utimesSync(temp, at, at);
      } catch {
        // best-effort logical mtime stamp
      }
    }
    linkSync(temp, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // ignore cleanup failure
    }
    if (error?.code === 'EEXIST') return { ok: false, conflict: true };
    if (onError) throw onError(error);
    throw error;
  }
  try {
    unlinkSync(temp);
  } catch {
    // ignore cleanup failure
  }
  return { ok: true, conflict: false };
}

export function groupRevisionFiles(
  names,
  pattern,
  { keyFn = (match) => match[1], revFn = (match) => Number(match[2]), sortOrder = 'asc', filterKey = null } = {},
) {
  const groups = new Map();
  if (!names) return groups;
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const key = keyFn(match);
    if (filterKey && !filterKey(key)) continue;
    const revision = revFn(match);
    if (!Number.isInteger(revision) || revision < 1) continue;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({ name, revision });
  }
  const cmp = sortOrder === 'desc' ? (a, b) => b.revision - a.revision : (a, b) => a.revision - b.revision;
  for (const list of groups.values()) list.sort(cmp);
  return groups;
}

export function tempOwnerAlive(name, prefix = DEFAULT_TMP_PREFIX) {
  if (!name.startsWith(prefix)) return false;
  const match = /^(\d+)-/.exec(name.slice(prefix.length));
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function sweepOrphanTemps(
  dir,
  names,
  {
    prefixes = [DEFAULT_TMP_PREFIX],
    nowMs,
    realNowMs = Date.now(),
    maxAgeMs = DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
    checkOwnerAlive = true,
    statSync = fs.statSync,
    unlinkSync = fs.unlinkSync,
  } = {},
) {
  if (!dir || !names) return 0;
  let removed = 0;
  for (const name of names) {
    const matchedPrefix = prefixes.find((prefix) => name.startsWith(prefix));
    if (!matchedPrefix) continue;
    const file = path.join(dir, name);
    try {
      const stat = statSync(file);
      const staleLogically = nowMs - stat.mtimeMs > maxAgeMs;
      if (!staleLogically) continue;
      if (checkOwnerAlive) {
        const ownerAlive = tempOwnerAlive(name, matchedPrefix);
        const staleReally = realNowMs - stat.mtimeMs > maxAgeMs;
        if (ownerAlive && !staleReally) continue;
      }
      unlinkSync(file);
      removed += 1;
    } catch {
      // best-effort cleanup
    }
  }
  return removed;
}
