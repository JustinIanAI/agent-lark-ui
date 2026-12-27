/**
 * Acknowledgement transitions (`ack`, `ackClaimed`) and batch ACK
 * orchestration (`ackInboundMessages`) for `src/inbound-inbox/`.
 */

import { isRecalledRecord, validateLeaseId } from '../internal/inbound-validation.mjs';
import { assertTransition, inboxError, withRecordDefaults } from './policy.mjs';

function normalizeAckClaimedArgs(messageIdOrOptions, options) {
  if (
    messageIdOrOptions &&
    typeof messageIdOrOptions === 'object' &&
    !Array.isArray(messageIdOrOptions) &&
    (typeof messageIdOrOptions.messageId === 'string' || typeof messageIdOrOptions.message_id === 'string')
  ) {
    return {
      messageId: messageIdOrOptions.messageId ?? messageIdOrOptions.message_id,
      options: messageIdOrOptions,
    };
  }
  return { messageId: messageIdOrOptions, options: options ?? {} };
}

export function createInboxAck({ storage, clock }) {
  const { readRecord, publish, scrubEnvelope } = storage;

  function ack(messageIds, { at = undefined } = {}) {
    const nowMs = at ?? clock();
    const results = [];
    for (const messageId of messageIds) {
      const current = readRecord(messageId);
      if (current.state === 'acked') {
        results.push(current);
        continue;
      }
      assertTransition(current.state, 'dispatched', 'ack');
      const next = {
        ...current,
        state: 'acked',
        acked_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        state_version: current.state_version + 1,
      };
      const published = publish(messageId, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        throw inboxError('INBOX_CAS_CONFLICT', `Ack for ${messageId} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push({ ...(published.entry ?? next), state_version: published.revision });
    }
    return messageIds.length === 1 ? results[0] : results;
  }

  /**
   * Lease-fenced consumer completion CAS (`in_flight -> acked`).
   */
  function ackClaimed(messageIdOrOptions, options = {}) {
    const { messageId, options: opts } = normalizeAckClaimedArgs(messageIdOrOptions, options);
    const { leaseId, at } = opts ?? {};
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot ackClaimed: record ${messageId} was recalled.`);
    }
    if (current.state !== 'in_flight') {
      throw inboxError(
        'INBOX_INVALID_TRANSITION',
        `Cannot ackClaimed: record is ${current.state}, expected in_flight.`,
      );
    }
    if (!validateLeaseId(leaseId)) {
      throw inboxError('INBOX_LEASE_REQUIRED', `ackClaimed for ${messageId} requires a lease_id.`);
    }
    if (current.lease_id !== leaseId) {
      throw inboxError('INBOX_LEASE_MISMATCH', `ackClaimed for ${messageId} lease_id does not match.`);
    }
    const expiresAt = current.lease_expires_at;
    if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
      throw inboxError('INBOX_LEASE_EXPIRED', `ackClaimed for ${messageId} lease has expired.`);
    }
    const next = {
      ...current,
      state: 'acked',
      acked_at: nowMs,
      lease_id: null,
      lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      throw inboxError('INBOX_CAS_CONFLICT', `Ack for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return withRecordDefaults({
      ...(published.entry ?? next),
      state_version: published.revision,
    });
  }

  return { ack, ackClaimed };
}

/**
 * End-to-end ACK over many message ids. The locked envelope (P2-3): every
 * id lands in exactly one bucket; `dead_letter` is a successful no-op; a
 * per-record CAS failure lands in `errors` and forces `ok: false`.
 *
 * @param {object} [params]
 * @param {any} [params.inbox]
 * @param {string[]} [params.messageIds]
 * @param {number} [params.now]
 * @param {string} [params.leaseId]
 */
export function ackInboundMessages({
  inbox = undefined,
  messageIds = undefined,
  now = undefined,
  leaseId = undefined,
} = {}) {
  const at = now;
  const buckets = {
    ok: true,
    acked: [],
    already_acked: [],
    received: [],
    in_flight: [],
    dead_letter: [],
    recalled: [],
    unknown: [],
    errors: [],
  };
  const fail = (messageId, code) => {
    buckets.ok = false;
    buckets.errors.push({ message_id: messageId, code });
  };
  const becameRecalled = (messageId) => {
    try {
      return isRecalledRecord(inbox.recordFor(messageId));
    } catch {
      return false;
    }
  };
  for (const messageId of messageIds) {
    let current;
    try {
      current = inbox.recordFor(messageId);
    } catch (error) {
      if (error?.code === 'INBOX_RECORD_NOT_FOUND') {
        buckets.unknown.push(messageId);
        continue;
      }
      fail(messageId, error?.code ?? 'INBOX_CORRUPT');
      continue;
    }
    if (current.state === 'acked') {
      buckets.already_acked.push(messageId);
      continue;
    }
    if (current.state === 'dead_letter') {
      buckets.dead_letter.push(messageId);
      continue;
    }
    if (isRecalledRecord(current)) {
      buckets.recalled.push(messageId);
      continue;
    }
    if (current.state === 'received') {
      buckets.received.push(messageId);
      fail(messageId, 'INBOX_INVALID_TRANSITION');
      continue;
    }
    if (current.state === 'in_flight') {
      buckets.in_flight.push(messageId);
      if (typeof leaseId !== 'string' || leaseId.trim() === '') {
        fail(messageId, 'INBOX_LEASE_REQUIRED');
        continue;
      }
      try {
        inbox.ackClaimed(messageId, { leaseId, at });
        buckets.in_flight.pop();
        buckets.acked.push(messageId);
      } catch (error) {
        if (becameRecalled(messageId)) {
          buckets.in_flight.pop();
          buckets.recalled.push(messageId);
          continue;
        }
        fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
      }
      continue;
    }
    try {
      inbox.ack([messageId], { at });
      buckets.acked.push(messageId);
    } catch (error) {
      if (becameRecalled(messageId)) {
        buckets.recalled.push(messageId);
        continue;
      }
      fail(messageId, error?.code ?? 'INBOX_CAS_CONFLICT');
    }
  }
  return buckets;
}
