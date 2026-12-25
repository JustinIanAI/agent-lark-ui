/**
 * Unified 3-generation rotation state machine (`.2` <- `.1` <- active)
 * with thin sync and async filesystem drivers.
 *
 * R4 fencing protocol:
 *  - Exclusive claim file (`${resolvedPath}.rotate`) holds `{ pid, token, created_at }`.
 *  - Stale claims are only stolen when age > ROTATE_CLAIM_TTL_MS and PID is dead
 *    (ESRCH; EPERM is live) or as a last resort past ROTATE_CLAIM_HARD_CAP_MS via
 *    atomic write-to-temp + rename.
 *  - Pre-rename checks verify both claim token and active inode; post-rename check
 *    verifies claim token only, creates a fresh `0o600` active file with
 *    `O_CREAT | O_EXCL | O_WRONLY`, and fsyncs the audit directory.
 *  - Release in `finally` unlinks the claim only if its token still matches ours.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';

import {
  ASYNC_ROTATE_MAX_ATTEMPTS,
  backoffDelayMs,
  EXCLUSIVE_WRITE_FLAGS,
  formatRotateClaim,
  getAuditFilePaths,
  isClaimLiveOwned,
  isClaimPidDead,
  isClaimStale,
  parseRotateClaim,
  ROTATE_CLAIM_HARD_CAP_MS,
  runAsync,
  runSync,
  SYNC_MAX_ATTEMPTS,
  sleep,
} from './policy.mjs';

function* readClaimStateSteps(io, claimPath) {
  const claim = yield io.readClaim(claimPath);
  if (!claim) return { claim: null, ageMs: Infinity };
  const ageMs = yield io.claimAgeMs(claimPath);
  return { claim, ageMs };
}

function* acquireClaimSteps(io, claimPath) {
  const token = randomUUID();
  const payload = formatRotateClaim({ pid: process.pid, token });
  const created = yield io.tryCreateClaim(claimPath, payload, token);
  if (created === 'EEXIST') {
    const { claim: foreign, ageMs } = yield* readClaimStateSteps(io, claimPath);
    if (!isClaimStale(foreign, ageMs)) return null;
    if (foreign && !isClaimPidDead(foreign)) {
      if (ageMs <= ROTATE_CLAIM_HARD_CAP_MS) return null;
      const reclaimed = yield io.stealClaimAtomically(claimPath);
      return reclaimed ? yield io.readClaim(claimPath) : null;
    }
    yield io.unlinkBestEffort(claimPath);
    return yield* acquireClaimSteps(io, claimPath);
  }
  return created;
}

function* rotateSteps(io, { resolvedPath, auditDir, maxFileBytes, maxAttempts, withBackoff }) {
  if ((yield io.fileSize(resolvedPath)) < maxFileBytes) return;
  const { first, second, claimPath } = getAuditFilePaths(resolvedPath);

  let claim = null;
  for (let attempt = 0; attempt < maxAttempts && !claim; attempt += 1) {
    claim = yield* acquireClaimSteps(io, claimPath);
    if (!claim) {
      const { claim: existing, ageMs } = yield* readClaimStateSteps(io, claimPath);
      if (isClaimStale(existing, ageMs)) {
        yield io.unlinkBestEffort(claimPath);
        continue;
      }
      if (isClaimLiveOwned(existing, ageMs)) break;
      if (withBackoff) {
        yield io.sleep(backoffDelayMs(attempt, 20, 200));
      }
    }
  }
  if (!claim) return;

  try {
    if ((yield io.fileSize(resolvedPath)) < maxFileBytes) return;
    const activeIno = yield io.statIno(resolvedPath);
    const token = claim.token;

    function* claimStillOurs() {
      const current = yield io.readClaim(claimPath);
      return Boolean(current && current.token === token);
    }

    function* stillOurs() {
      if (!(yield* claimStillOurs())) return false;
      const currentIno = yield io.statIno(resolvedPath);
      return currentIno !== null && currentIno === activeIno;
    }

    if (!(yield* stillOurs())) return;
    yield io.shiftRename(first, second);
    if (!(yield* stillOurs())) return;
    yield io.shiftRename(resolvedPath, first);
    if (!(yield* claimStillOurs())) return;
    yield io.createFreshActive(resolvedPath);
    yield io.fsyncDir(auditDir);
  } finally {
    const current = yield io.readClaim(claimPath);
    if (current && current.token === claim.token) {
      yield io.unlinkBestEffort(claimPath);
    }
  }
}

const syncRotationIo = {
  fileSize(file) {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  },
  statIno(file) {
    try {
      return fs.statSync(file).ino;
    } catch {
      return null;
    }
  },
  readClaim(claimPath) {
    try {
      return parseRotateClaim(fs.readFileSync(claimPath, 'utf8'));
    } catch {
      return null;
    }
  },
  claimAgeMs(claimPath) {
    try {
      return Date.now() - fs.statSync(claimPath).mtimeMs;
    } catch {
      return Infinity;
    }
  },
  tryCreateClaim(claimPath, payload, token) {
    try {
      const fd = fs.openSync(claimPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { pid: process.pid, token };
    } catch (error) {
      return error?.code === 'EEXIST' ? 'EEXIST' : null;
    }
  },
  stealClaimAtomically(claimPath) {
    const tmp = `${claimPath}.reclaim-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try {
        fs.writeFileSync(fd, formatRotateClaim({ pid: process.pid, token: randomUUID() }), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, claimPath);
      return true;
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort
      }
      return false;
    }
  },
  unlinkBestEffort(target) {
    try {
      fs.unlinkSync(target);
    } catch {
      // best-effort
    }
  },
  shiftRename(from, to) {
    try {
      fs.renameSync(from, to);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  },
  createFreshActive(resolvedPath) {
    try {
      const fd = fs.openSync(resolvedPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
      fs.closeSync(fd);
    } catch {
      // best-effort (e.g. EEXIST if a writer recreated it); append will surface real errors
    }
  },
  fsyncDir(dir) {
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // best-effort directory fsync
    }
  },
  sleep() {
    // Sync path never sleeps (bounded attempts only).
  },
};

const asyncRotationIo = {
  async fileSize(file) {
    try {
      return (await fsPromises.stat(file)).size;
    } catch {
      return 0;
    }
  },
  async statIno(file) {
    try {
      return (await fsPromises.stat(file)).ino;
    } catch {
      return null;
    }
  },
  async readClaim(claimPath) {
    try {
      return parseRotateClaim(await fsPromises.readFile(claimPath, 'utf8'));
    } catch {
      return null;
    }
  },
  async claimAgeMs(claimPath) {
    try {
      return Date.now() - (await fsPromises.stat(claimPath)).mtimeMs;
    } catch {
      return Infinity;
    }
  },
  async tryCreateClaim(claimPath, payload, token) {
    let handle = null;
    try {
      handle = await fsPromises.open(claimPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      return { pid: process.pid, token };
    } catch (error) {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      return error?.code === 'EEXIST' ? 'EEXIST' : null;
    }
  },
  async stealClaimAtomically(claimPath) {
    const tmp = `${claimPath}.reclaim-${process.pid}-${randomUUID().slice(0, 8)}`;
    let handle = null;
    try {
      handle = await fsPromises.open(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      await handle.writeFile(formatRotateClaim({ pid: process.pid, token: randomUUID() }), 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fsPromises.rename(tmp, claimPath);
      return true;
    } catch {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      try {
        await fsPromises.unlink(tmp);
      } catch {
        // best-effort
      }
      return false;
    }
  },
  async unlinkBestEffort(target) {
    try {
      await fsPromises.unlink(target);
    } catch {
      // best-effort
    }
  },
  async shiftRename(from, to) {
    try {
      await fsPromises.rename(from, to);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  },
  async createFreshActive(resolvedPath) {
    let handle = null;
    try {
      handle = await fsPromises.open(resolvedPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
    } catch {
      // best-effort (e.g. EEXIST if a writer recreated it); append will surface real errors
    } finally {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
    }
  },
  async fsyncDir(dir) {
    let dirHandle = null;
    try {
      dirHandle = await fsPromises.open(dir, fs.constants.O_RDONLY);
      await dirHandle.sync();
    } catch {
      // best-effort directory fsync
    } finally {
      if (dirHandle !== null) {
        try {
          await dirHandle.close();
        } catch {
          // ignore
        }
      }
    }
  },
  sleep,
};

export function rotateIfNeededSync({ resolvedPath, auditDir, maxFileBytes }) {
  return runSync(
    rotateSteps(syncRotationIo, {
      resolvedPath,
      auditDir,
      maxFileBytes,
      maxAttempts: SYNC_MAX_ATTEMPTS,
      withBackoff: false,
    }),
  );
}

export function rotateIfNeededAsync({ resolvedPath, auditDir, maxFileBytes }) {
  return runAsync(
    rotateSteps(asyncRotationIo, {
      resolvedPath,
      auditDir,
      maxFileBytes,
      maxAttempts: ASYNC_ROTATE_MAX_ATTEMPTS,
      withBackoff: true,
    }),
  );
}
