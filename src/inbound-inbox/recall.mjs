/**
 * Durable recall transitions (`markRecalled`) for `src/inbound-inbox/`.
 *
 * Bounded CAS retry; repeat recall events are idempotent no-ops with no new
 * revision.
 */

import {
  RECALL_CAS_MAX_ATTEMPTS,
  assetLeaseOrThrow,
  inboxError,
  normalizeRecallSource,
  normalizeRecallType,
  withRecordDefaults,
} from './policy.mjs';

export function createInboxRecall({ storage, clock }) {
  const { readRecord, publish, scrubEnvelope } = storage;

  /**
   * Durable recall transition (REQ-V11-002, ADR-V11-003). Bounded CAS retry;
   * repeat events are no-ops with no new revision.
   */
  function markRecalled(
    messageId,
    { at = undefined, recallType = undefined, source = undefined, chatId = undefined, leaseId = undefined } = {},
  ) {
    const nowMs = at ?? clock();
    if (leaseId !== undefined && leaseId !== null) assetLeaseOrThrow(leaseId);
    const recall_type = normalizeRecallType(recallType);
    const recall_source = normalizeRecallSource(source);
    for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
      const current = readRecord(messageId);
      if (typeof chatId === 'string' && chatId.trim() !== '' && current.chat_id !== chatId) {
        return {
          outcome: 'ignored_chat_mismatch',
          message_id: messageId,
          state: current.state,
        };
      }
      if (current.state === 'recalled') {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: current.recalled_after_dispatch === true,
          record: current,
        };
      }
      if (
        current.state === 'in_flight' &&
        current.recalled_at !== null &&
        (leaseId === undefined || leaseId === null)
      ) {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: false,
          record: current,
        };
      }
      if ((current.state === 'acked' || current.state === 'dead_letter') && current.recalled_at !== null) {
        return {
          outcome: 'already_recalled',
          message_id: messageId,
          state: current.state,
          recalled_after_dispatch: current.recalled_after_dispatch === true,
          record: current,
        };
      }
      let next;
      let outcome;
      if (current.state === 'received') {
        outcome = 'recalled';
        next = {
          ...current,
          state: 'recalled',
          recalled_at: nowMs,
          recall_type,
          recall_source,
          recalled_after_dispatch: false,
          lease_id: null,
          lease_expires_at: null,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'in_flight') {
        if (leaseId !== undefined && leaseId !== null) {
          if (current.lease_id !== leaseId) {
            throw inboxError('INBOX_LEASE_MISMATCH', `markRecalled for ${messageId} lease_id does not match.`);
          }
          const expiresAt = current.lease_expires_at;
          if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
            throw inboxError('INBOX_LEASE_EXPIRED', `markRecalled for ${messageId} lease has expired.`);
          }
          outcome = 'recalled';
          const alreadyAnnotated = current.recalled_at !== null;
          next = {
            ...current,
            state: 'recalled',
            recalled_at: alreadyAnnotated ? current.recalled_at : nowMs,
            recall_type: alreadyAnnotated ? current.recall_type : recall_type,
            recall_source: alreadyAnnotated ? current.recall_source : recall_source,
            recalled_after_dispatch: false,
            lease_id: null,
            lease_expires_at: null,
            state_version: current.state_version + 1,
          };
        } else {
          outcome = 'annotated_in_flight';
          next = {
            ...current,
            recalled_at: nowMs,
            recall_type,
            recall_source,
            recalled_after_dispatch: false,
            state_version: current.state_version + 1,
          };
        }
      } else if (current.state === 'dispatched') {
        outcome = 'recalled';
        next = {
          ...current,
          state: 'recalled',
          recalled_at: nowMs,
          recall_type,
          recall_source,
          recalled_after_dispatch: true,
          lease_id: null,
          lease_expires_at: null,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'acked') {
        outcome = 'annotated_acked';
        next = {
          ...current,
          recalled_at: nowMs,
          recall_type,
          recall_source,
          state_version: current.state_version + 1,
        };
      } else if (current.state === 'dead_letter') {
        outcome = 'annotated_dead_letter';
        next = {
          ...current,
          recalled_at: nowMs,
          recall_type,
          recall_source,
          state_version: current.state_version + 1,
        };
      } else {
        throw inboxError('INBOX_CORRUPT', `Record is in an unknown state (${current.state}).`);
      }
      const published = publish(messageId, scrubEnvelope(next), next.state_version);
      if (!published.ok) continue;
      const record = withRecordDefaults({
        ...(published.entry ?? next),
        state_version: published.revision,
      });
      return {
        outcome,
        message_id: messageId,
        state: record.state,
        recalled_after_dispatch: record.recalled_after_dispatch === true,
        record,
      };
    }
    return { outcome: 'conflict', message_id: messageId };
  }

  return { markRecalled };
}
