/**
 * Delivery lifecycle transitions (`enqueue`, `assertDispatchable`,
 * `markDispatched`, `releaseClaim`, `reclaimExpiredLease`, `requeueUnacked`,
 * `ack`, `ackClaimed`, `markRecalled`, `markDeadLetter`) and batch ACK
 * orchestration (`ackInboundMessages`) for `src/inbound-inbox/`.
 */

import { deriveContextHintFromRecord, normalizeContextHint } from '../context-hint.mjs';
import { isRecalledRecord, validateLeaseId, validateMessageId } from '../internal/inbound-validation.mjs';
import {
  DEAD_LETTER_FROM,
  INBOUND_INBOX_VERSION,
  INBOUND_MAX_RECORD_BYTES,
  RECALL_CAS_MAX_ATTEMPTS,
  assertTransition,
  assetLeaseOrThrow,
  compareIds,
  deriveBatchId,
  deriveTopicBatchId,
  inboxError,
  isTerminalState,
  trimmedRootId,
  withRecordDefaults,
} from './policy.mjs';
import { ackInboundMessages, createInboxAck } from './ack.mjs';
import { createInboxRecall } from './recall.mjs';

export { ackInboundMessages };

export function createInboxLifecycle({ storage, clock, maxRetries, batchByRoot, appendMerge, storedAppendOfForGroup }) {
  const { readHighest, readRecord, selfHealStaleActiveFiles, publish, scrubEnvelope, liveRecords } = storage;
  const { markRecalled } = createInboxRecall({ storage, clock });
  const { ack, ackClaimed } = createInboxAck({ storage, clock });

  function buildRecord(input, rev, nowMs) {
    const draft = {
      inbox_version: INBOUND_INBOX_VERSION,
      message_id: input.message_id,
      chat_id: input.chat_id ?? '',
      chat_type: input.chat_type ?? '',
      sender_open_id: input.sender_open_id ?? '',
      message_type: input.message_type ?? '',
      text: input.text ?? '',
      root_id: input.root_id ?? '',
      parent_id: input.parent_id ?? '',
      received_at: nowMs,
      state: 'received',
      attempts: 0,
      max_retries: maxRetries,
      state_version: rev,
      batch_id: null,
      lease_id: null,
      lease_expires_at: null,
      dispatched_at: null,
      acked_at: null,
      dead_letter_at: null,
      last_error: null,
      enrichment: 'pending',
      enrichment_lease_id: null,
      enrichment_lease_expires_at: null,
      enrichment_attempts: 0,
      attachments: [],
      enriched_at: null,
      enrichment_error: null,
      raw_content: input.raw_content ?? null,
      mentions: Array.isArray(input.mentions) ? input.mentions : [],
      recalled_at: null,
      recall_type: null,
      recalled_after_dispatch: false,
      recall_source: null,
      append_of: null,
    };
    draft.context_hint =
      input.context_hint !== undefined ? normalizeContextHint(input.context_hint) : deriveContextHintFromRecord(draft);
    return draft;
  }

  /**
   * Idempotent enqueue keyed by message_id. A second enqueue of the same id
   * returns the EXISTING record and writes nothing.
   */
  function enqueue(input) {
    const messageId = input?.message_id;
    if (!validateMessageId(messageId)) {
      throw inboxError(
        'INBOX_INVALID_MESSAGE_ID',
        'message_id must be a non-empty string of at most 256 characters without control characters.',
      );
    }
    const existing = readHighest(messageId);
    if (existing.entry) {
      return withRecordDefaults({
        ...existing.entry,
        state_version: existing.revision,
        already_enqueued: true,
      });
    }
    const nowMs = clock();
    const draft = buildRecord(input, 1, nowMs);
    if (Buffer.byteLength(JSON.stringify(draft), 'utf8') > INBOUND_MAX_RECORD_BYTES) {
      throw inboxError(
        'INBOX_RECORD_TOO_LARGE',
        `Inbound record for ${messageId} exceeds ${INBOUND_MAX_RECORD_BYTES} bytes.`,
      );
    }
    const published = publish(messageId, scrubEnvelope(draft), 1);
    if (!published.ok) {
      const fresh = readHighest(messageId);
      const error = inboxError('INBOX_CAS_CONFLICT', `Inbox record for ${messageId} was concurrently published.`, {
        conflict: true,
        record: fresh.entry,
      });
      /** @type {any} */ (error).ok = false;
      throw error;
    }
    return withRecordDefaults({
      ...published.entry,
      state_version: 1,
      already_enqueued: false,
    });
  }

  function readHighestOrThrow(messageId) {
    const scan = readHighest(messageId);
    if (scan.corrupt) {
      throw inboxError('INBOX_CORRUPT', `Inbox record for ${messageId} is corrupt; refusing to read.`);
    }
    if (!scan.entry) {
      throw inboxError('INBOX_RECORD_NOT_FOUND', `No inbox record for message_id ${messageId}.`);
    }
    return {
      scan,
      record: withRecordDefaults({ ...scan.entry, state_version: scan.revision }),
    };
  }

  function selfHealTerminalScan(scan) {
    if (!scan?.entry || !isTerminalState(scan.entry.state)) return false;
    return selfHealStaleActiveFiles({
      entry: scan.entry,
      highestRevision: scan.revision,
      highestDir: scan.dir,
      highestName: scan.name,
      candidates: scan.candidates,
    });
  }

  function rollbackPublishedTransitions(publishedTransitions) {
    for (let index = publishedTransitions.length - 1; index >= 0; index -= 1) {
      const { original, revision } = publishedTransitions[index];
      try {
        const live = readRecord(original.message_id);
        if (live.state_version !== revision) continue;
        const restore = {
          ...original,
          state_version: live.state_version + 1,
        };
        publish(original.message_id, scrubEnvelope(restore), restore.state_version);
      } catch {
        // Leave the record for lease-expiry recovery.
      }
    }
  }

  /**
   * Read-only pre-forward recheck (REQ-V11-002): validates every member is a
   * live `in_flight` record under the matching unexpired lease with
   * `recalled_at == null`. Never writes, never creates directories.
   */
  function assertDispatchable(messageIds, { leaseId = undefined, at = undefined } = {}) {
    if (!validateLeaseId(leaseId)) {
      throw inboxError('INBOX_LEASE_REQUIRED', 'assertDispatchable requires a lease_id of 1-128 characters.');
    }
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const members = [];
    for (const messageId of ids) {
      const current = readRecord(messageId);
      if (isRecalledRecord(current)) {
        throw inboxError('INBOX_RECALLED', `Inbox message ${messageId} was recalled and cannot be dispatched.`);
      }
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Inbox message ${messageId} is ${current.state}, expected in_flight.`,
        );
      }
      if (current.lease_id !== leaseId) {
        throw inboxError(
          'INBOX_LEASE_MISMATCH',
          `Inbox message ${messageId} lease_id does not match the claimed lease.`,
        );
      }
      const expiresAt = current.lease_expires_at;
      if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
        throw inboxError('INBOX_LEASE_EXPIRED', `Inbox message ${messageId} lease has expired.`);
      }
      members.push(current);
    }
    return { ok: true, members };
  }

  function validateMarkDispatchedCurrent(current, { afterDelivery, explicitLease, nowMs }) {
    const recalled = isRecalledRecord(current);
    if (!afterDelivery) {
      if (recalled) {
        throw inboxError('INBOX_RECALLED', `Cannot markDispatched: record ${current.message_id} was recalled.`);
      }
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
        );
      }
      if (explicitLease !== null) {
        if (current.lease_id !== explicitLease) {
          throw inboxError('INBOX_LEASE_MISMATCH', `markDispatched for ${current.message_id} lease_id does not match.`);
        }
      } else if (!validateLeaseId(current.lease_id)) {
        throw inboxError('INBOX_LEASE_REQUIRED', `markDispatched for ${current.message_id} requires a lease_id.`);
      }
      const expiresAt = current.lease_expires_at;
      if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
        throw inboxError('INBOX_LEASE_EXPIRED', `markDispatched for ${current.message_id} lease has expired.`);
      }
    } else if (recalled) {
      if (explicitLease !== null && current.lease_id !== explicitLease && current.state === 'in_flight') {
        throw inboxError('INBOX_LEASE_MISMATCH', `markDispatched for ${current.message_id} lease_id does not match.`);
      }
    } else {
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
        );
      }
      if (explicitLease !== null && current.lease_id !== explicitLease) {
        throw inboxError('INBOX_LEASE_MISMATCH', `markDispatched for ${current.message_id} lease_id does not match.`);
      }
    }
  }

  /**
   * Mark claimed members dispatched with all-or-nothing pre-checks.
   */
  function markDispatched(
    messageIds,
    { batchId = undefined, at = undefined, leaseId = undefined, afterDelivery = false } = {},
  ) {
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const explicitLease = leaseId !== undefined && leaseId !== null ? assetLeaseOrThrow(leaseId) : null;
    const currents = ids.map((messageId) => readRecord(messageId));
    for (const current of currents) {
      validateMarkDispatchedCurrent(current, { afterDelivery, explicitLease, nowMs });
    }
    if (afterDelivery) {
      const dispatchedIds = [];
      const recalledIds = [];
      for (const initial of currents) {
        let current = initial;
        let finalized = false;
        for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
          const recalled = isRecalledRecord(current);
          let next;
          if (recalled) {
            if (current.state !== 'in_flight') {
              recalledIds.push(current.message_id);
              finalized = true;
              break;
            }
            if (explicitLease !== null && current.lease_id !== explicitLease) {
              throw inboxError(
                'INBOX_LEASE_MISMATCH',
                `markDispatched for ${current.message_id} lease_id does not match.`,
              );
            }
            next = {
              ...current,
              state: 'recalled',
              recalled_at: current.recalled_at ?? nowMs,
              recalled_after_dispatch: true,
              lease_id: null,
              lease_expires_at: null,
              state_version: current.state_version + 1,
            };
          } else {
            if (current.state !== 'in_flight') {
              throw inboxError(
                'INBOX_INVALID_TRANSITION',
                `Cannot markDispatched: record is ${current.state}, expected in_flight.`,
              );
            }
            if (explicitLease !== null && current.lease_id !== explicitLease) {
              throw inboxError(
                'INBOX_LEASE_MISMATCH',
                `markDispatched for ${current.message_id} lease_id does not match.`,
              );
            }
            const expectedBatch = current.batch_id ?? batchId ?? deriveBatchId(current.chat_id, [current.message_id]);
            next = {
              ...current,
              state: 'dispatched',
              dispatched_at: nowMs,
              lease_id: null,
              lease_expires_at: null,
              batch_id: expectedBatch,
              state_version: current.state_version + 1,
            };
          }
          const published = publish(current.message_id, scrubEnvelope(next), next.state_version);
          if (!published.ok) {
            current = readRecord(current.message_id);
            continue;
          }
          if (recalled) recalledIds.push(current.message_id);
          else dispatchedIds.push(current.message_id);
          finalized = true;
          break;
        }
        if (!finalized) {
          throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${initial.message_id} lost a CAS race.`, {
            conflict: true,
          });
        }
      }
      return { dispatched_ids: dispatchedIds, recalled_ids: recalledIds };
    }
    const results = [];
    const publishedTransitions = [];
    for (const current of currents) {
      const expectedBatch = current.batch_id ?? batchId ?? deriveBatchId(current.chat_id, [current.message_id]);
      const next = {
        ...current,
        state: 'dispatched',
        dispatched_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        batch_id: expectedBatch,
        state_version: current.state_version + 1,
      };
      let published;
      try {
        published = publish(current.message_id, scrubEnvelope(next), next.state_version);
      } catch (error) {
        rollbackPublishedTransitions(publishedTransitions);
        throw error;
      }
      if (!published.ok) {
        rollbackPublishedTransitions(publishedTransitions);
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${current.message_id} lost a CAS race.`, {
          conflict: true,
        });
      }
      publishedTransitions.push({ original: current, revision: published.revision });
      results.push(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    }
    return ids.length === 1 ? results[0] : results;
  }

  /**
   * Lease-fenced release / pre-forward abort.
   */
  function releaseClaim(messageIds, { at = undefined, error = undefined, leaseId = undefined } = {}) {
    const nowMs = at ?? clock();
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds];
    const explicitLease = leaseId !== undefined && leaseId !== null ? assetLeaseOrThrow(leaseId) : null;
    const validateReleaseCurrent = (current) => {
      if (current.state !== 'in_flight') {
        throw inboxError(
          'INBOX_INVALID_TRANSITION',
          `Cannot releaseClaim: record is ${current.state}, expected in_flight.`,
        );
      }
      if (explicitLease !== null) {
        if (current.lease_id !== explicitLease) {
          throw inboxError('INBOX_LEASE_MISMATCH', `releaseClaim for ${current.message_id} lease_id does not match.`);
        }
        const expiresAt = current.lease_expires_at;
        if (!(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > nowMs)) {
          throw inboxError('INBOX_LEASE_EXPIRED', `releaseClaim for ${current.message_id} lease has expired.`);
        }
      } else if (isRecalledRecord(current)) {
        throw inboxError(
          'INBOX_LEASE_REQUIRED',
          `releaseClaim for recalled record ${current.message_id} requires a lease_id.`,
        );
      }
    };
    const currents = ids.map((messageId) => readRecord(messageId));
    for (const current of currents) {
      validateReleaseCurrent(current);
    }
    const publishedTransitions = [];
    const results = [];
    for (const initial of currents) {
      for (let attempt = 0; attempt < RECALL_CAS_MAX_ATTEMPTS; attempt += 1) {
        let current;
        try {
          current = attempt === 0 ? initial : readRecord(initial.message_id);
          validateReleaseCurrent(current);
        } catch (validationError) {
          rollbackPublishedTransitions(publishedTransitions);
          throw validationError;
        }
        const recalled = isRecalledRecord(current);
        const next = {
          ...current,
          state: recalled ? 'recalled' : 'received',
          recalled_after_dispatch: recalled ? current.recalled_after_dispatch === true : false,
          lease_id: null,
          lease_expires_at: null,
          last_error: error === undefined || error === null ? `dispatch failed at ${nowMs}` : String(error),
          state_version: current.state_version + 1,
        };
        let published;
        try {
          published = publish(current.message_id, scrubEnvelope(next), next.state_version);
        } catch (publishError) {
          rollbackPublishedTransitions(publishedTransitions);
          throw publishError;
        }
        if (!published.ok) {
          if (attempt + 1 < RECALL_CAS_MAX_ATTEMPTS) continue;
          rollbackPublishedTransitions(publishedTransitions);
          throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${current.message_id} lost a CAS race.`, {
            conflict: true,
          });
        }
        publishedTransitions.push({ original: current, revision: published.revision });
        results.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
        break;
      }
    }
    return ids.length === 1 ? results[0] : results;
  }

  /** Lease expiry recovery: in_flight → received or, if recalled-annotated, recalled. */
  function reclaimExpiredLease({ at = undefined, records = undefined } = {}) {
    const nowMs = at ?? clock();
    const recovered = [];
    const source = Array.isArray(records) ? records : liveRecords();
    for (const parsed of source) {
      if (parsed.state !== 'in_flight') continue;
      if ((parsed.lease_expires_at ?? 0) > nowMs) continue;
      const recalled = isRecalledRecord(parsed);
      const next = {
        ...parsed,
        state: recalled ? 'recalled' : 'received',
        recalled_after_dispatch: recalled ? false : parsed.recalled_after_dispatch === true,
        lease_id: null,
        lease_expires_at: null,
        state_version: parsed.state_version + 1,
      };
      const published = publish(parsed.message_id, scrubEnvelope(next), next.state_version);
      if (published.ok) {
        recovered.push(
          withRecordDefaults({
            ...(published.entry ?? next),
            state_version: published.revision,
          }),
        );
      } else if (published.entry && isTerminalState(published.entry.state)) {
        selfHealStaleActiveFiles(published);
      }
    }
    return recovered;
  }

  /**
   * The ONE explicit ACK-timeout retry transition (P1-1): dispatched →
   * received. Recalled records are skipped (never resurrected).
   */
  function requeueUnacked(messageIds, { at: _at = undefined, skipTerminal = false } = {}) {
    const currents = [];
    for (const messageId of messageIds) {
      const { scan, record } = readHighestOrThrow(messageId);
      if (isTerminalState(record.state)) {
        selfHealTerminalScan(scan);
        if (isRecalledRecord(record) || skipTerminal) continue;
      } else if (isRecalledRecord(record)) {
        continue;
      }
      assertTransition(record.state, 'dispatched', 'requeueUnacked');
      currents.push(record);
    }
    if (currents.length === 0) return [];
    const sharedAppendOf = appendMerge ? storedAppendOfForGroup(currents) : null;
    const buckets = new Map();
    for (const record of currents) {
      const bucketKey = batchByRoot ? `${record.chat_id}\u0000${trimmedRootId(record)}` : record.chat_id;
      if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
      buckets.get(bucketKey).push(record.message_id);
    }
    const results = [];
    for (const current of currents) {
      const root = trimmedRootId(current);
      const bucketKey = batchByRoot ? `${current.chat_id}\u0000${root}` : current.chat_id;
      const members = (buckets.get(bucketKey) ?? []).sort(compareIds);
      const nextBatchId =
        batchByRoot && root !== ''
          ? deriveTopicBatchId(current.chat_id, root, members)
          : deriveBatchId(current.chat_id, members);
      const next = {
        ...current,
        state: 'received',
        dispatched_at: null,
        lease_id: null,
        lease_expires_at: null,
        batch_id: nextBatchId,
        append_of: sharedAppendOf,
        state_version: current.state_version + 1,
      };
      const published = publish(current.message_id, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        if (published.entry && isTerminalState(published.entry.state)) {
          selfHealStaleActiveFiles(published);
          if (skipTerminal) continue;
        }
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${current.message_id} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    }
    return messageIds.length === 1 && results.length === 1 ? results[0] : results;
  }

  function markDeadLetter(messageIds, { error = undefined, at = undefined, skipTerminal = false } = {}) {
    const nowMs = at ?? clock();
    const results = [];
    for (const messageId of messageIds) {
      const { scan, record: current } = readHighestOrThrow(messageId);
      if (isTerminalState(current.state)) {
        selfHealTerminalScan(scan);
        if (skipTerminal) continue;
      }
      if (!DEAD_LETTER_FROM.has(current.state)) {
        throw inboxError('INBOX_INVALID_TRANSITION', `Cannot markDeadLetter: record is ${current.state}.`);
      }
      const next = {
        ...current,
        state: 'dead_letter',
        dead_letter_at: nowMs,
        lease_id: null,
        lease_expires_at: null,
        last_error: error === undefined || error === null ? null : String(error),
        state_version: current.state_version + 1,
      };
      const published = publish(messageId, scrubEnvelope(next), next.state_version);
      if (!published.ok) {
        if (published.entry && isTerminalState(published.entry.state)) {
          selfHealStaleActiveFiles(published);
          if (skipTerminal) continue;
        }
        throw inboxError('INBOX_CAS_CONFLICT', `Inbox transition for ${messageId} lost a CAS race.`, {
          conflict: true,
        });
      }
      results.push(
        withRecordDefaults({
          ...(published.entry ?? next),
          state_version: published.revision,
        }),
      );
    }
    return messageIds.length === 1 && results.length === 1 ? results[0] : results;
  }

  return {
    enqueue,
    assertDispatchable,
    markDispatched,
    releaseClaim,
    reclaimExpiredLease,
    requeueUnacked,
    ack,
    ackClaimed,
    markRecalled,
    markDeadLetter,
  };
}
