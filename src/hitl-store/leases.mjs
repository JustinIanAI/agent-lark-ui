/**
 * Decision processing leases and terminal transitions (`resolve`,
 * `beginProcessing`, `commitResolved`, `reconcileDelivered`, `rollbackPending`,
 * `reclaimStaleProcessing`, `invalidate`, `cancel`, `invalidateSuperseded`,
 * `markExpired`) for `src/hitl-store/`.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isoMs, isoNow as nowIso } from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  ACTIVE_SUBDIR,
  cleanSingleLine,
  isExpiredRecord,
  isStaleProcessingRecord,
  leaseIdFrom,
  leaseMatches,
  normalizeRecord,
  terminalGuard,
  validateLeaseMs,
} from './policy.mjs';

export function createHitlLeases(ctx, storage, generations, maintenance) {
  const { readdirSafe, readActiveCandidateState, readState, readAllActiveStates, publishRevision, mutateRequest } =
    storage;
  const { listSubjectGenerationEntries, parseSubjectGenerationFile, afterWrite } = generations;
  const { runWrite } = maintenance;

  function resolve(requestId, resolution, now = ctx.now()) {
    return runWrite(now, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('resolve', state.record);
        if (terminal) return { result: terminal };
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (isExpiredRecord(state.record, opNow)) {
          const next = structuredClone(state.record);
          next.status = 'expired';
          next.processing = null;
          next.expired_reason = 'expires_at passed before resolution';
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: false,
              reason: 'expired',
              record: structuredClone(record),
            }),
          };
        }
        const next = structuredClone(state.record);
        next.status = 'resolved';
        next.resolution = resolution ?? null;
        next.processing = null;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  function reclaimStaleProcessing(now = ctx.now(), { leaseMs = undefined, requestId = undefined } = {}) {
    const explicitLease = leaseMs === undefined ? undefined : validateLeaseMs(leaseMs);
    return runWrite(now, (opNow) => {
      const at = nowIso(opNow);
      const tryReclaim = (id, state) => {
        if (!state?.found || state.compacted) return false;
        if (state.record.status !== 'processing') return false;
        const isStale =
          explicitLease === undefined
            ? isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
            : isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs, explicitLease);
        if (!isStale) return false;
        const next = structuredClone(state.record);
        next.status = 'pending';
        next.processing = null;
        next.last_recovered_at = at;
        next.updated_at = at;
        const pub = publishRevision(id, state.revision + 1, next, isoMs(opNow, Date.now()));
        return pub.ok;
      };
      if (requestId !== undefined && requestId !== null) {
        if (typeof requestId !== 'string' || requestId === '') return [];
        const state = readState(requestId);
        const recovered = tryReclaim(requestId, state) ? [requestId] : [];
        if (recovered.length > 0) afterWrite(opNow);
        return recovered;
      }
      const active = readAllActiveStates();
      const ids = [...active.keys()].sort((a, b) => a.localeCompare(b));
      const recovered = [];
      for (const id of ids) {
        if (tryReclaim(id, active.get(id))) {
          recovered.push(id);
        }
      }
      if (recovered.length > 0) afterWrite(opNow);
      return recovered;
    });
  }

  function invalidate(
    requestId,
    { reason = undefined, superseded_by: supersededBy = undefined, now = undefined } = {},
  ) {
    return runWrite(now, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('invalidate', state.record);
        if (terminal) return { result: terminal };
        const reasonValue = cleanSingleLine(reason, 'reason');
        const supersededByValue = cleanSingleLine(supersededBy, 'superseded_by');
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = nowIso(opNow);
        next.invalidated_reason = reasonValue;
        next.superseded_by = supersededByValue;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  function cancel(requestId, { reason = undefined, now = undefined } = {}) {
    return runWrite(now, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('cancel', state.record);
        if (terminal) return { result: terminal };
        const reasonValue = cleanSingleLine(reason, 'reason');
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'cancelled';
        next.processing = null;
        next.cancelled_at = nowIso(opNow);
        next.cancelled_reason = reasonValue;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  function invalidateSuperseded(
    subjectId,
    currentRevision,
    { superseded_by: supersededBy = undefined, reason = undefined, now = undefined } = {},
  ) {
    return runWrite(now, (opNow) => {
      const reasonValue = cleanSingleLine(reason, 'reason', 'superseded');
      const supersededByValue = cleanSingleLine(supersededBy, 'superseded_by');
      if (typeof subjectId !== 'string' || subjectId.trim() === '') return [];
      if (typeof currentRevision !== 'string' || currentRevision.trim() === '') return [];
      const subject = subjectId.trim();
      const revision = currentRevision.trim();
      const at = now ?? ctx.now();
      const atIso = nowIso(at);
      let ordered;
      if (ctx.filePath) {
        const dirNames = readdirSafe(ctx.storeDirPath) ?? [];
        const subjectEntries = listSubjectGenerationEntries(sha256Hex(subject), dirNames);
        const candidateIds = new Set();
        for (const entry of subjectEntries) {
          const envelope = parseSubjectGenerationFile(entry.file);
          if (!envelope || envelope.subject_id !== subject) continue;
          candidateIds.add(envelope.request_id);
        }
        if (candidateIds.size > 0) {
          const sortedIds = [...candidateIds].sort((left, right) => left.localeCompare(right));
          const activeShardNames =
            sortedIds.length > 4 ? new Set(readdirSafe(path.join(ctx.storeDirPath, ACTIVE_SUBDIR)) ?? []) : null;
          ordered = [];
          for (const id of sortedIds) {
            if (supersededByValue && id === supersededByValue) continue;
            const state = readActiveCandidateState(id, dirNames, activeShardNames);
            if (state.found && !state.compacted) {
              ordered.push([id, state]);
            }
          }
        } else {
          const active = readAllActiveStates(dirNames);
          ordered = [...active.entries()].sort(([left], [right]) => left.localeCompare(right));
        }
      } else {
        const active = readAllActiveStates();
        ordered = [...active.entries()].sort(([left], [right]) => left.localeCompare(right));
      }
      const invalidated = [];
      for (const [id, initialState] of ordered) {
        if (supersededByValue && id === supersededByValue) continue;
        let state = initialState;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (!state?.found || state.compacted) break;
          const record = state.record;
          if (supersededByValue && record.request_id === supersededByValue) break;
          if (record.request?.subject_id !== subject) break;
          const recordRevision =
            typeof record.request?.subject_revision === 'string' ? record.request.subject_revision.trim() : null;
          if (recordRevision === revision) break;
          if (record.status !== 'pending' && record.status !== 'processing') break;
          if (record.status === 'processing' && !isStaleProcessingRecord(record, at, ctx.processingLeaseMs)) {
            break;
          }
          const next = structuredClone(record);
          next.status = 'invalidated';
          next.processing = null;
          next.invalidated_at = atIso;
          next.invalidated_reason = reasonValue;
          next.superseded_by = supersededByValue ?? null;
          next.updated_at = atIso;
          const pub = publishRevision(id, state.revision + 1, next, isoMs(at, Date.now()));
          if (pub.ok) {
            invalidated.push({
              request_id: id,
              message_id: record.message_id ?? null,
              chat_id: record.chat_id ?? null,
              request: structuredClone(record.request),
              record: structuredClone(next),
            });
            break;
          }
          if (pub.dominated) break;
          state = readState(id);
        }
      }
      if (invalidated.length > 0) afterWrite(opNow);
      return invalidated;
    });
  }

  function beginProcessing(requestId, processing = {}, now = ctx.now()) {
    return runWrite(now, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('beginProcessing', state.record);
        if (terminal) return { result: terminal };
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'already_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (state.record.status === 'expired' || isExpiredRecord(state.record, opNow)) {
          const next = structuredClone(state.record);
          next.status = 'expired';
          next.processing = null;
          next.expired_reason = 'expires_at passed before processing';
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: false,
              reason: 'expired',
              record: structuredClone(record),
            }),
          };
        }
        const startedAt = processing.started_at ? nowIso(processing.started_at) : nowIso(opNow);
        const startedAtMs = isoMs(startedAt, isoMs(opNow, Date.now()));
        const leaseExpiresAt = new Date(startedAtMs + ctx.processingLeaseMs).toISOString();
        const next = structuredClone(state.record);
        next.status = 'processing';
        next.processing = {
          lease_id: randomUUID(),
          operator_id: processing.operator_id ?? null,
          event_id: processing.event_id ?? null,
          choice_id: processing.choice_id ?? null,
          choice_label: processing.choice_label ?? null,
          input_text: processing.input_text ?? '',
          started_at: startedAt,
          lease_expires_at: leaseExpiresAt,
        };
        next.last_error = null;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  /**
   * @param {string} requestId
   * @param {any} resolution
   * @param {Record<string, any> | string} [options]
   */
  function commitResolved(requestId, resolution, options = {}) {
    const expectedLeaseId = leaseIdFrom(options);
    const optionNow = options && typeof options === 'object' ? options.now : undefined;
    return runWrite(optionNow, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('commitResolved', state.record);
        if (terminal) return { result: terminal };
        if (state.record.status !== 'processing') {
          return {
            result: {
              ok: false,
              reason: 'not_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (!leaseMatches(state.record, expectedLeaseId)) {
          return {
            result: {
              ok: false,
              reason: 'lease_mismatch',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'resolved';
        next.resolution = resolution ?? null;
        next.processing = null;
        next.updated_at = nowIso(optionNow ?? opNow);
        return { nextRecord: next };
      }),
    );
  }

  /**
   * Atomically reconcile a decision whose upstream webhook was already
   * delivered (HTTP 2xx) before `expires_at`. Transitions `pending` or stale
   * `processing` records directly to `resolved` without evaluating
   * `isExpiredRecord` against the live clock.
   *
   * @param {string} requestId
   * @param {any} resolution
   * @param {Record<string, any>} [options]
   */
  function reconcileDelivered(requestId, resolution, options = {}) {
    const optionNow = options && typeof options === 'object' ? options.now : undefined;
    return runWrite(optionNow, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('reconcileDelivered', state.record);
        if (terminal) return { result: terminal };
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'already_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'resolved';
        next.resolution = resolution ?? null;
        next.processing = null;
        next.updated_at = nowIso(optionNow ?? opNow);
        return { nextRecord: next };
      }),
    );
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any> | string} [options]
   * @param {Record<string, any> | string} [extra]
   */
  function rollbackPending(requestId, options = {}, extra = {}) {
    let reason = null;
    let expectedLeaseId;
    let optionNow;
    if (typeof options === 'string') {
      expectedLeaseId = options;
      const extraObj = extra && typeof extra === 'object' ? extra : {};
      reason = extraObj.reason ?? null;
      optionNow = extraObj.now;
    } else {
      const normalized = options ?? {};
      reason = normalized.reason ?? null;
      optionNow = normalized.now;
      if (Object.hasOwn(normalized, 'lease_id')) {
        expectedLeaseId = normalized.lease_id;
      } else if (typeof extra === 'string') {
        expectedLeaseId = extra;
      } else if (extra && typeof extra === 'object' && Object.hasOwn(extra, 'lease_id')) {
        expectedLeaseId = extra.lease_id;
      }
    }
    return runWrite(optionNow, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('rollbackPending', state.record);
        if (terminal) return { result: terminal };
        if (state.record.status !== 'processing') {
          return {
            result: {
              ok: false,
              reason: 'not_processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        if (!leaseMatches(state.record, expectedLeaseId)) {
          return {
            result: {
              ok: false,
              reason: 'lease_mismatch',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'pending';
        next.processing = null;
        next.last_error = reason;
        next.updated_at = nowIso(optionNow ?? opNow);
        return { nextRecord: next };
      }),
    );
  }

  function markExpired(requestId, reason = 'expired', now = ctx.now()) {
    return runWrite(now, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const terminal = terminalGuard('markExpired', state.record);
        if (terminal) return { result: terminal };
        if (
          state.record.status === 'processing' &&
          !isStaleProcessingRecord(state.record, opNow, ctx.processingLeaseMs)
        ) {
          return {
            result: {
              ok: false,
              reason: 'processing',
              record: normalizeRecord(state.record),
            },
          };
        }
        const next = structuredClone(state.record);
        next.status = 'expired';
        next.processing = null;
        next.expired_reason = reason;
        next.updated_at = nowIso(opNow);
        return { nextRecord: next };
      }),
    );
  }

  return {
    resolve,
    reclaimStaleProcessing,
    invalidate,
    cancel,
    invalidateSuperseded,
    beginProcessing,
    commitResolved,
    reconcileDelivered,
    rollbackPending,
    markExpired,
  };
}
