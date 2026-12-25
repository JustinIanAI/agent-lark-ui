/**
 * Append-only JSONL decision audit log + pure read-side metrics aggregation.
 *
 * Stable public facade re-exporting the focused modules under `src/audit/`.
 */

export { computeDecisionMetrics } from './audit/metrics.mjs';
export { AUDIT_EVENT_KINDS, AUDIT_MAX_FILE_BYTES, AUDIT_SALT_FILE, AuditLogError } from './audit/policy.mjs';
export { reconcileFromStore, reconcileFromStoreAsync } from './audit/reconcile.mjs';
export { createAuditLog } from './audit/storage.mjs';
