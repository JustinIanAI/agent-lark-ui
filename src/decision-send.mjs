/**
 * Outbound HITL decision domain services: send `agent_hitl_v1` DecisionRequest
 * cards, update decision lifecycle/execution state, and query decision status.
 *
 * Re-exports the extracted decision delivery and lifecycle services from
 * `./decision-delivery.mjs` so existing callers (`src/index.mjs`,
 * `src/decision-send-cli.mjs`, and tests) remain 100% backward compatible.
 */

export {
  DEFAULT_STORE_PATH,
  REQUEST_ID_RE,
  EXECUTION_ID_RE,
  SUMMARY_MAX_CHARS,
  REPORTED_BY_MAX_CHARS,
  CONTROL_CHAR_RE,
  UsageError,
  collectServiceSecrets,
  resolveDecisionAuditPath,
  resolveDecisionAuditStore,
  normalizeServicePatchError,
  validateDecisionExecutionInput,
  updateDecisionLifecycle,
  updateDecisionExecution,
  getDecisionStatus,
  sendDecisionRequest,
} from './decision-delivery.mjs';
