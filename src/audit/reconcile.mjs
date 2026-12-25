/**
 * Store-to-audit reconciliation helpers (sync and async).
 */

import { AuditLogError } from './policy.mjs';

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
  const hasListAsync = store && typeof store.listAsync === 'function';
  const hasListSync = store && typeof store.list === 'function';
  if (!hasListAsync && !hasListSync) {
    throw new AuditLogError('store must expose listAsync() or list().');
  }
  const hasRecordAsync = auditLog && typeof auditLog.recordAsync === 'function';
  const hasRecordSync = auditLog && typeof auditLog.record === 'function';
  if (!hasRecordAsync && !hasRecordSync) {
    throw new AuditLogError('auditLog must expose recordAsync() or record().');
  }
  const records = hasListAsync ? await store.listAsync() : store.list();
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
