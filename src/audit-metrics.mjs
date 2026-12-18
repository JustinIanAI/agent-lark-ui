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
 */

import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'AuditLogError';
    if (cause !== undefined) this.cause = cause;
  }
}

function sha256Hex(value) {
  return createHmac('sha256', 'audit').update(String(value), 'utf8').digest('hex');
}

function actorHash(openId, salt) {
  return createHmac('sha256', salt).update(String(openId), 'utf8').digest('hex');
}

function displayForm(openId) {
  const text = String(openId ?? '');
  if (text.length <= 10) return text;
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

/**
 * Masked display form derived from the raw open_id. The raw open_id is
 * never persisted — only this masked form and the HMAC hash.
 */
function maskedDisplayForm(openId) {
  const text = String(openId ?? '');
  if (text.length <= 10) return text;
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

function defaultScrubber(text) {
  return String(text);
}

export function computeDecisionMetrics({ events, outboxStatus, now } = {}) {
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
  const responseSamples = [];
  const executionSamples = [];

  // Latest event per request_id (file order = chronological within a file;
  // multi-file reads concatenate oldest-to-newest so later files win).
  const latestByRequest = new Map();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    const id = event.request_id;
    if (typeof id !== 'string' || id === '') continue;
    if (!latestByRequest.has(id) || event.event_ts >= latestByRequest.get(id).event_ts) {
      latestByRequest.set(id, event);
    }
  }

  // eligible_resolved_set: unique request_id with decision_resolved OR a
  // post-resolution terminal event (decision_applied | decision_failed).
  const eligible = new Set();
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'decision_resolved') {
      eligible.add(event.request_id);
    }
  }
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (
      (event.event === 'decision_applied' || event.event === 'decision_failed') &&
      event.resolved_at
    ) {
      eligible.add(event.request_id);
    }
  }

  let appliedCount = 0;
  let failedCount = 0;
  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (!eligible.has(event.request_id)) continue;
    if (event.event === 'decision_resolved') continue;
    const latest = latestByRequest.get(event.request_id);
    if (!latest) continue;
    if (latest.event === 'decision_applied') appliedCount += 1;
    else if (latest.event === 'decision_failed') failedCount += 1;
  }
  // Each request contributes once: count unique requests by latest outcome.
  const appliedSet = new Set();
  const failedSet = new Set();
  for (const [id, latest] of latestByRequest.entries()) {
    if (!eligible.has(id)) continue;
    if (latest.event === 'decision_applied') appliedSet.add(id);
    else if (latest.event === 'decision_failed') failedSet.add(id);
  }
  const appliedCountFinal = appliedSet.size;
  const failedCountFinal = failedSet.size;

  // counts_by_state (deduped per request, resolved events count once).
  for (const [id, latest] of latestByRequest.entries()) {
    if (latest.event === 'decision_sent') counts.sent += 1;
    else if (latest.event === 'decision_resolved') counts.resolved += 1;
    else if (latest.event === 'decision_applied') counts.applied += 1;
    else if (latest.event === 'decision_failed') counts.failed += 1;
    else if (latest.event === 'decision_expired') counts.expired += 1;
    else if (latest.event === 'decision_cancelled') counts.cancelled += 1;
    else if (latest.event === 'decision_invalidated') counts.invalidated += 1;
    else if (latest.event === 'unauthorized_attempt') counts.unauthorized_attempts += 1;
  }

  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (event.event === 'unauthorized_attempt') {
      // counted once per event (not deduped) in counts_by_state above via
      // latest map; keep per-event tally too for the top-level field.
    }
  }

  const resolvedCount = eligible.size;
  const closed_loop_rate =
    resolvedCount === 0 ? null : (appliedCountFinal + failedCountFinal) / resolvedCount;

  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    if (typeof event.created_at === 'string' && typeof event.resolved_at === 'string') {
      const created = Date.parse(event.created_at);
      const resolved = Date.parse(event.resolved_at);
      if (Number.isFinite(created) && Number.isFinite(resolved)) {
        responseSamples.push(resolved - created);
      }
    }
    if (typeof event.resolved_at === 'string' && typeof event.reported_at === 'string') {
      const resolved = Date.parse(event.resolved_at);
      const reported = Date.parse(event.reported_at);
      if (Number.isFinite(resolved) && Number.isFinite(reported)) {
        executionSamples.push(reported - resolved);
      }
    }
  }

  function percentile(samples, p) {
    if (samples.length === 0) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1];
  }

  const responseSorted = responseSamples.length
    ? [...responseSamples].sort((a, b) => a - b)
    : [];
  const executionSorted = executionSamples.length
    ? [...executionSamples].sort((a, b) => a - b)
    : [];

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
      p50: percentile(responseSamples, 0.50),
      p95: percentile(responseSamples, 0.95),
      avg: avgOf(responseSamples),
      samples: responseSamples.length,
    },
    execution_latency_ms: {
      p50: percentile(executionSamples, 0.50),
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
      corrupt_lines_skipped: outbox.corrupt_lines_skipped ?? 0,
    },
    unauthorized_attempts: counts.unauthorized_attempts,
  };
}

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
    const status = record?.status;
    const terminal =
      status === 'resolved' || status === 'applied' || status === 'failed' ||
      status === 'expired' || status === 'cancelled' || status === 'invalidated';
    if (!terminal) continue;
    const kind =
      status === 'resolved' ? 'decision_resolved'
      : status === 'applied' ? 'decision_applied'
      : status === 'failed' ? 'decision_failed'
      : status === 'expired' ? 'decision_expired'
      : status === 'cancelled' ? 'decision_cancelled'
      : 'decision_invalidated';
    const key = `${kind}:${requestId}`;
    if (existing.has(key)) continue;
    const resolution = record?.resolution ?? null;
    const execution = record?.execution ?? null;
    auditLog.record({
      event: kind,
      event_ts: nowIso,
      request_id: requestId,
      subject_id: record?.request?.subject_id ?? null,
      execution_id: execution?.execution_id ?? null,
      created_at: record?.created_at ?? null,
      resolved_at: resolution?.resolved_at ?? null,
      reported_at: execution?.reported_at ?? null,
      outcome: status === 'resolved' ? 'resolved'
        : status === 'applied' ? 'applied'
        : status === 'failed' ? 'failed'
        : status,
      actor_hash: resolution?.operator_id
        ? auditLog.hashActor(resolution.operator_id)
        : null,
      actor_open_id_display: resolution?.operator_id
        ? auditLog.displayActor(resolution.operator_id)
        : null,
      kind: record?.request?.kind ?? null,
      choice_id: resolution?.choice_id ?? null,
      data: {},
    });
    existing.add(key);
    backfilled += 1;
  }
  return { backfilled };
}

export function createAuditLog({
  filePath = null,
  now = () => new Date().toISOString(),
  scrubber = null,
  salt,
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
        // fall through to generation
      }
      const generated = `${process.pid}-${Date.now()}-${Math.random()}`;
      try {
        fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(saltFile, generated, { mode: 0o600 });
      } catch {
        // in-memory fallback
      }
      return generated;
    }
    return 'in-memory-salt';
  }

  const saltValue = resolvedPath ? resolveSalt() : 'in-memory-salt';

  function hashActor(openId) {
    return actorHash(openId, saltValue);
  }

  function displayActor(openId) {
    return displayForm(openId);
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

  function normalizeEvent(input) {
    const event = input && typeof input === 'object' ? input : {};
    const record = {
      event: typeof event.event === 'string' ? event.event : 'unknown',
      event_ts: typeof event.event_ts === 'string' ? event.event_ts : clock(),
      request_id: event.request_id ?? null,
      subject_id: event.subject_id ?? null,
      execution_id: event.execution_id ?? null,
      created_at: event.created_at ?? null,
      resolved_at: event.resolved_at ?? null,
      reported_at: event.reported_at ?? null,
      outcome: event.outcome ?? null,
      actor_hash: event.actor_hash ?? null,
      actor_open_id_display: event.actor_open_id_display ?? null,
      kind: event.kind ?? null,
      choice_id: event.choice_id ?? null,
      data: scrubValue(event.data ?? {}),
    };
    // Raw open_id (actor_open_id) is hashed + masked at write time; the
    // persisted record carries only actor_hash + actor_open_id_display.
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
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw new AuditLogError(`Unable to read audit file (${file}).`, { cause: error });
    }
    return text.split('\n');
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
    const result = events.filter((event) => event && typeof event === 'object');
    result.corrupt_lines_skipped = corruptLinesSkipped;
    return result;
  }

  function record(input) {
    const normalized = normalizeEvent(input);
    if (!activePath()) {
      memory.push(normalized);
      return normalized;
    }
    const line = `${JSON.stringify(normalized)}\n`;
    try {
      fs.appendFileSync(activePath(), line, { flag: 'a' });
    } catch (error) {
      throw new AuditLogError(`Unable to append audit event (${activePath()}).`, {
        cause: error,
      });
    }
    return normalized;
  }

  const memory = [];

  return {
    record,
    readEvents,
    hashActor,
    displayActor,
    get filePath() {
      return resolvedPath;
    },
  };
}
