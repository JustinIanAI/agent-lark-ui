/**
 * Package-private POSIX CAS and hardened file I/O primitives shared by
 * file-backed stores (`outbox-store`, `feed-dedup`, `inbound-inbox`,
 * `hitl-store`).
 *
 * Intentionally stateless, zero external dependencies, and not re-exported
 * from `src/index.mjs` or `package.json`.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_ORPHAN_TMP_MAX_AGE_MS = 600_000;
export const DEFAULT_MAX_ENTRY_BYTES = 256_000;
export const DEFAULT_TMP_PREFIX = '.tmp-';
export const DEFAULT_ASYNC_CONCURRENCY = 16;

const READ_CHUNK_BYTES = 64 * 1024;
const NATIVE_READ_FILE_SYNC = fs.readFileSync;
const NATIVE_READ_FILE_ASYNC = fsPromises.readFile;

export function isoMs(value, fallback = NaN) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function isoNow(value, fallbackMs = Date.now()) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return new Date(fallbackMs).toISOString();
}

export function unlinkBestEffort(file, unlinkSync = fs.unlinkSync) {
  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export async function unlinkBestEffortAsync(file, unlink = fsPromises.unlink) {
  try {
    await unlink(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recursively create a private directory (`0o700`) and apply best-effort
 * `chmodSync` mode hardening.
 */
export function ensurePrivateDir(dir, { mkdirSync = fs.mkdirSync, chmodSync = fs.chmodSync } = {}) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort mode hardening
  }
}

/**
 * Async variant of `ensurePrivateDir`: recursively creates a private directory
 * (`0o700`) and applies best-effort `chmod` mode hardening.
 */
export async function ensurePrivateDirAsync(dir, { mkdir = fsPromises.mkdir, chmod = fsPromises.chmod } = {}) {
  if (!dir) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    // best-effort mode hardening
  }
}

/**
 * Read directory entries, returning `emptyValue` (`null` or `[]`) on `ENOENT`
 * and delegating all other errors to `onError(error, dir)` when provided.
 */
export function readDirSafe(dir, { emptyValue = null, onError = null, readdirSync = fs.readdirSync } = {}) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyValue;
    if (typeof onError === 'function') {
      throw onError(error, dir);
    }
    throw error;
  }
}

/**
 * Hardened UTF-8 file read: `lstatSync` regular-file check, `O_RDONLY | O_NOFOLLOW`
 * open, `fstatSync` regular-file and `maxBytes` enforcement, and 64 KiB chunked
 * bounded reads.
 *
 * Returns `{ text: null, quarantined: false }` on `ENOENT`, and fails closed
 * with `{ text: null, quarantined: true }` for symlinks, non-regular files,
 * oversized files, or other read errors.
 */
export function readHardenedText(file, { maxBytes = DEFAULT_MAX_ENTRY_BYTES, readFileSync = null } = {}) {
  let fd = null;
  try {
    const lstat = fs.lstatSync(file);
    if (!lstat.isFile()) return { text: null, quarantined: true };
    if (Number.isFinite(maxBytes) && lstat.size > maxBytes) {
      return { text: null, quarantined: true };
    }
    const customRead =
      readFileSync && readFileSync !== fs.readFileSync
        ? readFileSync
        : fs.readFileSync !== NATIVE_READ_FILE_SYNC
          ? fs.readFileSync
          : null;
    if (customRead) {
      const text = customRead(file, 'utf8');
      if (typeof text !== 'string' || (Number.isFinite(maxBytes) && Buffer.byteLength(text, 'utf8') > maxBytes)) {
        return { text: null, quarantined: true };
      }
      return { text, quarantined: false };
    }
    let flags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { text: null, quarantined: true };
    if (Number.isFinite(maxBytes) && stat.size > maxBytes) {
      return { text: null, quarantined: true };
    }
    const chunks = [];
    let total = 0;
    while (total < stat.size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, stat.size - total));
      const read = fs.readSync(fd, chunk, 0, chunk.length, total);
      if (read === 0) break;
      total += read;
      if (Number.isFinite(maxBytes) && total > maxBytes) {
        return { text: null, quarantined: true };
      }
      chunks.push(chunk.subarray(0, read));
    }
    return { text: Buffer.concat(chunks).toString('utf8'), quarantined: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: null, quarantined: false };
    // ELOOP / ENOENT-on-symlink / permission errors are deterministic
    // corruption: fail closed, never silently skip.
    return { text: null, quarantined: true };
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

/**
 * Async variant of `readDirSafe`: reads directory entries via `fs/promises`,
 * returning `emptyValue` (`null` or `[]`) on `ENOENT` and delegating all other
 * errors to `onError(error, dir)` when provided.
 */
export async function readDirSafeAsync(dir, { emptyValue = null, onError = null, readdir = fsPromises.readdir } = {}) {
  try {
    return await readdir(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyValue;
    if (typeof onError === 'function') {
      throw onError(error, dir);
    }
    throw error;
  }
}

/**
 * Async variant of `readHardenedText`: `fsPromises.lstat` regular-file check,
 * `O_RDONLY | O_NOFOLLOW` open, `fh.stat()` regular-file and `maxBytes`
 * enforcement, and 64 KiB chunked bounded reads.
 *
 * Returns `{ text: null, quarantined: false }` on `ENOENT`, and fails closed
 * with `{ text: null, quarantined: true }` for symlinks, non-regular files,
 * oversized files, or other read errors.
 */
export async function readHardenedTextAsync(file, { maxBytes = DEFAULT_MAX_ENTRY_BYTES, readFile = null } = {}) {
  let fh = null;
  try {
    const lstat = await fsPromises.lstat(file);
    if (!lstat.isFile()) return { text: null, quarantined: true };
    if (Number.isFinite(maxBytes) && lstat.size > maxBytes) {
      return { text: null, quarantined: true };
    }
    const customRead =
      readFile && readFile !== fsPromises.readFile
        ? readFile
        : fsPromises.readFile !== NATIVE_READ_FILE_ASYNC
          ? fsPromises.readFile
          : null;
    if (customRead) {
      const text = await customRead(file, 'utf8');
      if (typeof text !== 'string' || (Number.isFinite(maxBytes) && Buffer.byteLength(text, 'utf8') > maxBytes)) {
        return { text: null, quarantined: true };
      }
      return { text, quarantined: false };
    }
    let flags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    fh = await fsPromises.open(file, flags);
    const stat = await fh.stat();
    if (!stat.isFile()) return { text: null, quarantined: true };
    if (Number.isFinite(maxBytes) && stat.size > maxBytes) {
      return { text: null, quarantined: true };
    }
    const chunks = [];
    let total = 0;
    while (total < stat.size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, stat.size - total));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (Number.isFinite(maxBytes) && total > maxBytes) {
        return { text: null, quarantined: true };
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return { text: Buffer.concat(chunks).toString('utf8'), quarantined: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: null, quarantined: false };
    return { text: null, quarantined: true };
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Atomic POSIX compare-and-swap file publish:
 *   1. Optionally ensure `dir` exists (`0o700`) and allocate `tempPath`.
 *   2. Open `tempPath` exclusively (`wx`, mode `0o600`).
 *   3. Write UTF-8 `text` (or JSON-serialized `payload`) and optionally `fsyncSync(fd)`.
 *   4. Close `fd` and optionally apply best-effort `utimesSync` stamping.
 *   5. Hard-link `tempPath` -> `targetPath` via `linkSync`.
 *   6. Unlink `tempPath` on every exit path (when created).
 *
 * Returns `{ ok: true }` on success, `{ ok: false, conflict: true }` on
 * `EEXIST`, and delegates non-conflict errors to `onWriteError` / `onLinkError`
 * / `onError`.
 */
export function publishCasFile({
  dir = null,
  tmpPrefix = DEFAULT_TMP_PREFIX,
  ensureDir = false,
  tempPath = null,
  targetPath = undefined,
  text = undefined,
  payload = undefined,
  fsync = true,
  stampMs = null,
  onError = null,
  onWriteError = null,
  onLinkError = null,
  mkdirSync = fs.mkdirSync,
  chmodSync = fs.chmodSync,
  openSync = fs.openSync,
  writeFileSync = fs.writeFileSync,
  fsyncSync = fs.fsyncSync,
  closeSync = fs.closeSync,
  utimesSync = fs.utimesSync,
  linkSync = fs.linkSync,
  unlinkSync = fs.unlinkSync,
}) {
  if (ensureDir && dir) {
    ensurePrivateDir(dir, { mkdirSync, chmodSync });
  }
  const resolvedTemp = tempPath ?? path.join(dir, `${tmpPrefix}${process.pid}-${randomUUID()}`);
  const body = text !== undefined ? text : typeof payload === 'string' ? payload : JSON.stringify(payload);
  let fd = null;
  let created = false;
  let phase = 'write';
  try {
    fd = openSync(resolvedTemp, 'wx', 0o600);
    created = true;
    writeFileSync(fd, body, 'utf8');
    if (fsync) {
      fsyncSync(fd);
    }
    closeSync(fd);
    fd = null;
    if (Number.isFinite(stampMs)) {
      try {
        const at = new Date(stampMs);
        utimesSync(resolvedTemp, at, at);
      } catch {
        // best-effort logical mtime stamp for orphan-temp age checks
      }
    }
    phase = 'link';
    linkSync(resolvedTemp, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    if (created) {
      unlinkBestEffort(resolvedTemp, unlinkSync);
    }
    if (error?.code === 'EEXIST' && (phase === 'link' || !onWriteError)) {
      return { ok: false, conflict: true };
    }
    const errorFactory = phase === 'write' ? (onWriteError ?? onError) : (onLinkError ?? onError);
    if (typeof errorFactory === 'function') {
      throw errorFactory(error, { phase, tempPath: resolvedTemp, targetPath });
    }
    throw error;
  }
  unlinkBestEffort(resolvedTemp, unlinkSync);
  return { ok: true };
}

/**
 * Async atomic POSIX compare-and-swap file publish using `node:fs/promises`:
 *   1. Optionally ensure `dir` exists (`0o700`) and allocate `tempPath`.
 *   2. Open `tempPath` exclusively (`wx`, mode `0o600`).
 *   3. Write UTF-8 `text` (or JSON-serialized `payload`) and optionally `fh.sync()`.
 *   4. Close `fh` and optionally apply best-effort `utimes` stamping.
 *   5. Hard-link `tempPath` -> `targetPath` via `fsPromises.link`.
 *   6. Unlink `tempPath` on every exit path (when created).
 *
 * Returns `{ ok: true }` on success, `{ ok: false, conflict: true }` on
 * `EEXIST`, and delegates non-conflict errors to `onWriteError` / `onLinkError`
 * / `onError`.
 */
export async function publishCasFileAsync({
  dir = null,
  tmpPrefix = DEFAULT_TMP_PREFIX,
  ensureDir = false,
  tempPath = null,
  targetPath = undefined,
  text = undefined,
  payload = undefined,
  fsync = true,
  stampMs = null,
  onError = null,
  onWriteError = null,
  onLinkError = null,
  mkdir = fsPromises.mkdir,
  chmod = fsPromises.chmod,
  open = fsPromises.open,
  utimes = fsPromises.utimes,
  link = fsPromises.link,
  unlink = fsPromises.unlink,
}) {
  if (ensureDir && dir) {
    await ensurePrivateDirAsync(dir, { mkdir, chmod });
  }
  const resolvedTemp = tempPath ?? path.join(dir, `${tmpPrefix}${process.pid}-${randomUUID()}`);
  const body = text !== undefined ? text : typeof payload === 'string' ? payload : JSON.stringify(payload);
  let fh = null;
  let created = false;
  let phase = 'write';
  try {
    fh = await open(resolvedTemp, 'wx', 0o600);
    created = true;
    await fh.writeFile(body, 'utf8');
    if (fsync) {
      await fh.sync();
    }
    await fh.close();
    fh = null;
    if (Number.isFinite(stampMs)) {
      try {
        const at = new Date(stampMs);
        await utimes(resolvedTemp, at, at);
      } catch {
        // best-effort logical mtime stamp for orphan-temp age checks
      }
    }
    phase = 'link';
    await link(resolvedTemp, targetPath);
  } catch (error) {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // ignore close failure
      }
    }
    if (created) {
      await unlinkBestEffortAsync(resolvedTemp, unlink);
    }
    if (error?.code === 'EEXIST' && (phase === 'link' || !onWriteError)) {
      return { ok: false, conflict: true };
    }
    const errorFactory = phase === 'write' ? (onWriteError ?? onError) : (onLinkError ?? onError);
    if (typeof errorFactory === 'function') {
      throw errorFactory(error, { phase, tempPath: resolvedTemp, targetPath });
    }
    throw error;
  }
  await unlinkBestEffortAsync(resolvedTemp, unlink);
  return { ok: true };
}

/**
 * Atomic POSIX file write via exclusive temp file (`wx`, `0o600`), mode
 * hardening (`fchmodSync` with `chmodSync` fallback), and `renameSync`.
 *
 * Ensures the parent directory exists (`0o700`) and cleans up the fd and
 * temp file on any error.
 *
 * @param {string} targetPath
 * @param {string | Uint8Array} data
 * @param {{ mode?: number, encoding?: BufferEncoding }} [options]
 */
export function writeFileAtomic(targetPath, data, { mode = 0o600, encoding = undefined } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    if (encoding !== undefined && typeof data === 'string') {
      fs.writeFileSync(fd, data, encoding);
    } else {
      fs.writeFileSync(fd, data);
    }
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      fs.chmodSync(tmp, mode);
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    unlinkBestEffort(tmp);
    throw error;
  }
}

/**
 * Async variant of `writeFileAtomic`: exclusive temp file (`wx`, `0o600`),
 * mode hardening (`fh.chmod` with `fsPromises.chmod` fallback), and atomic
 * `fsPromises.rename`.
 *
 * @param {string} targetPath
 * @param {string | Uint8Array} data
 * @param {{ mode?: number, encoding?: BufferEncoding }} [options]
 */
export async function writeFileAtomicAsync(targetPath, data, { mode = 0o600, encoding = undefined } = {}) {
  const dir = path.dirname(targetPath);
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fh;
  try {
    fh = await fsPromises.open(tmp, 'wx', 0o600);
    if (encoding !== undefined && typeof data === 'string') {
      await fh.writeFile(data, encoding);
    } else {
      await fh.writeFile(data);
    }
    try {
      await fh.chmod(mode);
    } catch {
      await fsPromises.chmod(tmp, mode);
    }
    await fh.close();
    fh = undefined;
    await fsPromises.rename(tmp, targetPath);
  } catch (error) {
    if (fh !== undefined) {
      try {
        await fh.close();
      } catch {
        // ignore close failure
      }
    }
    await unlinkBestEffortAsync(tmp);
    throw error;
  }
}

/**
 * Single-pass grouping of revision filenames by logical key with ascending or
 * descending revision sort.
 */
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

/**
 * Returns true if the PID encoded in a temp filename (`<prefix><pid>-...`)
 * still refers to a live process.
 */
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

/**
 * Bounded orphan temp file cleanup with optional PID-liveness protection
 * against skewed logical clocks.
 */
export function sweepOrphanTemps(
  dir,
  names,
  {
    prefixes = [DEFAULT_TMP_PREFIX],
    nowMs = undefined,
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
      if (nowMs - stat.mtimeMs <= maxAgeMs) continue;
      if (checkOwnerAlive && tempOwnerAlive(name, matchedPrefix) && realNowMs - stat.mtimeMs <= maxAgeMs) {
        continue;
      }
      unlinkSync(file);
      removed += 1;
    } catch {
      // best-effort
    }
  }
  return removed;
}

/**
 * Async variant of `sweepOrphanTemps`: bounded orphan temp file cleanup using
 * `fs/promises` and `mapBoundedAsync` with optional PID-liveness protection
 * against skewed logical clocks.
 */
export async function sweepOrphanTempsAsync(
  dir,
  names,
  {
    prefixes = [DEFAULT_TMP_PREFIX],
    nowMs = undefined,
    realNowMs = Date.now(),
    maxAgeMs = DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
    checkOwnerAlive = true,
    stat = fsPromises.stat,
    unlink = fsPromises.unlink,
    concurrency = DEFAULT_ASYNC_CONCURRENCY,
  } = {},
) {
  if (!dir || !names) return 0;
  const candidates = [];
  for (const name of names) {
    const matchedPrefix = prefixes.find((prefix) => name.startsWith(prefix));
    if (!matchedPrefix) continue;
    candidates.push({ name, matchedPrefix });
  }
  if (candidates.length === 0) return 0;
  const counts = await mapBoundedAsync(
    candidates,
    async ({ name, matchedPrefix }) => {
      const file = path.join(dir, name);
      try {
        const st = await stat(file);
        if (nowMs - st.mtimeMs <= maxAgeMs) return 0;
        if (checkOwnerAlive && tempOwnerAlive(name, matchedPrefix) && realNowMs - st.mtimeMs <= maxAgeMs) {
          return 0;
        }
        await unlink(file);
        return 1;
      } catch {
        // best-effort
        return 0;
      }
    },
    { concurrency },
  );
  let removed = 0;
  for (const count of counts) removed += count;
  return removed;
}

/**
 * Run an async worker over `items` with bounded concurrency (preventing EMFILE)
 * and optional `setImmediate` yields between batches so CPU work (JSON.parse,
 * hashing) does not stall the shared event loop.
 *
 * @template T, R
 * @param {Iterable<T>} items
 * @param {(item: T, index: number) => Promise<R> | R} worker
 * @param {{ concurrency?: number, yieldBetweenBatches?: boolean }} [options]
 * @returns {Promise<R[]>}
 */
export async function mapBoundedAsync(
  items,
  worker,
  { concurrency = DEFAULT_ASYNC_CONCURRENCY, yieldBetweenBatches = true } = {},
) {
  const list = Array.isArray(items) ? items : [...items];
  if (list.length === 0) return [];
  const batchSize = Math.max(1, Math.trunc(concurrency));
  const results = new Array(list.length);
  for (let offset = 0; offset < list.length; offset += batchSize) {
    const end = Math.min(offset + batchSize, list.length);
    const batch = new Array(end - offset);
    for (let i = offset; i < end; i += 1) {
      batch[i - offset] = Promise.resolve().then(() => worker(list[i], i));
    }
    const settled = await Promise.all(batch);
    for (let i = 0; i < settled.length; i += 1) {
      results[offset + i] = settled[i];
    }
    if (yieldBetweenBatches && end < list.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return results;
}
