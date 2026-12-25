/**
 * Shared pure audit policy helpers: constants, errors, actor hashing/masking,
 * salt precedence, event scrubbing/normalization, JSONL parsing, claim fencing
 * rules, and sync/async generator step runners.
 */

import { createHmac } from 'node:crypto';
import fs from 'node:fs';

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

export const SYNC_MAX_ATTEMPTS = 3;
export const ASYNC_SALT_MAX_ATTEMPTS = 50;
export const ASYNC_ROTATE_MAX_ATTEMPTS = 100;
export const ASYNC_OPEN_MAX_ATTEMPTS = 100;
export const ROTATE_CLAIM_TTL_MS = 5_000;
export const ROTATE_CLAIM_HARD_CAP_MS = 60_000;

const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
export const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW_FLAG;
export const EXCLUSIVE_WRITE_FLAGS = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW_FLAG;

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

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function backoffDelayMs(attempt, stepMs, maxMs) {
  return Math.min(maxMs, stepMs * (attempt + 1));
}

export function actorHash(openId, salt) {
  return createHmac('sha256', salt).update(String(openId), 'utf8').digest('hex');
}

/**
 * Masked display form derived from the raw open_id. NEVER emits the raw
 * open_id verbatim — short ids get a fixed redaction mask.
 */
export function maskedDisplayForm(openId) {
  const text = String(openId ?? '');
  if (text.length === 0) return '***';
  if (text.length <= 10) return `***${text.slice(-2)}`;
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

/**
 * Strict salt precedence (BLOCK-2): explicit opts.salt first, then
 * env.AGENT_LARK_AUDIT_SALT — both return directly without reading or
 * writing `.audit-salt`. Returns null when neither is configured.
 */
export function resolveConfiguredSalt(explicitSalt, env = process.env) {
  if (typeof explicitSalt === 'string' && explicitSalt !== '') return explicitSalt;
  const envSalt = env?.AGENT_LARK_AUDIT_SALT;
  if (typeof envSalt === 'string' && envSalt !== '') return envSalt;
  return null;
}

export function scrubValue(value, scrub) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, scrub));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = scrubValue(item, scrub);
    return out;
  }
  return value;
}

/**
 * Scrub ALL string fields (top-level AND nested) — no field may bypass
 * the scrubber (actor_hash / actor_open_id_display included). Then
 * hash/mask the raw open_id at write time — the persisted record never
 * carries it.
 */
export function normalizeAuditEvent(input, { scrub, clock, hashActor }) {
  const event = input && typeof input === 'object' ? input : {};
  const record = {
    event: scrubValue(event.event, scrub) || 'unknown',
    event_ts: scrubValue(event.event_ts, scrub) || clock(),
    request_id: scrubValue(event.request_id, scrub) ?? null,
    subject_id: scrubValue(event.subject_id, scrub) ?? null,
    execution_id: scrubValue(event.execution_id, scrub) ?? null,
    created_at: scrubValue(event.created_at, scrub) ?? null,
    resolved_at: scrubValue(event.resolved_at, scrub) ?? null,
    reported_at: scrubValue(event.reported_at, scrub) ?? null,
    outcome: scrubValue(event.outcome, scrub) ?? null,
    actor_hash: scrubValue(event.actor_hash, scrub) ?? null,
    actor_open_id_display: scrubValue(event.actor_open_id_display, scrub) ?? null,
    kind: scrubValue(event.kind, scrub) ?? null,
    choice_id: scrubValue(event.choice_id, scrub) ?? null,
    data: scrubValue(event.data ?? {}, scrub),
  };
  if (record.actor_hash === null && event.actor_open_id) {
    record.actor_hash = hashActor(event.actor_open_id);
    record.actor_open_id_display = maskedDisplayForm(event.actor_open_id);
  }
  return record;
}

export function parseAuditLine(line) {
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

export function getAuditFilePaths(resolvedPath) {
  if (!resolvedPath) {
    return {
      active: null,
      first: null,
      second: null,
      claimPath: null,
      rotatedPaths: [],
      allReadPaths: [],
    };
  }
  const first = `${resolvedPath}.1`;
  const second = `${resolvedPath}.2`;
  return {
    active: resolvedPath,
    first,
    second,
    claimPath: `${resolvedPath}.rotate`,
    rotatedPaths: [second, first],
    allReadPaths: [second, first, resolvedPath],
  };
}

export function parseRotateClaim(raw) {
  try {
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

export function formatRotateClaim({ pid, token, createdAt = Date.now() }) {
  return JSON.stringify({ pid, token, created_at: createdAt });
}

export function isClaimPidDead(claim) {
  if (!claim || typeof claim.pid !== 'number' || !Number.isFinite(claim.pid)) {
    // A claim we cannot attribute to a pid must not be stolen blindly.
    return false;
  }
  if (claim.pid <= 0) return true; // not a real pid (e.g. -1) — dead
  try {
    process.kill(claim.pid, 0);
    return false; // pid exists: live process on this host
  } catch (error) {
    // On POSIX, EPERM proves the process exists under another UID.
    return error?.code === 'ESRCH';
  }
}

export function isClaimStale(claim, ageMs) {
  if (!claim) return false;
  if (ageMs <= ROTATE_CLAIM_TTL_MS) return false;
  // Never steal a claim whose pid is alive, unless the claim is ancient.
  if (!isClaimPidDead(claim)) return ageMs > ROTATE_CLAIM_HARD_CAP_MS;
  return true;
}

/**
 * True when a live process currently owns the claim (its pid answers to
 * signal 0 and the claim is younger than the hard dead-man cap).
 */
export function isClaimLiveOwned(claim, ageMs) {
  if (!claim) return false;
  if (isClaimPidDead(claim)) return false;
  return ageMs <= ROTATE_CLAIM_HARD_CAP_MS;
}

/**
 * Drives a step generator synchronously where each yielded value is already
 * computed by a synchronous IO adapter.
 */
export function runSync(gen) {
  let step = gen.next();
  while (!step.done) {
    step = gen.next(step.value);
  }
  return step.value;
}

/**
 * Drives the same step generator asynchronously, awaiting each yielded
 * promise from an asynchronous IO adapter.
 */
export async function runAsync(gen) {
  let step = gen.next();
  while (!step.done) {
    try {
      const value = await step.value;
      step = gen.next(value);
    } catch (error) {
      step = gen.throw(error);
    }
  }
  return step.value;
}
