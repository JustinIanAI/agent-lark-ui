/**
 * Lock-free, immutable per-request revision store for `agent_hitl_v1`.
 *
 * Stable public compatibility facade re-exporting the focused modules under
 * `src/hitl-store/` and redaction helpers.
 */

export {
  COMPACTED_STATUS,
  COMPACT_AFTER_RECORDS,
  COMPACT_MIN_AGE_MS,
  DEFAULT_MAX_KNOWN_COMPACTED_HASHES,
  DEFAULT_PROCESSING_LEASE_MS,
  HITL_MAX_ENTRY_BYTES,
  HITL_MAX_LEGACY_FILE_BYTES,
  HitlStoreError,
  RESOLVED_COMPACT_MIN_AGE_MS,
  STORE_VERSION,
  VALID_DECISION_LIFECYCLE_STATUSES,
  isDecisionResolved,
} from './hitl-store/policy.mjs';
export { HitlRequestStore } from './hitl-store/store.mjs';
export { replaceConfiguredSecrets, scrubConfiguredSecrets } from './secret-scrub.mjs';
export { redactSensitiveText } from './security/redact.mjs';
