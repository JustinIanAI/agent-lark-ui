/**
 * Sync and async JSONL audit log storage drivers backed by shared policy
 * helpers and the unified rotation state machine.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import { defaultScrubber } from '../secret-scrub.mjs';
import {
  ASYNC_OPEN_MAX_ATTEMPTS,
  ASYNC_SALT_MAX_ATTEMPTS,
  AUDIT_MAX_FILE_BYTES,
  AUDIT_SALT_FILE,
  AuditLogError,
  actorHash,
  backoffDelayMs,
  EXCLUSIVE_WRITE_FLAGS,
  getAuditFilePaths,
  maskedDisplayForm,
  normalizeAuditEvent,
  parseAuditLine,
  READ_FLAGS,
  resolveConfiguredSalt,
  runAsync,
  runSync,
  SYNC_MAX_ATTEMPTS,
  sleep,
} from './policy.mjs';
import { rotateIfNeededAsync, rotateIfNeededSync } from './rotation.mjs';

function closeSyncQuietly(fd) {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {
    // ignore
  }
}

async function closeAsyncQuietly(handle) {
  if (handle === null) return;
  try {
    await handle.close();
  } catch {
    // ignore
  }
}

function readFdToStringSync(fd, size) {
  const chunks = [];
  let total = 0;
  while (total < size) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, size - total));
    const read = fs.readSync(fd, chunk, 0, chunk.length, total);
    if (read === 0) break;
    chunks.push(chunk.subarray(0, read));
    total += read;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function* saltFileSteps(io, { auditDir, maxAttempts, withBackoff }) {
  yield io.mkdirBestEffort(auditDir);
  const saltFile = path.join(auditDir, AUDIT_SALT_FILE);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const persisted = yield io.readSalt(saltFile);
    if (persisted) return persisted;
    const generated = randomBytes(32).toString('hex');
    if (yield io.writeSaltExclusive(saltFile, generated)) return generated;
    if (withBackoff) yield io.sleep(backoffDelayMs(attempt, 10, 50));
  }
  return randomBytes(32).toString('hex');
}

function* openActiveSteps(io, { filePath, maxAttempts, withBackoff }) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const res = yield io.tryOpenStable(filePath);
    if (res.ok) return res.handle;
    if (res.retryable) {
      if (withBackoff) yield io.sleep(backoffDelayMs(attempt, 20, 200));
      continue;
    }
    throw res.error;
  }
  throw new Error('Unable to open stable active audit file inode.');
}

const syncIo = {
  mkdirBestEffort(dir) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; reads/writes surface real errors
    }
  },
  readSalt(saltFile) {
    let fd = null;
    try {
      fd = fs.openSync(saltFile, READ_FLAGS);
      const stat = fs.fstatSync(fd);
      if (stat.size > 0) {
        const persisted = readFdToStringSync(fd, stat.size).trim();
        if (persisted !== '') return persisted;
      }
    } catch {
      // ENOENT -> fall through to exclusive create
    } finally {
      closeSyncQuietly(fd);
    }
    return null;
  },
  writeSaltExclusive(saltFile, generated) {
    let fd = null;
    try {
      fd = fs.openSync(saltFile, EXCLUSIVE_WRITE_FLAGS, 0o600);
      fs.writeFileSync(fd, generated, 'utf8');
      fs.fsyncSync(fd);
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      return false;
    } finally {
      closeSyncQuietly(fd);
    }
  },
  tryOpenStable(filePath) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'a', 0o600);
      if (fs.fstatSync(fd).ino === fs.statSync(filePath).ino) {
        return { ok: true, handle: fd };
      }
      closeSyncQuietly(fd);
      return { ok: false, retryable: true };
    } catch (error) {
      closeSyncQuietly(fd);
      return error?.code === 'ENOENT' ? { ok: false, retryable: true } : { ok: false, retryable: false, error };
    }
  },
  sleep() {},
};

const asyncIo = {
  async mkdirBestEffort(dir) {
    try {
      await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; reads/writes surface real errors
    }
  },
  async readSalt(saltFile) {
    let handle = null;
    try {
      handle = await fsPromises.open(saltFile, READ_FLAGS);
      const stat = await handle.stat();
      if (stat.size > 0) {
        const persisted = (await handle.readFile({ encoding: 'utf8' })).trim();
        if (persisted !== '') return persisted;
      }
    } catch {
      // ENOENT -> fall through to exclusive create
    } finally {
      await closeAsyncQuietly(handle);
    }
    return null;
  },
  async writeSaltExclusive(saltFile, generated) {
    let handle = null;
    try {
      handle = await fsPromises.open(saltFile, EXCLUSIVE_WRITE_FLAGS, 0o600);
      await handle.writeFile(generated, 'utf8');
      await handle.sync();
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      return false;
    } finally {
      await closeAsyncQuietly(handle);
    }
  },
  async tryOpenStable(filePath) {
    let handle = null;
    try {
      handle = await fsPromises.open(filePath, 'a', 0o600);
      if ((await handle.stat()).ino === (await fsPromises.stat(filePath)).ino) {
        return { ok: true, handle };
      }
      await closeAsyncQuietly(handle);
      return { ok: false, retryable: true };
    } catch (error) {
      await closeAsyncQuietly(handle);
      return error?.code === 'ENOENT' ? { ok: false, retryable: true } : { ok: false, retryable: false, error };
    }
  },
  sleep,
};

function readLinesSync(file, maxFileBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, READ_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return [];
    if (stat.size > maxFileBytes * 4) {
      throw new AuditLogError(`Audit file ${file} exceeds read bound.`);
    }
    return readFdToStringSync(fd, stat.size).split('\n');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    if (error instanceof AuditLogError) throw error;
    throw new AuditLogError(`Unable to read audit file (${file}).`, { cause: error });
  } finally {
    closeSyncQuietly(fd);
  }
}

/**
 * @param {{ filePath?: string | null, now?: () => string, scrubber?: ((text: string) => string) | null, salt?: string, maxFileBytes?: number }} [options]
 */
export function createAuditLog({
  filePath = null,
  now = () => new Date().toISOString(),
  scrubber = null,
  salt,
  maxFileBytes = AUDIT_MAX_FILE_BYTES,
} = {}) {
  const resolvedPath = filePath ? path.resolve(filePath) : null;
  const auditDir = resolvedPath ? path.dirname(resolvedPath) : null;
  const scrub = typeof scrubber === 'function' ? scrubber : defaultScrubber;
  const clock = now;
  const paths = getAuditFilePaths(resolvedPath);
  const memory = [];
  const pendingWrites = new Set();
  let writeQueue = Promise.resolve();
  let saltValue = null;
  let saltValuePromise = null;

  function resolveSaltValue() {
    if (saltValue !== null) return saltValue;
    const configured = resolveConfiguredSalt(salt);
    if (configured !== null) {
      saltValue = configured;
      return saltValue;
    }
    saltValue =
      resolvedPath && auditDir
        ? runSync(saltFileSteps(syncIo, { auditDir, maxAttempts: SYNC_MAX_ATTEMPTS, withBackoff: false }))
        : randomBytes(32).toString('hex');
    return saltValue;
  }

  async function resolveSaltValueAsync() {
    if (saltValue !== null) return saltValue;
    const configured = resolveConfiguredSalt(salt);
    if (configured !== null) {
      saltValue = configured;
      return saltValue;
    }
    if (!resolvedPath || !auditDir) {
      saltValue = randomBytes(32).toString('hex');
      return saltValue;
    }
    if (!saltValuePromise) {
      saltValuePromise = runAsync(
        saltFileSteps(asyncIo, { auditDir, maxAttempts: ASYNC_SALT_MAX_ATTEMPTS, withBackoff: true }),
      ).then(
        (resolved) => {
          saltValue = resolved;
          saltValuePromise = null;
          return resolved;
        },
        (error) => {
          saltValuePromise = null;
          throw error;
        },
      );
    }
    return saltValuePromise;
  }

  function hashActor(openId) {
    return actorHash(openId, resolveSaltValue());
  }

  function displayActor(openId) {
    return maskedDisplayForm(openId);
  }

  function readEventsWithStats() {
    if (!paths.active) {
      return { events: memory.slice(), corrupt_lines_skipped: 0 };
    }
    const events = [];
    let corruptLinesSkipped = 0;
    for (const file of paths.allReadPaths) {
      for (const line of readLinesSync(file, maxFileBytes)) {
        const parsed = parseAuditLine(line);
        if (parsed === undefined) corruptLinesSkipped += 1;
        else if (parsed !== null) events.push(parsed);
      }
    }
    return {
      events: events.filter((event) => event && typeof event === 'object'),
      corrupt_lines_skipped: corruptLinesSkipped,
    };
  }

  function readEvents() {
    return readEventsWithStats().events;
  }

  async function readEventsWithStatsAsync() {
    if (!paths.active) {
      return { events: memory.slice(), corrupt_lines_skipped: 0 };
    }
    const events = [];
    let corruptLinesSkipped = 0;
    for (const file of paths.allReadPaths) {
      let handle = null;
      let stream = null;
      let rl = null;
      try {
        handle = await fsPromises.open(file, READ_FLAGS);
        const stat = await handle.stat();
        if (!stat.isFile()) continue;
        if (stat.size > maxFileBytes * 4) {
          throw new AuditLogError(`Audit file ${file} exceeds read bound.`);
        }
        stream = handle.createReadStream({ encoding: 'utf8', highWaterMark: 32 * 1024, autoClose: false });
        rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        let linesSinceYield = 0;
        for await (const line of rl) {
          const parsed = parseAuditLine(line);
          if (parsed === undefined) corruptLinesSkipped += 1;
          else if (parsed !== null) events.push(parsed);
          linesSinceYield += 1;
          if (linesSinceYield >= 256) {
            linesSinceYield = 0;
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        if (error instanceof AuditLogError) throw error;
        throw new AuditLogError(`Unable to read audit file (${file}).`, { cause: error });
      } finally {
        if (rl !== null) {
          try {
            rl.close();
          } catch {
            // ignore
          }
        }
        if (stream !== null) {
          try {
            stream.destroy();
          } catch {
            // ignore
          }
        }
        await closeAsyncQuietly(handle);
      }
    }
    return {
      events: events.filter((event) => event && typeof event === 'object'),
      corrupt_lines_skipped: corruptLinesSkipped,
    };
  }

  function record(input) {
    resolveSaltValue();
    const normalized = normalizeAuditEvent(input, { scrub, clock, hashActor });
    if (!paths.active) {
      memory.push(normalized);
      return normalized;
    }
    syncIo.mkdirBestEffort(auditDir);
    rotateIfNeededSync({ resolvedPath, auditDir, maxFileBytes });
    const line = `${JSON.stringify(normalized)}\n`;
    let fd = null;
    try {
      fd = runSync(
        openActiveSteps(syncIo, { filePath: paths.active, maxAttempts: SYNC_MAX_ATTEMPTS, withBackoff: false }),
      );
      fs.writeFileSync(fd, line, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
    } catch (error) {
      closeSyncQuietly(fd);
      throw new AuditLogError(`Unable to append audit event (${paths.active}).`, { cause: error });
    }
    return normalized;
  }

  async function doRecordAsync(input) {
    await resolveSaltValueAsync();
    const normalized = normalizeAuditEvent(input, { scrub, clock, hashActor });
    if (!paths.active) {
      memory.push(normalized);
      return normalized;
    }
    await asyncIo.mkdirBestEffort(auditDir);
    await rotateIfNeededAsync({ resolvedPath, auditDir, maxFileBytes });
    const line = `${JSON.stringify(normalized)}\n`;
    let handle = null;
    try {
      handle = await runAsync(
        openActiveSteps(asyncIo, { filePath: paths.active, maxAttempts: ASYNC_OPEN_MAX_ATTEMPTS, withBackoff: true }),
      );
      await handle.writeFile(line, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
    } catch (error) {
      await closeAsyncQuietly(handle);
      throw new AuditLogError(`Unable to append audit event (${paths.active}).`, { cause: error });
    }
    return normalized;
  }

  function recordAsync(input) {
    const task = writeQueue.then(() => doRecordAsync(input));
    writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    pendingWrites.add(task);
    task.then(
      () => pendingWrites.delete(task),
      () => pendingWrites.delete(task),
    );
    return task;
  }

  async function waitForIdle() {
    while (pendingWrites.size > 0) {
      await Promise.allSettled([...pendingWrites]);
    }
  }

  return {
    record,
    recordAsync,
    readEvents,
    readEventsWithStats,
    readEventsWithStatsAsync,
    waitForIdle,
    hashActor,
    displayActor,
    get filePath() {
      return resolvedPath;
    },
  };
}
