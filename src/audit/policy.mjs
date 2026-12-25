/**
 * Shared audit constants and error types.
 */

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
