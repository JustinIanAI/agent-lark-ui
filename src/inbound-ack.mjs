/**
 * Lease-aware inbound acknowledgement orchestration (v1.1.0 Layer ②,
 * ADR-V11-011 / REQ-V11-009, REQ-V11-010, REQ-V11-011).
 *
 * Shared by `agent-lark-send --ack-message-id`, MCP `send_decision_card`
 * (`ack_message_id` / `ack_lease_id`), and the `agent-lark-reply` auto-ACK
 * path. Preflight is strictly read-only; commit is the only writer and goes
 * through the durable inbox's own CAS methods (`ack` / `ackClaimed`).
 *
 * Every exported helper is fail-closed and sanitized: unknown/corrupt
 * records, recalled records, dead-letter records, and lease errors map to
 * structured results and never throw raw errors or echo input text.
 */

export const DEFAULT_ACK_DISPATCH_WAIT_MS = 2000;
export const ACK_DISPATCH_POLL_MS = 50;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_ERROR_CODES = new Set([
  'INBOX_CORRUPT',
  'INBOX_IO_ERROR',
  'INBOX_CAS_CONFLICT',
  'INBOX_INVALID_TRANSITION',
  'INBOX_LEASE_REQUIRED',
  'INBOX_LEASE_MISMATCH',
  'INBOX_LEASE_EXPIRED',
]);
const MAX_MESSAGE_ID_LENGTH = 256;
const MAX_LEASE_ID_LENGTH = 128;
const MAX_COMMIT_ATTEMPTS = 3;

const MESSAGES = Object.freeze({
  INBOX_NOT_CONFIGURED: 'AGENT_LARK_INBOUND_INBOX_DIR is not configured.',
  INBOX_INVALID_MESSAGE_ID:
    'message_id must be a non-empty string of at most 256 characters without control characters.',
  INBOX_INVALID_LEASE_ID: 'lease_id must be a non-empty string of at most 128 characters without control characters.',
  INBOX_ACK_TARGET_UNKNOWN: 'No inbox record exists for this message_id.',
  INBOX_RECALLED: 'The inbox target message was recalled.',
  INBOX_INVALID_TRANSITION: 'The inbox target is not in an ackable state.',
  INBOX_TARGET_DEAD_LETTER: 'The inbox target is dead-lettered.',
  INBOX_LEASE_REQUIRED: 'The inbox target is in_flight and requires a matching lease_id.',
  INBOX_LEASE_MISMATCH: 'The provided lease_id does not match the inbox target lease.',
  INBOX_LEASE_EXPIRED: 'The inbox target lease has expired.',
  INBOX_CORRUPT: 'The inbox target record could not be read safely.',
  INBOX_IO_ERROR: 'The inbox acknowledgement could not be persisted.',
  INBOX_CAS_CONFLICT: 'The inbox acknowledgement lost a concurrent update race.',
  INBOX_ACK_WAIT_FAILED: 'The inbox acknowledgement wait failed.',
});

const FALLBACK_MESSAGE = 'Inbox acknowledgement failed.';

function readNow(now) {
  if (typeof now === 'function') {
    try {
      const value = now();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
      // fall through to the epoch-millisecond default clock
    }
  } else if (typeof now === 'number' && Number.isFinite(now)) {
    return now;
  }
  return Date.now();
}

function sanitizeCode(value, fallback) {
  return typeof value === 'string' && SAFE_ERROR_CODES.has(value) ? value : fallback;
}

function messageFor(code) {
  return MESSAGES[code] ?? FALLBACK_MESSAGE;
}

function normalizeMessageId(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_MESSAGE_ID_LENGTH ||
    CONTROL_CHAR_RE.test(value) ||
    value.trim() === ''
  ) {
    return null;
  }
  return value;
}

function normalizeLeaseId(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_LEASE_ID_LENGTH ||
    CONTROL_CHAR_RE.test(value) ||
    value.trim() === ''
  ) {
    return null;
  }
  return value;
}

function isPresentLease(leaseId) {
  return leaseId !== undefined && leaseId !== null;
}

function hasInboxApi(inbox) {
  return Boolean(inbox) && typeof inbox.recordFor === 'function';
}

function preflightError(code) {
  return { ok: false, code, message: messageFor(code) };
}

function commitFailure(messageId, code) {
  const result = {
    ok: false,
    status: 'failed',
    code,
    message: messageFor(code),
  };
  if (typeof messageId === 'string') result.message_id = messageId;
  return result;
}

function isRecalledRecord(record) {
  return record?.state === 'recalled' || (record?.recalled_at !== undefined && record?.recalled_at !== null);
}

function normalizeWaitArgs({ timeoutMs, pollMs }) {
  const timeoutMsSafe =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : DEFAULT_ACK_DISPATCH_WAIT_MS;
  const pollMsSafe =
    typeof pollMs === 'number' && Number.isFinite(pollMs) && pollMs > 0 ? pollMs : ACK_DISPATCH_POLL_MS;
  return { timeoutMs: timeoutMsSafe, pollMs: pollMsSafe };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read-only preflight for acknowledging one inbox message.
 *
 * @param {object} [params]
 * @param {object} [params.inbox] durable inbox produced by `createInboundInbox`
 * @param {string} [params.messageId] inbox target message_id
 * @param {string} [params.leaseId] claim lease id (required for `in_flight`)
 * @param {number|Function} [params.now] epoch-millisecond clock
 * @returns {{ok: boolean, action?: 'ack'|'ackClaimed'|'none', status?: string, code?: string, message?: string}}
 */
export function preflightInboundAck({
  inbox = undefined,
  messageId = undefined,
  leaseId = undefined,
  now = undefined,
} = {}) {
  const id = normalizeMessageId(messageId);
  if (id === null) return preflightError('INBOX_INVALID_MESSAGE_ID');

  let lease = null;
  if (isPresentLease(leaseId)) {
    lease = normalizeLeaseId(leaseId);
    if (lease === null) return preflightError('INBOX_INVALID_LEASE_ID');
  }

  if (!hasInboxApi(inbox)) return preflightError('INBOX_NOT_CONFIGURED');

  let record;
  try {
    record = inbox.recordFor(id);
  } catch (error) {
    if (error?.code === 'INBOX_RECORD_NOT_FOUND') {
      return preflightError('INBOX_ACK_TARGET_UNKNOWN');
    }
    return preflightError(sanitizeCode(error?.code, 'INBOX_CORRUPT'));
  }

  if (isRecalledRecord(record)) return preflightError('INBOX_RECALLED');

  const state = record?.state;
  if (state === 'received') return preflightError('INBOX_INVALID_TRANSITION');
  if (state === 'dead_letter') return preflightError('INBOX_TARGET_DEAD_LETTER');
  if (state === 'acked') return { ok: true, action: 'none', status: 'already_acked' };
  if (state === 'dispatched') return { ok: true, action: 'ack' };

  if (state === 'in_flight') {
    if (lease === null) return preflightError('INBOX_LEASE_REQUIRED');
    if (record.lease_id !== lease) return preflightError('INBOX_LEASE_MISMATCH');
    const expiresAt = record.lease_expires_at;
    const nowMs = readNow(now);
    if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
      return preflightError('INBOX_LEASE_EXPIRED');
    }
    return { ok: true, action: 'ackClaimed' };
  }

  return preflightError('INBOX_INVALID_TRANSITION');
}

/**
 * @param {any} record
 * @param {string} id
 * @returns {{ ok: true, status: 'recalled' | 'already_acked' | 'dead_letter', message_id: string } | null}
 */
function terminalOutcomeFor(record, id) {
  if (isRecalledRecord(record)) return { ok: true, status: 'recalled', message_id: id };
  if (record?.state === 'acked') return { ok: true, status: 'already_acked', message_id: id };
  if (record?.state === 'dead_letter') return { ok: true, status: 'dead_letter', message_id: id };
  return null;
}

function rereadTerminal(inbox, id) {
  try {
    const live = inbox.recordFor(id);
    return terminalOutcomeFor(live, id);
  } catch {
    return null;
  }
}

/**
 * Commit one inbox acknowledgement through the durable inbox CAS methods.
 *
 * `dispatched` uses `inbox.ack([messageId], { at })`; `in_flight` requires a
 * matching unexpired lease and uses `inbox.ackClaimed(messageId, { leaseId, at })`.
 * Terminal records (`acked`, `dead_letter`, `recalled`) are read-only no-ops;
 * `received`/unknown/lease failures return sanitized failed results.
 *
 * @param {object} [params]
 * @param {any} [params.inbox]
 * @param {string} [params.messageId]
 * @param {string} [params.leaseId]
 * @param {number|Function} [params.now] epoch-millisecond clock
 * @returns {{ok: boolean, status: string, message_id?: string, code?: string, message?: string}}
 */
export function commitInboundAck({
  inbox = undefined,
  messageId = undefined,
  leaseId = undefined,
  now = undefined,
} = {}) {
  const id = normalizeMessageId(messageId);
  if (id === null) {
    return {
      ok: false,
      status: 'failed',
      code: 'INBOX_INVALID_MESSAGE_ID',
      message: messageFor('INBOX_INVALID_MESSAGE_ID'),
    };
  }

  let lease = null;
  if (isPresentLease(leaseId)) {
    lease = normalizeLeaseId(leaseId);
    if (lease === null) return commitFailure(id, 'INBOX_INVALID_LEASE_ID');
  }

  if (!hasInboxApi(inbox)) return commitFailure(id, 'INBOX_NOT_CONFIGURED');

  let lastCode = 'INBOX_CAS_CONFLICT';

  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
    let current;
    try {
      current = inbox.recordFor(id);
    } catch (error) {
      if (error?.code === 'INBOX_RECORD_NOT_FOUND') {
        return commitFailure(id, 'INBOX_ACK_TARGET_UNKNOWN');
      }
      return commitFailure(id, sanitizeCode(error?.code, 'INBOX_CORRUPT'));
    }

    const terminal = terminalOutcomeFor(current, id);
    if (terminal) return terminal;

    const state = current?.state;
    if (state === 'received') return commitFailure(id, 'INBOX_INVALID_TRANSITION');

    if (state === 'dispatched') {
      try {
        if (typeof inbox.ack !== 'function') {
          throw Object.assign(new Error('inbox.ack unavailable'), { code: 'INBOX_IO_ERROR' });
        }
        inbox.ack([id], { at: readNow(now) });
        return { ok: true, status: 'acked', message_id: id };
      } catch (error) {
        lastCode = sanitizeCode(error?.code, 'INBOX_IO_ERROR');
        if (lastCode === 'INBOX_CAS_CONFLICT' || lastCode === 'INBOX_INVALID_TRANSITION') {
          const raced = rereadTerminal(inbox, id);
          if (raced) return raced;
          continue;
        }
        return commitFailure(id, lastCode);
      }
    }

    if (state === 'in_flight') {
      if (lease === null) return commitFailure(id, 'INBOX_LEASE_REQUIRED');
      try {
        if (typeof inbox.ackClaimed !== 'function') {
          throw Object.assign(new Error('inbox.ackClaimed unavailable'), {
            code: 'INBOX_IO_ERROR',
          });
        }
        inbox.ackClaimed(id, { leaseId: lease, at: readNow(now) });
        return { ok: true, status: 'acked', message_id: id };
      } catch (error) {
        lastCode = sanitizeCode(error?.code, 'INBOX_IO_ERROR');
        if (
          lastCode === 'INBOX_LEASE_REQUIRED' ||
          lastCode === 'INBOX_LEASE_MISMATCH' ||
          lastCode === 'INBOX_LEASE_EXPIRED'
        ) {
          // A concurrent recall/ack can make an older lease error moot: map
          // terminal records before reporting the lease failure.
          const raced = rereadTerminal(inbox, id);
          if (raced) return raced;
          return commitFailure(id, lastCode);
        }
        if (lastCode === 'INBOX_CAS_CONFLICT' || lastCode === 'INBOX_INVALID_TRANSITION') {
          const raced = rereadTerminal(inbox, id);
          if (raced) return raced;
          continue;
        }
        return commitFailure(id, lastCode);
      }
    }

    return commitFailure(id, 'INBOX_INVALID_TRANSITION');
  }

  return commitFailure(id, lastCode);
}

/**
 * Read-only bounded preflight wait for send CLI / MCP: when the target is
 * `in_flight` and no lease was supplied, poll until the state leaves
 * `in_flight` (e.g. the push bridge marks it dispatched) or the timeout
 * elapses. Never writes, never creates directories, never throws.
 *
 * @param {object} [params]
 * @param {any} [params.inbox]
 * @param {string} [params.messageId]
 * @param {string} [params.leaseId]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.pollMs]
 * @param {(ms: number) => Promise<void>|void} [params.sleep]
 * @param {number|Function} [params.now]
 * @returns {Promise<Record<string, any>>}
 */
export async function waitForAckablePreflight({
  inbox = undefined,
  messageId = undefined,
  leaseId = undefined,
  timeoutMs = DEFAULT_ACK_DISPATCH_WAIT_MS,
  pollMs = ACK_DISPATCH_POLL_MS,
  sleep = defaultSleep,
  now = undefined,
} = {}) {
  try {
    const preflightNow = () => readNow(now);
    let result = preflightInboundAck({ inbox, messageId, leaseId, now: preflightNow });
    if (result.ok || result.code !== 'INBOX_LEASE_REQUIRED') return result;

    const bounds = normalizeWaitArgs({ timeoutMs, pollMs });
    if (bounds.timeoutMs <= 0) return result;

    const sleepImpl = typeof sleep === 'function' ? sleep : defaultSleep;
    const start = readNow(now);
    const maxSleeps = Math.max(1, Math.ceil(bounds.timeoutMs / bounds.pollMs));
    let sleeps = 0;

    while (result.code === 'INBOX_LEASE_REQUIRED') {
      const elapsed = Math.max(0, readNow(now) - start);
      if (elapsed >= bounds.timeoutMs || sleeps >= maxSleeps) break;
      const waitMs = Math.max(0, Math.min(bounds.pollMs, bounds.timeoutMs - elapsed));
      sleeps += 1;
      try {
        await sleepImpl(waitMs);
      } catch {
        break;
      }
      result = preflightInboundAck({ inbox, messageId, leaseId, now: preflightNow });
    }
    return result;
  } catch {
    return preflightError('INBOX_ACK_WAIT_FAILED');
  }
}

/**
 * Reply auto-ACK helper (ADR-V11-011): commits directly when a lease is
 * supplied; without a lease, polls a bounded time while the target is
 * `in_flight` (push bridge `markDispatched` race). A recall observed before
 * or during the wait returns terminal `{ok: true, status: 'recalled'}`.
 *
 * @param {object} [params]
 * @param {any} [params.inbox]
 * @param {string} [params.messageId]
 * @param {string} [params.leaseId]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.pollMs]
 * @param {(ms: number) => Promise<void>|void} [params.sleep]
 * @param {number|Function} [params.now]
 */
export async function waitForDispatchedAck({
  inbox = undefined,
  messageId = undefined,
  leaseId = undefined,
  timeoutMs = DEFAULT_ACK_DISPATCH_WAIT_MS,
  pollMs = ACK_DISPATCH_POLL_MS,
  sleep = defaultSleep,
  now = undefined,
} = {}) {
  let id = null;
  try {
    id = normalizeMessageId(messageId);
    if (id === null) {
      return {
        ok: false,
        status: 'failed',
        code: 'INBOX_INVALID_MESSAGE_ID',
        message: messageFor('INBOX_INVALID_MESSAGE_ID'),
      };
    }

    if (isPresentLease(leaseId)) {
      return commitInboundAck({ inbox, messageId: id, leaseId, now });
    }

    if (!hasInboxApi(inbox)) return commitFailure(id, 'INBOX_NOT_CONFIGURED');

    const preflightNow = () => readNow(now);
    let result = preflightInboundAck({ inbox, messageId: id, now: preflightNow });

    if (result.code === 'INBOX_LEASE_REQUIRED') {
      const bounds = normalizeWaitArgs({ timeoutMs, pollMs });
      if (bounds.timeoutMs > 0) {
        const sleepImpl = typeof sleep === 'function' ? sleep : defaultSleep;
        const start = readNow(now);
        const maxSleeps = Math.max(1, Math.ceil(bounds.timeoutMs / bounds.pollMs));
        let sleeps = 0;
        while (result.code === 'INBOX_LEASE_REQUIRED') {
          const elapsed = Math.max(0, readNow(now) - start);
          if (elapsed >= bounds.timeoutMs || sleeps >= maxSleeps) break;
          const waitMs = Math.max(0, Math.min(bounds.pollMs, bounds.timeoutMs - elapsed));
          sleeps += 1;
          try {
            await sleepImpl(waitMs);
          } catch {
            break;
          }
          result = preflightInboundAck({ inbox, messageId: id, now: preflightNow });
        }
      }
    }

    if (result.ok) {
      if (result.action === 'none') {
        return { ok: true, status: 'already_acked', message_id: id };
      }
      return commitInboundAck({ inbox, messageId: id, now });
    }

    if (result.code === 'INBOX_LEASE_REQUIRED') {
      return {
        ok: false,
        code: 'INBOX_LEASE_REQUIRED',
        status: 'in_flight',
        message_id: id,
      };
    }
    if (result.code === 'INBOX_RECALLED') {
      return { ok: true, status: 'recalled', message_id: id };
    }
    if (result.code === 'INBOX_TARGET_DEAD_LETTER') {
      return commitInboundAck({ inbox, messageId: id, now });
    }
    return commitFailure(id, result.code);
  } catch {
    const result = {
      ok: false,
      status: 'failed',
      code: 'INBOX_ACK_WAIT_FAILED',
      message: messageFor('INBOX_ACK_WAIT_FAILED'),
    };
    if (id !== null) result.message_id = id;
    return result;
  }
}
