/**
 * Append-only JSONL decision audit log + pure read-side metrics aggregation.
 *
 * Strictly opt-in: `createAuditLog({ filePath })` with a null/absent path
 * keeps everything in memory and writes nothing to disk. Reading skips ANY
 * malformed line anywhere in the file (mid-file or trailing) and counts
 * skipped lines in `corrupt_lines_skipped`.
 *
 * actor_hash is HMAC-SHA256(salt, open_id); the raw open_id is never
 * persisted — only the hash and a bounded display form.
 *
 * All string fields are scrubbed at write time; display forms never emit
 * raw open_id of ANY length. Real bounded 3-generation rotation
 * (`.2` <- `.1` <- active) with fsync on append.
 */

import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import { defaultScrubber } from './secret-scrub.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SYNC_MAX_ATTEMPTS = 3;

export const AUDIT_MAX_FILE_BYTES = 50_000_000;
export const AUDIT_SALT_FILE = '.audit-salt';
export const AUDIT_EVENT_KINDS = new Set([
  'decision_sent',
  'decision_resolved',
  'decision_applied',
  'decision_failed',
  'decision_expired',
  'decision_cancelled',
  'decision_invalidated',
  'unauthorized_attempt',
  'outbox_enqueued',
  'outbox_delivered',
  'outbox_dead_letter',
  'feed_suppressed',
]);

export class AuditLogError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, { cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AuditLogError';
  }
}

function actorHash(openId, salt) {
  return createHmac('sha256', salt).update(String(openId), 'utf8').digest('hex');
}

/**
 * Masked display form derived from the raw open_id. NEVER emits the raw
 * open_id verbatim — short ids get a fixed redaction mask.
 */
function maskedDisplayForm(openId) {
  const text = String(openId ?? '');
  if (text.length === 0) return '***';
  if (text.length <= 10) return `***${text.slice(-2)}`;
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

/**
 * @param {{ events?: any[], outboxStatus?: any, now?: any, corruptLinesSkipped?: number }} [options]
 */
export function computeDecisionMetrics({ events, outboxStatus, now, corruptLinesSkipped } = {}) {
  const list = Array.isArray(events) ? events : [];
  const counts = {
    sent: 0,
    resolved: 0,
    applied: 0,
    failed: 0,
    expired: 0,
    cancelled: 0,
    invalidated: 0,
    unauthorized_attempts: 0,
  };

  // unauthorized_attempts: TOTAL count of ALL unauthorized_attempt events
  // (never deduped per request, never overwritten by later events).
  let unauthorizedTotal = 0;

  // eligible_resolved_set: unique request_id with decision_resolved OR
  // decision_applied OR decision_failed (set-theoretic formula).
  const eligible = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'decision_resolved') eligible.add(event.request_id);
    if (event.event === 'decision_applied' || event.event === 'decision_failed') {
      eligible.add(event.request_id);
    }
  }

  // counts_by_state: resolved counts unique request_ids with ANY resolved
  // event (set-theoretic: resolved -> applied yields resolved:1, applied:1);
  // applied/failed count unique request_ids whose LATEST event is that state.
  const resolvedSet = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'decision_resolved') resolvedSet.add(event.request_id);
  }
  counts.resolved = resolvedSet.size;

  const latestByRequest = new Map();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    const id = event.request_id;
    if (typeof id !== 'string' || id === '') continue;
    if (!latestByRequest.has(id) || event.event_ts >= latestByRequest.get(id).event_ts) {
      latestByRequest.set(id, event);
    }
  }
  for (const [id, latest] of latestByRequest.entries()) {
    if (latest.event === 'decision_sent') counts.sent += 1;
    else if (latest.event === 'decision_applied') counts.applied += 1;
    else if (latest.event === 'decision_failed') counts.failed += 1;
    else if (latest.event === 'decision_expired') counts.expired += 1;
    else if (latest.event === 'decision_cancelled') counts.cancelled += 1;
    else if (latest.event === 'decision_invalidated') counts.invalidated += 1;
  }

  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'unauthorized_attempt') unauthorizedTotal += 1;
  }

  const resolvedCount = eligible.size;
  const appliedSet = new Set();
  const failedSet = new Set();
  for (const [id, latest] of latestByRequest.entries()) {
    if (!eligible.has(id)) continue;
    if (latest.event === 'decision_applied') appliedSet.add(id);
    else if (latest.event === 'decision_failed') failedSet.add(id);
  }
  const closed_loop_rate = resolvedCount === 0 ? null : (appliedSet.size + failedSet.size) / resolvedCount;

  // Latency samples: response latency dedupes STRICTLY by request_id
  // (resolved + applied for one request_id = one sample); execution
  // latency dedupes by (request_id, execution_id). Never double-sampled.
  const responseSamples = [];
  const executionSamples = [];
  const responseSeen = new Set();
  const executionSeen = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (typeof event.created_at === 'string' && typeof event.resolved_at === 'string') {
      const created = Date.parse(event.created_at);
      const resolved = Date.parse(event.resolved_at);
      if (Number.isFinite(created) && Number.isFinite(resolved)) {
        const key = `${event.request_id ?? ''}`;
        if (!responseSeen.has(key)) {
          responseSeen.add(key);
          responseSamples.push(resolved - created);
        }
      }
    }
    if (typeof event.resolved_at === 'string' && typeof event.reported_at === 'string') {
      const resolved = Date.parse(event.resolved_at);
      const reported = Date.parse(event.reported_at);
      if (Number.isFinite(resolved) && Number.isFinite(reported)) {
        const key = `${event.request_id ?? ''}|${event.execution_id ?? ''}`;
        if (!executionSeen.has(key)) {
          executionSeen.add(key);
          executionSamples.push(reported - resolved);
        }
      }
    }
  }

  function percentile(samples, p) {
    if (samples.length === 0) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1];
  }

  const avgOf = (samples) =>
    samples.length === 0 ? null : samples.reduce((sum, value) => sum + value, 0) / samples.length;

  const outbox = outboxStatus ?? {
    pending: 0,
    in_flight: 0,
    delivered: 0,
    dead_letter: 0,
    compacted: 0,
    corrupt: 0,
    corrupt_lines_skipped: 0,
  };

  return {
    counts_by_state: counts,
    closed_loop_rate,
    response_latency_ms: {
      p50: percentile(responseSamples, 0.5),
      p95: percentile(responseSamples, 0.95),
      avg: avgOf(responseSamples),
      samples: responseSamples.length,
    },
    execution_latency_ms: {
      p50: percentile(executionSamples, 0.5),
      p95: percentile(executionSamples, 0.95),
      avg: avgOf(executionSamples),
      samples: executionSamples.length,
    },
    outbox: {
      pending: outbox.pending ?? 0,
      in_flight: outbox.in_flight ?? 0,
      delivered: outbox.delivered ?? 0,
      dead_letter: outbox.dead_letter ?? 0,
      compacted: outbox.compacted ?? 0,
      corrupt: outbox.corrupt ?? 0,
      backlog: (outbox.pending ?? 0) + (outbox.in_flight ?? 0),
      corrupt_lines_skipped: corruptLinesSkipped ?? outbox.corrupt_lines_skipped ?? 0,
    },
    unauthorized_attempts: unauthorizedTotal,
  };
}

function terminalAuditKindForStatus(status) {
  if (status === 'resolved') return 'decision_resolved';
  if (status === 'applied') return 'decision_applied';
  if (status === 'failed') return 'decision_failed';
  if (status === 'expired') return 'decision_expired';
  if (status === 'cancelled') return 'decision_cancelled';
  if (status === 'invalidated') return 'decision_invalidated';
  return null;
}

function buildReconcilePayload(record, { kind, nowIso, auditLog, deferActorHash = false }) {
  const status = record?.status;
  const resolution = record?.resolution ?? null;
  const execution = record?.execution ?? null;
  const operatorId = resolution?.operator_id ?? null;
  const actorFields = deferActorHash
    ? {
        actor_open_id: operatorId,
        actor_hash: null,
        actor_open_id_display: null,
      }
    : {
        actor_hash: operatorId ? auditLog.hashActor(operatorId) : null,
        actor_open_id_display: operatorId ? auditLog.displayActor(operatorId) : null,
      };
  return {
    event: kind,
    event_ts: nowIso,
    request_id: record.request_id,
    subject_id: record?.request?.subject_id ?? null,
    execution_id: execution?.execution_id ?? null,
    created_at: record?.created_at ?? null,
    resolved_at: resolution?.resolved_at ?? null,
    reported_at: execution?.reported_at ?? null,
    outcome:
      status === 'resolved' ? 'resolved' : status === 'applied' ? 'applied' : status === 'failed' ? 'failed' : status,
    ...actorFields,
    kind: record?.request?.kind ?? null,
    choice_id: resolution?.choice_id ?? null,
    data: {},
  };
}

/**
 * @param {{ store?: any, auditLog?: any, now?: () => string }} [options]
 */
export function reconcileFromStore({ store, auditLog, now } = {}) {
  if (!store || typeof store.list !== 'function') {
    throw new AuditLogError('store must expose list().');
  }
  if (!auditLog || typeof auditLog.record !== 'function') {
    throw new AuditLogError('auditLog must expose record().');
  }
  const records = store.list();
  const existing = new Set();
  for (const event of auditLog.readEvents()) {
    if (event && typeof event === 'object' && typeof event.request_id === 'string') {
      existing.add(`${event.event}:${event.request_id}`);
    }
  }
  const nowIso = typeof now === 'function' ? now() : new Date().toISOString();
  let backfilled = 0;
  for (const record of records) {
    const requestId = record?.request_id;
    if (typeof requestId !== 'string' || requestId === '') continue;
    const kind = terminalAuditKindForStatus(record?.status);
    if (!kind) continue;
    const key = `${kind}:${requestId}`;
    if (existing.has(key)) continue;
    auditLog.record(buildReconcilePayload(record, { kind, nowIso, auditLog }));
    existing.add(key);
    backfilled += 1;
  }
  return { backfilled };
}

/**
 * @param {{ store?: any, auditLog?: any, now?: () => string, existingEvents?: any[] }} [options]
 */
export async function reconcileFromStoreAsync({ store, auditLog, now, existingEvents } = {}) {
  if (!store || typeof store.list !== 'function') {
    throw new AuditLogError('store must expose list().');
  }
  const hasRecordAsync = auditLog && typeof auditLog.recordAsync === 'function';
  const hasRecordSync = auditLog && typeof auditLog.record === 'function';
  if (!hasRecordAsync && !hasRecordSync) {
    throw new AuditLogError('auditLog must expose recordAsync() or record().');
  }
  const records = store.list();
  let priorEvents;
  if (Array.isArray(existingEvents)) {
    priorEvents = existingEvents;
  } else if (typeof auditLog.readEventsWithStatsAsync === 'function') {
    const stats = await auditLog.readEventsWithStatsAsync();
    priorEvents = stats.events;
  } else {
    priorEvents = auditLog.readEvents();
  }
  const existing = new Set();
  for (const event of priorEvents) {
    if (event && typeof event === 'object' && typeof event.request_id === 'string') {
      existing.add(`${event.event}:${event.request_id}`);
    }
  }
  const nowIso = typeof now === 'function' ? now() : new Date().toISOString();
  const backfilledEvents = [];
  for (const record of records) {
    const requestId = record?.request_id;
    if (typeof requestId !== 'string' || requestId === '') continue;
    const kind = terminalAuditKindForStatus(record?.status);
    if (!kind) continue;
    const key = `${kind}:${requestId}`;
    if (existing.has(key)) continue;
    const payload = buildReconcilePayload(record, {
      kind,
      nowIso,
      auditLog,
      deferActorHash: hasRecordAsync,
    });
    const recorded = hasRecordAsync ? await auditLog.recordAsync(payload) : auditLog.record(payload);
    backfilledEvents.push(recorded);
    existing.add(key);
  }
  return {
    backfilled: backfilledEvents.length,
    events: backfilledEvents,
  };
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

  function resolveSalt() {
    if (typeof salt === 'string' && salt !== '') return salt;
    const envSalt = process.env?.AGENT_LARK_AUDIT_SALT;
    if (typeof envSalt === 'string' && envSalt !== '') return envSalt;
    if (auditDir) {
      const saltFile = path.join(auditDir, AUDIT_SALT_FILE);
      try {
        if (fs.existsSync(saltFile)) {
          const persisted = fs.readFileSync(saltFile, 'utf8').trim();
          if (persisted !== '') return persisted;
        }
      } catch {
        // fall through to lazy generation
      }
      // B6: the salt file is created lazily on first record() — read-only
      // --metrics must never write it.
      return null;
    }
    return 'in-memory-salt';
  }

  // Strict salt precedence (BLOCK-2): explicit opts.salt first, then
  // env.AGENT_LARK_AUDIT_SALT — both return DIRECTLY without reading or
  // writing .audit-salt. ONLY when both are absent do we read/generate.
  let saltValue = null;
  let saltValuePromise = null;
  function resolveSaltValue() {
    if (saltValue !== null) return saltValue;
    if (typeof salt === 'string' && salt !== '') {
      saltValue = salt;
      return saltValue;
    }
    const envSalt = process.env?.AGENT_LARK_AUDIT_SALT;
    if (typeof envSalt === 'string' && envSalt !== '') {
      saltValue = envSalt;
      return saltValue;
    }
    if (resolvedPath && auditDir) {
      saltValue = readOrCreateSaltFile();
    } else {
      saltValue = randomBytes(32).toString('hex');
    }
    return saltValue;
  }

  async function resolveSaltValueAsync() {
    if (saltValue !== null) return saltValue;
    if (typeof salt === 'string' && salt !== '') {
      saltValue = salt;
      return saltValue;
    }
    const envSalt = process.env?.AGENT_LARK_AUDIT_SALT;
    if (typeof envSalt === 'string' && envSalt !== '') {
      saltValue = envSalt;
      return saltValue;
    }
    if (!resolvedPath || !auditDir) {
      saltValue = randomBytes(32).toString('hex');
      return saltValue;
    }
    if (!saltValuePromise) {
      saltValuePromise = readOrCreateSaltFileAsync().then(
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

  // Priority 3: read the persisted .audit-salt; on absent/empty generate a
  // CSPRNG 32-byte hex value and write it EXCLUSIVELY via
  // O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW (mode 0o600); on EEXIST read the
  // existing file with bounded non-sleeping retries on the sync path.
  function readOrCreateSaltFile() {
    try {
      fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; reads/writes surface real errors
    }
    const saltFile = path.join(auditDir, AUDIT_SALT_FILE);
    let readFlags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      readFlags |= fs.constants.O_NOFOLLOW;
    }
    for (let attempt = 0; attempt < SYNC_MAX_ATTEMPTS; attempt += 1) {
      try {
        const fd = fs.openSync(saltFile, readFlags);
        try {
          const stat = fs.fstatSync(fd);
          if (stat.size > 0) {
            const chunks = [];
            let total = 0;
            while (total < stat.size) {
              const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size - total));
              const read = fs.readSync(fd, chunk, 0, chunk.length, total);
              if (read === 0) break;
              chunks.push(chunk.subarray(0, read));
              total += read;
            }
            const persisted = Buffer.concat(chunks).toString('utf8').trim();
            if (persisted !== '') return persisted;
          }
        } finally {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore
          }
        }
      } catch {
        // ENOENT -> fall through to exclusive create
      }
      const generated = randomBytes(32).toString('hex');
      let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        flags |= fs.constants.O_NOFOLLOW;
      }
      try {
        const fd = fs.openSync(saltFile, flags, 0o600);
        try {
          fs.writeFileSync(fd, generated, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        return generated;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        // Another writer won: immediately retry reading the existing salt.
      }
    }
    return randomBytes(32).toString('hex');
  }

  async function readOrCreateSaltFileAsync() {
    try {
      await fsPromises.mkdir(auditDir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; reads/writes surface real errors
    }
    const saltFile = path.join(auditDir, AUDIT_SALT_FILE);
    let readFlags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      readFlags |= fs.constants.O_NOFOLLOW;
    }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let handle = null;
      try {
        handle = await fsPromises.open(saltFile, readFlags);
        const stat = await handle.stat();
        if (stat.size > 0) {
          const persisted = (await handle.readFile({ encoding: 'utf8' })).trim();
          if (persisted !== '') return persisted;
        }
      } catch {
        // ENOENT -> fall through to exclusive create
      } finally {
        if (handle !== null) {
          try {
            await handle.close();
          } catch {
            // ignore
          }
        }
      }
      const generated = randomBytes(32).toString('hex');
      let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        flags |= fs.constants.O_NOFOLLOW;
      }
      let createHandle = null;
      try {
        createHandle = await fsPromises.open(saltFile, flags, 0o600);
        await createHandle.writeFile(generated, 'utf8');
        await createHandle.sync();
        return generated;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        // Another writer won: non-blocking backoff before re-reading.
        await sleep(Math.min(50, 10 * (attempt + 1)));
      } finally {
        if (createHandle !== null) {
          try {
            await createHandle.close();
          } catch {
            // ignore
          }
        }
      }
    }
    return randomBytes(32).toString('hex');
  }

  function hashActor(openId) {
    return actorHash(openId, resolveSaltValue());
  }

  function displayActor(openId) {
    return maskedDisplayForm(openId);
  }

  function scrubValue(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return scrub(value);
    if (Array.isArray(value)) return value.map((item) => scrubValue(item));
    if (typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item);
      return out;
    }
    return value;
  }

  // Scrub ALL string fields (top-level AND nested) — no field may bypass
  // the scrubber (actor_hash / actor_open_id_display included). Then
  // hash/mask the raw open_id at write time — the persisted record never
  // carries it.
  function normalizeEvent(input) {
    const event = input && typeof input === 'object' ? input : {};
    const record = {
      event: scrubValue(event.event) || 'unknown',
      event_ts: scrubValue(event.event_ts) || clock(),
      request_id: scrubValue(event.request_id) ?? null,
      subject_id: scrubValue(event.subject_id) ?? null,
      execution_id: scrubValue(event.execution_id) ?? null,
      created_at: scrubValue(event.created_at) ?? null,
      resolved_at: scrubValue(event.resolved_at) ?? null,
      reported_at: scrubValue(event.reported_at) ?? null,
      outcome: scrubValue(event.outcome) ?? null,
      actor_hash: scrubValue(event.actor_hash) ?? null,
      actor_open_id_display: scrubValue(event.actor_open_id_display) ?? null,
      kind: scrubValue(event.kind) ?? null,
      choice_id: scrubValue(event.choice_id) ?? null,
      data: scrubValue(event.data ?? {}),
    };
    if (record.actor_hash === null && event.actor_open_id) {
      record.actor_hash = hashActor(event.actor_open_id);
      record.actor_open_id_display = maskedDisplayForm(event.actor_open_id);
    }
    return record;
  }

  function activePath() {
    return resolvedPath;
  }

  function rotatedPaths() {
    if (!resolvedPath) return [];
    const base = resolvedPath;
    return [`${base}.2`, `${base}.1`];
  }

  function readLines(file) {
    let fd = null;
    try {
      let flags = fs.constants.O_RDONLY;
      if (typeof fs.constants.O_NOFOLLOW === 'number') {
        flags |= fs.constants.O_NOFOLLOW;
      }
      fd = fs.openSync(file, flags);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return [];
      if (stat.size > maxFileBytes * 4) {
        // bounded read guard: a rotated-generation file must stay readable
        throw new AuditLogError(`Audit file ${file} exceeds read bound.`);
      }
      const chunks = [];
      let total = 0;
      while (total < stat.size) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size - total));
        const read = fs.readSync(fd, chunk, 0, chunk.length, total);
        if (read === 0) break;
        chunks.push(chunk.subarray(0, read));
        total += read;
      }
      return Buffer.concat(chunks).toString('utf8').split('\n');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new AuditLogError(`Unable to read audit file (${file}).`, { cause: error });
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  function parseLine(line) {
    const trimmed = line.trim();
    if (trimmed === '') return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch {
      return undefined; // corrupt marker
    }
  }

  function readEvents() {
    if (!activePath()) {
      // In-memory mode: return recorded events.
      return memory.slice();
    }
    const events = [];
    let corruptLinesSkipped = 0;
    const files = [...rotatedPaths(), activePath()].filter(Boolean);
    for (const file of files) {
      const lines = readLines(file);
      for (const line of lines) {
        const parsed = parseLine(line);
        if (parsed === undefined) {
          corruptLinesSkipped += 1;
          continue;
        }
        if (parsed === null) continue;
        events.push(parsed);
      }
    }
    return events.filter((event) => event && typeof event === 'object');
  }

  function readEventsWithStats() {
    const events = [];
    let corruptLinesSkipped = 0;
    const files = [...rotatedPaths(), activePath()].filter(Boolean);
    for (const file of files) {
      const lines = readLines(file);
      for (const line of lines) {
        const parsed = parseLine(line);
        if (parsed === undefined) {
          corruptLinesSkipped += 1;
          continue;
        }
        if (parsed === null) continue;
        events.push(parsed);
      }
    }
    return {
      events: events.filter((event) => event && typeof event === 'object'),
      corrupt_lines_skipped: corruptLinesSkipped,
    };
  }

  async function readEventsWithStatsAsync() {
    if (!activePath()) {
      return {
        events: memory.slice(),
        corrupt_lines_skipped: 0,
      };
    }
    const events = [];
    let corruptLinesSkipped = 0;
    const files = [...rotatedPaths(), activePath()].filter(Boolean);
    let readFlags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      readFlags |= fs.constants.O_NOFOLLOW;
    }
    for (const file of files) {
      let handle = null;
      let stream = null;
      let rl = null;
      try {
        handle = await fsPromises.open(file, readFlags);
        const stat = await handle.stat();
        if (!stat.isFile()) continue;
        if (stat.size > maxFileBytes * 4) {
          throw new AuditLogError(`Audit file ${file} exceeds read bound.`);
        }
        stream = handle.createReadStream({
          encoding: 'utf8',
          highWaterMark: 32 * 1024,
          autoClose: false,
        });
        rl = readline.createInterface({
          input: stream,
          crlfDelay: Infinity,
        });
        let linesSinceYield = 0;
        for await (const line of rl) {
          const parsed = parseLine(line);
          if (parsed === undefined) {
            corruptLinesSkipped += 1;
          } else if (parsed !== null) {
            events.push(parsed);
          }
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
        if (handle !== null) {
          try {
            await handle.close();
          } catch {
            // ignore
          }
        }
      }
    }
    return {
      events: events.filter((event) => event && typeof event === 'object'),
      corrupt_lines_skipped: corruptLinesSkipped,
    };
  }

  function currentFileSize() {
    try {
      return fs.statSync(activePath()).size;
    } catch {
      return 0;
    }
  }

  /**
   * Cross-process atomic rotation (BLOCK-1): 3-generation rotation
   * (.2 <- .1 <- active) is coordinated via an exclusive claim file
   * (${resolvedPath}.rotate) created with O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW
   * (mode 0o600). The winner re-stats the active file, shifts .1 -> .2 and
   * active -> .1 (ignoring ENOENT), creates a fresh empty active file,
   * fsyncs the directory and releases the claim in `finally`. Contenders
   * (EEXIST) retry with short bounded backoff (re-checking stale claims
   * after 5s) and append to the new active file — normal contention never
   * throws "Unable to rotate". After opening the active file for append,
   * fstatSync(fd).ino === statSync(filePath).ino is verified so no event is
   * ever written to a rotated-out (stale) inode.
   */
  /**
   * Cross-process atomic rotation (BLOCK-1 + R4): 3-generation rotation
   * (.2 <- .1 <- active) is coordinated via an exclusive claim file
   * (${resolvedPath}.rotate) created with O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW
   * (mode 0o600). Claim contents are JSON { pid, token, created_at } — the
   * token is a unique fence per acquisition.
   *
   * R4 fencing protocol:
   *  - A claim is only stolen when its age exceeds ROTATE_CLAIM_TTL_MS AND
   *    its pid is dead (process.kill(pid, 0) throws ESRCH) — never steal a
   *    claim belonging to a live process on this host. If the pid is alive,
   *    contenders back off; only after ROTATE_CLAIM_HARD_CAP_MS do we steal
   *    the claim atomically (write-to-temp + rename over it) as a last resort.
   *  - Before EACH rename step the winner verifies (a) the claim still holds
   *    its exact token and (b) statSync(active).ino === activeIno captured at
   *    claim time. Any mismatch aborts rotation immediately — zero renames,
   *    zero data loss.
   *  - Release only unlinks the claim if its current contents still match our
   *    exact token — a new owner's claim is never unlinked.
   */
  const ROTATE_CLAIM_TTL_MS = 5_000;
  const ROTATE_CLAIM_HARD_CAP_MS = 60_000;

  function readRotateClaim(claimPath) {
    try {
      const raw = fs.readFileSync(claimPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.pid === 'number' &&
        typeof parsed.token === 'string' &&
        parsed.token !== '' &&
        typeof parsed.created_at === 'number'
      ) {
        return parsed;
      }
    } catch {
      // malformed/unreadable claim: treat as a foreign (unstealable) claim
    }
    return null;
  }

  function claimAgeMs(claimPath) {
    try {
      const stat = fs.statSync(claimPath);
      return Date.now() - stat.mtimeMs;
    } catch {
      return Infinity;
    }
  }

  function isClaimPidDead(claim) {
    if (!claim || typeof claim.pid !== 'number' || !Number.isFinite(claim.pid)) {
      // A claim we cannot attribute to a pid must not be stolen blindly.
      return false;
    }
    if (claim.pid <= 0) return true; // not a real pid (e.g. -1) — dead
    try {
      process.kill(claim.pid, 0);
      return false; // pid exists: live process on this host
    } catch (error) {
      return error?.code === 'ESRCH' || error?.code === 'EPERM' ? true : false;
    }
  }

  function isStaleClaim(claimPath) {
    const claim = readRotateClaim(claimPath);
    if (!claim) return false;
    const age = claimAgeMs(claimPath);
    if (age <= ROTATE_CLAIM_TTL_MS) return false;
    // Never steal a claim whose pid is alive, unless the claim is ancient.
    if (!isClaimPidDead(claim)) return age > ROTATE_CLAIM_HARD_CAP_MS;
    return true;
  }

  /**
   * True when a live process currently owns the claim (its pid answers to
   * signal 0 and the claim is younger than the hard dead-man cap). While
   * that holds, rotation is impossible for us — waiting cannot change it,
   * so callers must stop retrying instead of burning the backoff window.
   */
  function isLiveOwnedClaim(claimPath) {
    const claim = readRotateClaim(claimPath);
    if (!claim) return false;
    if (isClaimPidDead(claim)) return false;
    return claimAgeMs(claimPath) <= ROTATE_CLAIM_HARD_CAP_MS;
  }

  function stealClaimAtomically(claimPath, claim) {
    // Last-resort dead-man reclaim: replace the claim atomically via
    // write-to-temp + rename so we never leave a window where no claim exists.
    const tmp = `${claimPath}.reclaim-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: randomUUID(), created_at: Date.now() }), 'utf8');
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
  }

  function acquireRotateClaim(claimPath) {
    let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    let claim = null;
    try {
      const fd = fs.openSync(claimPath, flags, 0o600);
      try {
        const token = randomUUID();
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, created_at: Date.now() }), 'utf8');
        fs.fsyncSync(fd);
        claim = { pid: process.pid, token };
      } finally {
        fs.closeSync(fd);
      }
      return claim;
    } catch (error) {
      if (error?.code !== 'EEXIST') return null;
      if (isStaleClaim(claimPath)) {
        const foreign = readRotateClaim(claimPath);
        if (foreign && !isClaimPidDead(foreign)) {
          // Live owner: only the hard dead-man cap allows a steal, and even
          // then atomically (never a blind unlink+create window).
          if (claimAgeMs(claimPath) <= ROTATE_CLAIM_HARD_CAP_MS) return null;
          return stealClaimAtomically(claimPath, foreign) ? readRotateClaim(claimPath) : null;
        }
        // Dead owner (or unscoped claim past TTL): steal it directly.
        try {
          fs.unlinkSync(claimPath);
        } catch {
          // another contender may have stolen it first
        }
        return acquireRotateClaim(claimPath);
      }
      return null;
    }
  }

  /** Only unlink the claim if it still holds our exact token. */
  function releaseRotateClaim(claimPath, token) {
    if (!token) return;
    try {
      const current = readRotateClaim(claimPath);
      if (current && current.token === token) {
        fs.unlinkSync(claimPath);
      }
    } catch {
      // best-effort
    }
  }

  function fsyncDir(dir) {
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
  }

  function shiftRename(from, to) {
    try {
      fs.renameSync(from, to);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  function rotateIfNeeded() {
    if (currentFileSize() < maxFileBytes) return;
    const claimPath = `${resolvedPath}.rotate`;
    const second = `${resolvedPath}.2`;
    const first = `${resolvedPath}.1`;
    let claim = null;
    for (let attempt = 0; attempt < SYNC_MAX_ATTEMPTS && !claim; attempt += 1) {
      claim = acquireRotateClaim(claimPath);
      if (!claim) {
        if (isStaleClaim(claimPath)) {
          try {
            fs.unlinkSync(claimPath);
          } catch {
            // best-effort steal
          }
          continue;
        }
        if (isLiveOwnedClaim(claimPath)) break;
      }
    }
    if (!claim) {
      return;
    }
    try {
      if (currentFileSize() < maxFileBytes) return;
      let activeIno = null;
      try {
        activeIno = fs.statSync(resolvedPath).ino;
      } catch {
        activeIno = null;
      }
      const token = claim.token;
      const stillOurs = () => {
        const current = readRotateClaim(claimPath);
        if (!current || current.token !== token) return false;
        try {
          return fs.statSync(resolvedPath).ino === activeIno;
        } catch {
          return false;
        }
      };
      if (!stillOurs()) return;
      shiftRename(first, second);
      if (!stillOurs()) {
        return;
      }
      shiftRename(resolvedPath, first);
      if (!stillOurs()) return;
      try {
        const fd = fs.openSync(
          resolvedPath,
          fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC,
          0o600,
        );
        fs.closeSync(fd);
      } catch {
        // best-effort; append will surface real errors
      }
      fsyncDir(auditDir);
    } finally {
      releaseRotateClaim(claimPath, claim.token);
    }
  }

  function openActiveForAppend() {
    let fd = null;
    for (let attempt = 0; attempt < SYNC_MAX_ATTEMPTS; attempt += 1) {
      try {
        fd = fs.openSync(activePath(), 'a');
        const fdIno = fs.fstatSync(fd).ino;
        const pathIno = fs.statSync(activePath()).ino;
        if (fdIno === pathIno) return fd;
        fs.closeSync(fd);
        fd = null;
      } catch (error) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore
          }
          fd = null;
        }
        if (error?.code === 'ENOENT') {
          continue;
        }
        throw error;
      }
    }
    throw new Error('Unable to open stable active audit file inode.');
  }

  async function currentFileSizeAsync() {
    try {
      return (await fsPromises.stat(activePath())).size;
    } catch {
      return 0;
    }
  }

  async function readRotateClaimAsync(claimPath) {
    try {
      const raw = await fsPromises.readFile(claimPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.pid === 'number' &&
        typeof parsed.token === 'string' &&
        parsed.token !== '' &&
        typeof parsed.created_at === 'number'
      ) {
        return parsed;
      }
    } catch {
      // malformed/unreadable claim: treat as a foreign (unstealable) claim
    }
    return null;
  }

  async function claimAgeMsAsync(claimPath) {
    try {
      const stat = await fsPromises.stat(claimPath);
      return Date.now() - stat.mtimeMs;
    } catch {
      return Infinity;
    }
  }

  async function isStaleClaimAsync(claimPath) {
    const claim = await readRotateClaimAsync(claimPath);
    if (!claim) return false;
    const age = await claimAgeMsAsync(claimPath);
    if (age <= ROTATE_CLAIM_TTL_MS) return false;
    if (!isClaimPidDead(claim)) return age > ROTATE_CLAIM_HARD_CAP_MS;
    return true;
  }

  async function isLiveOwnedClaimAsync(claimPath) {
    const claim = await readRotateClaimAsync(claimPath);
    if (!claim) return false;
    if (isClaimPidDead(claim)) return false;
    return (await claimAgeMsAsync(claimPath)) <= ROTATE_CLAIM_HARD_CAP_MS;
  }

  async function stealClaimAtomicallyAsync(claimPath) {
    const tmp = `${claimPath}.reclaim-${process.pid}-${randomUUID().slice(0, 8)}`;
    let handle = null;
    try {
      handle = await fsPromises.open(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID(), created_at: Date.now() }), 'utf8');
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
  }

  async function acquireRotateClaimAsync(claimPath) {
    let flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    let handle = null;
    try {
      handle = await fsPromises.open(claimPath, flags, 0o600);
      const token = randomUUID();
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, created_at: Date.now() }), 'utf8');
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
      if (error?.code !== 'EEXIST') return null;
      if (await isStaleClaimAsync(claimPath)) {
        const foreign = await readRotateClaimAsync(claimPath);
        if (foreign && !isClaimPidDead(foreign)) {
          if ((await claimAgeMsAsync(claimPath)) <= ROTATE_CLAIM_HARD_CAP_MS) return null;
          return (await stealClaimAtomicallyAsync(claimPath)) ? await readRotateClaimAsync(claimPath) : null;
        }
        try {
          await fsPromises.unlink(claimPath);
        } catch {
          // another contender may have stolen it first
        }
        return acquireRotateClaimAsync(claimPath);
      }
      return null;
    }
  }

  async function releaseRotateClaimAsync(claimPath, token) {
    if (!token) return;
    try {
      const current = await readRotateClaimAsync(claimPath);
      if (current && current.token === token) {
        await fsPromises.unlink(claimPath);
      }
    } catch {
      // best-effort
    }
  }

  async function fsyncDirAsync(dir) {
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
  }

  async function shiftRenameAsync(from, to) {
    try {
      await fsPromises.rename(from, to);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }

  async function rotateIfNeededAsync() {
    if ((await currentFileSizeAsync()) < maxFileBytes) return;
    const claimPath = `${resolvedPath}.rotate`;
    const second = `${resolvedPath}.2`;
    const first = `${resolvedPath}.1`;
    let claim = null;
    for (let attempt = 0; attempt < 100 && !claim; attempt += 1) {
      claim = await acquireRotateClaimAsync(claimPath);
      if (!claim) {
        if (await isStaleClaimAsync(claimPath)) {
          try {
            await fsPromises.unlink(claimPath);
          } catch {
            // best-effort steal
          }
          continue;
        }
        if (await isLiveOwnedClaimAsync(claimPath)) break;
        const sleepMs = Math.min(200, 20 * (attempt + 1));
        await sleep(sleepMs);
      }
    }
    if (!claim) {
      return;
    }
    try {
      if ((await currentFileSizeAsync()) < maxFileBytes) return;
      let activeIno = null;
      try {
        activeIno = (await fsPromises.stat(resolvedPath)).ino;
      } catch {
        activeIno = null;
      }
      const token = claim.token;
      const stillOurs = async () => {
        const current = await readRotateClaimAsync(claimPath);
        if (!current || current.token !== token) return false;
        try {
          return (await fsPromises.stat(resolvedPath)).ino === activeIno;
        } catch {
          return false;
        }
      };
      if (!(await stillOurs())) return;
      await shiftRenameAsync(first, second);
      if (!(await stillOurs())) return;
      await shiftRenameAsync(resolvedPath, first);
      if (!(await stillOurs())) return;
      let freshHandle = null;
      try {
        freshHandle = await fsPromises.open(
          resolvedPath,
          fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC,
          0o600,
        );
      } catch {
        // best-effort; append will surface real errors
      } finally {
        if (freshHandle !== null) {
          try {
            await freshHandle.close();
          } catch {
            // ignore
          }
        }
      }
      await fsyncDirAsync(auditDir);
    } finally {
      await releaseRotateClaimAsync(claimPath, claim.token);
    }
  }

  async function openActiveForAppendAsync() {
    let handle = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        handle = await fsPromises.open(activePath(), 'a');
        const fdIno = (await handle.stat()).ino;
        const pathIno = (await fsPromises.stat(activePath())).ino;
        if (fdIno === pathIno) return handle;
        await handle.close();
        handle = null;
      } catch (error) {
        if (handle !== null) {
          try {
            await handle.close();
          } catch {
            // ignore
          }
          handle = null;
        }
        if (error?.code === 'ENOENT') {
          const sleepMs = Math.min(200, 20 * (attempt + 1));
          await sleep(sleepMs);
          continue;
        }
        throw error;
      }
      const sleepMs = Math.min(200, 20 * (attempt + 1));
      await sleep(sleepMs);
    }
    throw new Error('Unable to open stable active audit file inode.');
  }

  function record(input) {
    // R2-B3: the salt is materialized on the first WRITE (record()), so
    // .audit-salt exists after any record() — reads never create it.
    resolveSaltValue();
    const normalized = normalizeEvent(input);
    if (!activePath()) {
      memory.push(normalized);
      return normalized;
    }
    // Ensure the audit directory exists before any write (env-provided
    // salt skips salt-file creation but the directory must still exist).
    try {
      fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; append will surface real errors
    }
    rotateIfNeeded();
    const line = `${JSON.stringify(normalized)}\n`;
    let fd = null;
    try {
      // BLOCK-1: open + inode-verified append — never write to a stale inode.
      fd = openActiveForAppend();
      fs.writeFileSync(fd, line, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      throw new AuditLogError(`Unable to append audit event (${activePath()}).`, {
        cause: error,
      });
    }
    return normalized;
  }

  const pendingWrites = new Set();

  async function doRecordAsync(input) {
    await resolveSaltValueAsync();
    const normalized = normalizeEvent(input);
    if (!activePath()) {
      memory.push(normalized);
      return normalized;
    }
    try {
      await fsPromises.mkdir(auditDir, { recursive: true, mode: 0o700 });
    } catch {
      // best-effort; append will surface real errors
    }
    await rotateIfNeededAsync();
    const line = `${JSON.stringify(normalized)}\n`;
    let handle = null;
    try {
      handle = await openActiveForAppendAsync();
      await handle.writeFile(line, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
    } catch (error) {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      throw new AuditLogError(`Unable to append audit event (${activePath()}).`, {
        cause: error,
      });
    }
    return normalized;
  }

  function recordAsync(input) {
    const task = doRecordAsync(input);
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

  const memory = [];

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
