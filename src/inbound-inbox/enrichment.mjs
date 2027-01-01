/**
 * Fenced enrichment lease transitions (`claimEnrichment`,
 * `completeEnrichment`, `failEnrichment`, `reclaimExpiredEnrichment`) for
 * `src/inbound-inbox/`.
 */

import { randomUUID } from 'node:crypto';
import { isRecalledRecord } from '../internal/inbound-validation.mjs';
import { assetLeaseOrThrow, ENRICHMENT_STATES, inboxError, isTerminalState } from './policy.mjs';

export function createInboxEnrichment({ storage, clock, leaseMs }) {
  const { readRecord, selfHealStaleActiveFiles, publish, scrubEnvelope, liveRecords } = storage;

  function assertEnrichmentLease(action, messageId, current, leaseId, nowMs) {
    if (leaseId === undefined || leaseId === null) return;
    const explicitLease = assetLeaseOrThrow(leaseId);
    if (current.enrichment_lease_id !== explicitLease) {
      throw inboxError('INBOX_LEASE_MISMATCH', `${action} for ${messageId} enrichment_lease_id does not match.`);
    }
    const expiresAt = current.enrichment_lease_expires_at;
    if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
      throw inboxError('INBOX_LEASE_EXPIRED', `${action} for ${messageId} enrichment lease has expired.`);
    }
  }

  function claimEnrichment(messageId, { at = undefined } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: record ${messageId} was recalled.`);
    }
    if (!ENRICHMENT_STATES.has(current.enrichment)) {
      throw inboxError('INBOX_CORRUPT', `Enrichment state is invalid (${current.enrichment}).`);
    }
    if (current.enrichment === 'done' || current.enrichment === 'failed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: enrichment is ${current.enrichment}.`);
    }
    if (current.enrichment === 'claimed' && (current.enrichment_lease_expires_at ?? 0) > nowMs) {
      throw inboxError('INBOX_INVALID_TRANSITION', `Enrichment for ${messageId} is already claimed.`);
    }
    const next = {
      ...current,
      enrichment: 'claimed',
      enrichment_lease_id: randomUUID(),
      enrichment_lease_expires_at: nowMs + leaseMs,
      enrichment_attempts: current.enrichment_attempts + 1,
      enrichment_error: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) {
        throw inboxError('INBOX_INVALID_TRANSITION', `Cannot claimEnrichment: record ${messageId} was recalled.`);
      }
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment claim for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  function completeEnrichment(
    messageId,
    { text = undefined, attachments = undefined, at = undefined, leaseId = undefined } = {},
  ) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) return current;
    if (current.enrichment !== 'claimed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot completeEnrichment: enrichment is ${current.enrichment}.`);
    }
    assertEnrichmentLease('completeEnrichment', messageId, current, leaseId, nowMs);
    const next = {
      ...current,
      enrichment: 'done',
      text: text === undefined ? current.text : String(text),
      attachments: Array.isArray(attachments) ? attachments : current.attachments,
      enriched_at: nowMs,
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) return live;
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment completion for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  /**
   * Transient (enrichment_attempts < max_retries → pending, re-queued for
   * retry) vs terminal (>= max_retries → failed; the record still dispatches
   * with the raw text + failure note).
   */
  function failEnrichment(messageId, { error = undefined, at = undefined, leaseId = undefined } = {}) {
    const nowMs = at ?? clock();
    const current = readRecord(messageId);
    if (isRecalledRecord(current)) return current;
    if (current.enrichment !== 'claimed') {
      throw inboxError('INBOX_INVALID_TRANSITION', `Cannot failEnrichment: enrichment is ${current.enrichment}.`);
    }
    assertEnrichmentLease('failEnrichment', messageId, current, leaseId, nowMs);
    const errorText = error === undefined || error === null ? null : String(error);
    const terminal = current.enrichment_attempts >= current.max_retries;
    const next = {
      ...current,
      enrichment: terminal ? 'failed' : 'pending',
      enrichment_error: errorText,
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      state_version: current.state_version + 1,
    };
    const published = publish(messageId, scrubEnvelope(next), next.state_version);
    if (!published.ok) {
      const live = readRecord(messageId);
      if (isRecalledRecord(live)) return live;
      throw inboxError('INBOX_CAS_CONFLICT', `Enrichment failure for ${messageId} lost a CAS race.`, {
        conflict: true,
      });
    }
    return { ...(published.entry ?? next), state_version: published.revision };
  }

  /** Expired enrichment leases return to pending for re-claim. */
  function reclaimExpiredEnrichment({ at = undefined, records = undefined } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    const source = Array.isArray(records) ? records : liveRecords();
    for (const parsed of source) {
      if (parsed.enrichment !== 'claimed') continue;
      if (isRecalledRecord(parsed)) continue;
      if ((parsed.enrichment_lease_expires_at ?? 0) > nowMs) continue;
      const next = {
        ...parsed,
        enrichment: 'pending',
        enrichment_lease_id: null,
        enrichment_lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) {
        recovered.push({ ...(published.entry ?? next), state_version: published.revision });
      } else if (published.entry && isTerminalState(published.entry.state)) {
        selfHealStaleActiveFiles(published);
      }
    }
    return recovered;
  }

  return {
    claimEnrichment,
    completeEnrichment,
    failEnrichment,
    reclaimExpiredEnrichment,
  };
}
