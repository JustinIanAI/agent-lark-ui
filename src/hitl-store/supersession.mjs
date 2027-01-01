/**
 * Subject-generation registration and supersession (`register`,
 * `registerAndSupersede`, and older-generation invalidation) for
 * `src/hitl-store/`.
 */

import path from 'node:path';
import { isoMs, isoNow as nowIso } from '../internal/cas-fs.mjs';
import { sha256Hex } from '../internal/utils.mjs';
import {
  ACTIVE_SUBDIR,
  HitlStoreError,
  buildInitialRecord,
  cleanSingleLine,
  isStaleProcessingRecord,
  normalizeRecord,
  prepareUnboundBindRecord,
} from './policy.mjs';

export function createHitlSupersession(ctx, storage, generations, maintenance) {
  const {
    readdirSafe,
    readMemoryState,
    readActiveCandidateState,
    readState,
    readAllActiveStates,
    indexMemoryMessage,
    publishRevision,
    mutateRequest,
    finalRecord,
  } = storage;
  const {
    parseSubjectGenerationFile,
    listSubjectGenerationEntries,
    allocateSubjectGeneration,
    computeBoundGmax,
    afterWrite,
  } = generations;
  const { runWrite } = maintenance;

  function register(request, meta = {}, options = {}) {
    const requestId = request?.request_id;
    if (typeof requestId !== 'string' || requestId === '') {
      throw new HitlStoreError('register requires a request with a request_id.');
    }
    const createdAt = meta.created_at ? nowIso(meta.created_at) : nowIso(ctx.now());
    return runWrite(options?.now, (opNow) => {
      const result = mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          const record = buildInitialRecord(request, meta, requestId, createdAt);
          return {
            nextRecord: record,
            afterSuccess: (next) => ({
              ok: true,
              created: true,
              record: structuredClone(next),
            }),
          };
        }
        return {
          result: {
            ok: true,
            created: false,
            record: normalizeRecord(state.record),
          },
        };
      });
      if (result.created === undefined) result.created = false;
      return result;
    });
  }

  function invalidateOlderGenerations(subject, gmax, excludeRequestId, supersededBy, reason, atIso) {
    if (!Number.isInteger(gmax) || gmax <= 0) return [];
    const subjectHash = sha256Hex(subject);
    const allocatedByRequest = new Map();
    const candidateIds = new Set();
    const dirNames = readdirSafe(ctx.storeDirPath) ?? [];
    const subjectEntries = listSubjectGenerationEntries(subjectHash, dirNames);
    for (const entry of subjectEntries) {
      const envelope = parseSubjectGenerationFile(entry.file);
      if (!envelope) continue;
      if (envelope.subject_id !== subject) continue;
      candidateIds.add(envelope.request_id);
      if (envelope.generation >= gmax) {
        const existing = allocatedByRequest.get(envelope.request_id) ?? 0;
        if (envelope.generation > existing) {
          allocatedByRequest.set(envelope.request_id, envelope.generation);
        }
      }
    }
    const otherCandidateIds = [...candidateIds]
      .filter((id) => id !== excludeRequestId)
      .sort((left, right) => left.localeCompare(right));
    const useTargetedCandidates = subjectEntries.length > 0 && (gmax > 1 || otherCandidateIds.length > 0);
    let ordered;
    if (useTargetedCandidates) {
      const activeShardNames =
        otherCandidateIds.length > 4 ? new Set(readdirSafe(path.join(ctx.storeDirPath, ACTIVE_SUBDIR)) ?? []) : null;
      ordered = otherCandidateIds.map(
        (id) => /** @type {[string, any]} */ ([id, readActiveCandidateState(id, dirNames, activeShardNames)]),
      );
    } else {
      ordered = [...readAllActiveStates(dirNames).entries()].sort(([left], [right]) => left.localeCompare(right));
    }
    const invalidated = [];
    for (const [id, initialState] of ordered) {
      if (id === excludeRequestId) continue;
      let state = initialState;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!state?.found || state.compacted) break;
        const record = state.record;
        if (id === excludeRequestId || record.request_id === excludeRequestId) break;
        const recordSubject = record.subject_id ?? record.request?.subject_id;
        if (recordSubject !== subject) break;
        if (record.status !== 'pending' && record.status !== 'processing') break;
        if (record.status === 'processing' && !isStaleProcessingRecord(record, atIso, ctx.processingLeaseMs)) {
          break;
        }
        const bound = Number.isInteger(record.subject_generation) ? record.subject_generation : null;
        if (bound === null && (allocatedByRequest.get(id) ?? allocatedByRequest.get(record.request_id) ?? 0) >= gmax) {
          break;
        }
        const boundOrZero = bound ?? 0;
        if (boundOrZero >= gmax) break;
        const next = structuredClone(record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = atIso;
        next.invalidated_reason = reason;
        next.superseded_by = supersededBy;
        next.updated_at = atIso;
        const pub = publishRevision(id, state.revision + 1, next, isoMs(atIso, Date.now()));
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
    return invalidated;
  }

  function memoryInvalidateOlder(subject, gmax, excludeRequestId, supersededBy, reason, atIso) {
    const invalidated = [];
    const ids = [...ctx.memory.keys()].sort((a, b) => a.localeCompare(b));
    for (const id of ids) {
      if (id === excludeRequestId) continue;
      const state = readMemoryState(id);
      if (!state.found || state.compacted) continue;
      const record = state.record;
      if (record.request_id === excludeRequestId) continue;
      const recordSubject = record.subject_id ?? record.request?.subject_id;
      if (recordSubject !== subject) continue;
      if (record.status !== 'pending' && record.status !== 'processing') continue;
      if (record.status === 'processing' && !isStaleProcessingRecord(record, atIso, ctx.processingLeaseMs)) {
        continue;
      }
      const bound = Number.isInteger(record.subject_generation) ? record.subject_generation : null;
      if (bound === null) {
        const allocations = ctx.memoryAllocations.get(subject);
        const allocated = allocations?.get(id) ?? 0;
        if (allocated >= gmax) continue;
      }
      const boundOrZero = bound ?? 0;
      if (boundOrZero >= gmax) continue;
      const next = structuredClone(record);
      next.status = 'invalidated';
      next.processing = null;
      next.invalidated_at = atIso;
      next.invalidated_reason = reason;
      next.superseded_by = supersededBy;
      next.updated_at = atIso;
      ctx.memory.set(id, { revision: state.revision + 1, record: next });
      invalidated.push({
        request_id: id,
        message_id: record.message_id ?? null,
        chat_id: record.chat_id ?? null,
        request: structuredClone(record.request),
        record: structuredClone(next),
      });
    }
    return invalidated;
  }

  function registerAndSupersedeMemory({ requestId, request, meta, subject, createdAt, atIso, reasonValue }) {
    let state = readMemoryState(requestId);
    let created = false;
    if (state.compacted) {
      return { ok: false, reason: 'compacted', created: false, record: null, superseded: [] };
    }
    if (state.found) {
      if (Number.isInteger(state.record.subject_generation)) {
        const G = state.record.subject_generation;
        const superseded = memoryInvalidateOlder(subject, G, requestId, state.record.request_id, reasonValue, atIso);
        return {
          ok: true,
          created: false,
          record: structuredClone(state.record),
          superseded,
        };
      }
      const status = state.record.status;
      if (status !== 'pending' && status !== 'processing' && status !== 'invalidated') {
        return { ok: true, created: false, record: structuredClone(state.record), superseded: [] };
      }
    } else {
      const initial = buildInitialRecord(request, meta, requestId, createdAt, {
        subject_id: subject,
        subject_generation: null,
      });
      ctx.memory.set(requestId, { revision: 1, record: structuredClone(initial) });
      indexMemoryMessage(initial);
      state = readMemoryState(requestId);
      created = true;
    }
    const previous = ctx.memoryGeneration.get(subject) ?? 0;
    const G = previous + 1;
    ctx.memoryGeneration.set(subject, G);
    let allocations = ctx.memoryAllocations.get(subject);
    if (!allocations) {
      allocations = new Map();
      ctx.memoryAllocations.set(subject, allocations);
    }
    if (G > (allocations.get(requestId) ?? 0)) allocations.set(requestId, G);
    const bound = prepareUnboundBindRecord(state.record);
    bound.subject_generation = G;
    bound.updated_at = atIso;
    ctx.memory.set(requestId, { revision: state.revision + 1, record: bound });
    let gmax = 0;
    let gmaxRequestId = null;
    for (const [id] of ctx.memory.entries()) {
      const candidate = readMemoryState(id);
      if (!candidate.found || candidate.compacted) continue;
      if (!Number.isInteger(candidate.record.subject_generation)) continue;
      const candidateSubject = candidate.record.subject_id ?? candidate.record.request?.subject_id;
      if (candidateSubject !== subject) continue;
      if (candidate.record.subject_generation > gmax) {
        gmax = candidate.record.subject_generation;
        gmaxRequestId = candidate.record.request_id;
      }
    }
    let finalRec = bound;
    if (gmax > G) {
      const current = readMemoryState(requestId);
      if (
        current.found &&
        (current.record.status === 'pending' ||
          (current.record.status === 'processing' &&
            isStaleProcessingRecord(current.record, atIso, ctx.processingLeaseMs)))
      ) {
        const next = structuredClone(current.record);
        next.status = 'invalidated';
        next.processing = null;
        next.invalidated_at = atIso;
        next.invalidated_reason = reasonValue;
        next.superseded_by = gmaxRequestId;
        next.updated_at = atIso;
        ctx.memory.set(requestId, {
          revision: current.revision + 1,
          record: next,
        });
        finalRec = next;
      }
    }
    const threshold = gmax > 0 ? gmax : G;
    const superseded = memoryInvalidateOlder(
      subject,
      threshold,
      requestId,
      gmaxRequestId ?? requestId,
      reasonValue,
      atIso,
    );
    const latest = readMemoryState(requestId);
    return {
      ok: true,
      created,
      record: latest.found ? structuredClone(latest.record) : structuredClone(finalRec),
      superseded,
    };
  }

  function registerAndSupersedeDisk({
    requestId,
    request,
    meta,
    subject,
    revision,
    createdAt,
    atIso,
    opNow,
    reasonValue,
  }) {
    let created = false;
    let currentState;
    const initial = buildInitialRecord(request, meta, requestId, createdAt, {
      subject_id: subject,
      subject_generation: null,
    });
    const stampMs = isoMs(opNow, Date.now());
    const pub1 = publishRevision(requestId, 1, initial, stampMs);
    if (pub1.ok) {
      created = true;
      currentState = {
        found: true,
        compacted: false,
        revision: 1,
        record: initial,
        revisionSet: [1],
      };
    } else if (pub1.conflict) {
      const st = readState(requestId);
      if (st.compacted) {
        afterWrite(opNow);
        return { ok: false, reason: 'compacted', created: false, record: null, superseded: [] };
      }
      if (!st.found) {
        return { ok: false, reason: 'conflict', created: false, record: null, superseded: [] };
      }
      if (Number.isInteger(st.record.subject_generation)) {
        const GExisting = st.record.subject_generation;
        const superseded = invalidateOlderGenerations(
          subject,
          GExisting,
          requestId,
          st.record.request_id,
          reasonValue,
          atIso,
        );
        afterWrite(opNow);
        return {
          ok: true,
          created: false,
          record: finalRecord(requestId, st.record),
          superseded,
        };
      }
      if (st.record.subject_generation === null || st.record.subject_generation === undefined) {
        const status = st.record.status;
        if (status !== 'pending' && status !== 'processing' && status !== 'invalidated') {
          return {
            ok: true,
            created: false,
            record: normalizeRecord(st.record),
            superseded: [],
          };
        }
        currentState = st;
      } else {
        return {
          ok: false,
          reason: 'conflict',
          created: false,
          record: normalizeRecord(st.record),
          superseded: [],
        };
      }
    } else {
      return {
        ok: false,
        reason: pub1.reason ?? 'revision_conflict',
        created: false,
        record: null,
        superseded: [],
      };
    }

    const generation = allocateSubjectGeneration(subject, requestId, revision, atIso);
    let bindRecord = currentState.record;
    let bindRevision = currentState.revision;
    let chosenGeneration = null;
    let boundRecord = null;
    let adoptedExisting = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = prepareUnboundBindRecord(bindRecord);
      next.subject_generation = generation;
      next.updated_at = atIso;
      const pubBind = publishRevision(requestId, bindRevision + 1, next, stampMs);
      if (pubBind.ok) {
        chosenGeneration = generation;
        boundRecord = next;
        break;
      }
      if (pubBind.dominated) {
        afterWrite(opNow);
        return {
          ok: false,
          reason: pubBind.reason ?? 'revision_conflict',
          created,
          record: null,
          superseded: [],
        };
      }
      const st = readState(requestId);
      if (st.compacted) {
        afterWrite(opNow);
        return { ok: false, reason: 'compacted', created, record: null, superseded: [] };
      }
      if (!st.found) {
        return { ok: false, reason: 'conflict', created, record: null, superseded: [] };
      }
      if (Number.isInteger(st.record.subject_generation)) {
        chosenGeneration = st.record.subject_generation;
        boundRecord = st.record;
        adoptedExisting = true;
        break;
      }
      const rereadStatus = st.record.status;
      if (rereadStatus !== 'pending' && rereadStatus !== 'processing' && rereadStatus !== 'invalidated') {
        return {
          ok: true,
          created,
          record: normalizeRecord(st.record),
          superseded: [],
        };
      }
      bindRecord = st.record;
      bindRevision = st.revision;
    }
    if (chosenGeneration === null) {
      const st = readState(requestId);
      return {
        ok: false,
        reason: 'conflict',
        created,
        record: st.found && !st.compacted ? normalizeRecord(st.record) : null,
        superseded: [],
      };
    }
    if (adoptedExisting) {
      const superseded = invalidateOlderGenerations(
        subject,
        chosenGeneration,
        requestId,
        boundRecord.request_id,
        reasonValue,
        atIso,
      );
      afterWrite(opNow);
      return {
        ok: true,
        created,
        record: finalRecord(requestId, boundRecord),
        superseded,
      };
    }

    const gmaxInfo = computeBoundGmax(subject);
    const Gmax = gmaxInfo.generation;
    const gmaxRequestId = gmaxInfo.requestId;
    if (Gmax > chosenGeneration) {
      const selfState = readState(requestId);
      if (
        selfState.found &&
        !selfState.compacted &&
        (selfState.record.status === 'pending' ||
          (selfState.record.status === 'processing' &&
            isStaleProcessingRecord(selfState.record, atIso, ctx.processingLeaseMs)))
      ) {
        const nextSelf = structuredClone(selfState.record);
        nextSelf.status = 'invalidated';
        nextSelf.processing = null;
        nextSelf.invalidated_at = atIso;
        nextSelf.invalidated_reason = reasonValue;
        nextSelf.superseded_by = gmaxRequestId;
        nextSelf.updated_at = atIso;
        const pubSelf = publishRevision(requestId, selfState.revision + 1, nextSelf, stampMs);
        if (pubSelf.ok) {
          boundRecord = nextSelf;
        } else {
          const reread = readState(requestId);
          if (reread.found && !reread.compacted) {
            boundRecord = reread.record;
          }
        }
      }
    }
    const threshold = Gmax > 0 ? Gmax : chosenGeneration;
    const superseded = invalidateOlderGenerations(
      subject,
      threshold,
      requestId,
      gmaxRequestId ?? requestId,
      reasonValue,
      atIso,
    );
    afterWrite(opNow, { subjectHash: sha256Hex(subject) });
    return {
      ok: true,
      created,
      record: finalRecord(requestId, boundRecord),
      superseded,
    };
  }

  function registerAndSupersede(request, meta = {}, options = {}) {
    const { now, reason } = options ?? {};
    const requestId = request?.request_id;
    if (typeof requestId !== 'string' || requestId === '') {
      throw new HitlStoreError('register requires a request with a request_id.');
    }
    const createdAt = meta.created_at ? nowIso(meta.created_at) : nowIso(ctx.now());
    const reasonValue = cleanSingleLine(reason, 'reason', '对象版本已更新');
    const subject = cleanSingleLine(request.subject_id, 'subject_id');
    const revision = cleanSingleLine(request.subject_revision, 'subject_revision');
    const atIso = nowIso(now ?? createdAt);
    return runWrite(now, (opNow) => {
      if (subject === null || revision === null) {
        const result = mutateRequest(requestId, opNow, (state) => {
          if (!state.found) {
            const record = buildInitialRecord(request, meta, requestId, createdAt);
            return {
              nextRecord: record,
              afterSuccess: (next) => ({
                ok: true,
                created: true,
                record: structuredClone(next),
              }),
            };
          }
          return {
            result: {
              ok: true,
              created: false,
              record: normalizeRecord(state.record),
            },
          };
        });
        return {
          ok: result.ok,
          ...(result.reason ? { reason: result.reason } : {}),
          created: result.created === true,
          record: result.record ?? null,
          superseded: [],
        };
      }
      if (!ctx.filePath) {
        return registerAndSupersedeMemory({
          requestId,
          request,
          meta,
          subject,
          createdAt,
          atIso,
          reasonValue,
        });
      }
      return registerAndSupersedeDisk({
        requestId,
        request,
        meta,
        subject,
        revision,
        createdAt,
        atIso,
        opNow,
        reasonValue,
      });
    });
  }

  return {
    register,
    registerAndSupersede,
  };
}
