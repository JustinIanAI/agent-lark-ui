/**
 * Package-private POSIX CAS and hardened file I/O primitives shared by
 * file-backed stores (`outbox-store`, `feed-dedup`, `inbound-inbox`,
 * `hitl-store`).
 *
 * Intentionally stateless, zero external dependencies, and not re-exported
 * from `src/index.mjs` or `package.json`.
 */

import fs from 'node:fs';

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Recursively create a private directory (`0o700`) and apply best-effort
 * `chmodSync` mode hardening.
 */
export function ensurePrivateDir(
  dir,
  { mkdirSync = fs.mkdirSync, chmodSync = fs.chmodSync } = {},
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort mode hardening
  }
}

/**
 * Read directory entries, returning `emptyValue` (`null` or `[]`) on `ENOENT`
 * and delegating all other errors to `onError(error, dir)` when provided.
 */
export function readDirSafe(
  dir,
  {
    emptyValue = null,
    onError = null,
    readdirSync = fs.readdirSync,
  } = {},
) {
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
export function readHardenedText(
  file,
  { maxBytes, readFileSync = fs.readFileSync } = {},
) {
  let fd = null;
  try {
    const lstat = fs.lstatSync(file);
    if (!lstat.isFile()) return { text: null, quarantined: true };
    if (Number.isFinite(maxBytes) && lstat.size > maxBytes) {
      return { text: null, quarantined: true };
    }
    if (readFileSync !== fs.readFileSync) {
      const text = readFileSync(file, 'utf8');
      if (
        typeof text !== 'string' ||
        (Number.isFinite(maxBytes) && Buffer.byteLength(text, 'utf8') > maxBytes)
      ) {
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
      chunks.push(chunk.subarray(0, read));
      total += read;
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
 * Atomic POSIX compare-and-swap file publish:
 *   1. Open `tempPath` exclusively (`wx`, mode `0o600`).
 *   2. Write UTF-8 `text` and optionally `fsyncSync(fd)`.
 *   3. Close `fd` and optionally apply best-effort `utimesSync` stamping.
 *   4. Hard-link `tempPath` -> `targetPath` via `linkSync`.
 *   5. Unlink `tempPath` on every exit path (when created).
 *
 * Returns `{ ok: true }` on success, `{ ok: false, conflict: true }` on
 * `EEXIST`, and delegates non-conflict errors to `onWriteError` / `onLinkError`
 * / `onError`.
 */
export function publishCasFile({
  tempPath,
  targetPath,
  text,
  fsync = true,
  stampMs = null,
  onError = null,
  onWriteError = null,
  onLinkError = null,
  openSync = fs.openSync,
  writeFileSync = fs.writeFileSync,
  fsyncSync = fs.fsyncSync,
  closeSync = fs.closeSync,
  utimesSync = fs.utimesSync,
  linkSync = fs.linkSync,
  unlinkSync = fs.unlinkSync,
}) {
  let fd = null;
  let created = false;
  let phase = 'write';
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    created = true;
    writeFileSync(fd, text, 'utf8');
    if (fsync) {
      fsyncSync(fd);
    }
    closeSync(fd);
    fd = null;
    if (Number.isFinite(stampMs)) {
      try {
        const at = new Date(stampMs);
        utimesSync(tempPath, at, at);
      } catch {
        // best-effort logical mtime stamp for orphan-temp age checks
      }
    }
    phase = 'link';
    linkSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    if (created) {
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
    }
    if (error?.code === 'EEXIST' && (phase === 'link' || !onWriteError)) {
      return { ok: false, conflict: true };
    }
    const errorFactory =
      phase === 'write'
        ? (onWriteError ?? onError)
        : (onLinkError ?? onError);
    if (typeof errorFactory === 'function') {
      throw errorFactory(error, { phase, tempPath, targetPath });
    }
    throw error;
  }
  try {
    unlinkSync(tempPath);
  } catch {
    // ignore cleanup failure
  }
  return { ok: true };
}
