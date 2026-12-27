/**
 * Tri-state execution receipts (`recordExecution`, `markApplied`,
 * `markFailed`, `recordExecutionPatch`) for `src/hitl-store/`.
 */

import { isoNow as nowIso } from '../internal/cas-fs.mjs';
import {
  EXECUTION_ID_RE,
  EXECUTION_OUTCOMES,
  REPORTED_BY_MAX_CHARS,
  SINGLE_LINE_CONTROL_RE,
  SUMMARY_MAX_CHARS,
  normalizeRecord,
  redactSensitiveText,
} from './policy.mjs';

export function createHitlReceipts(ctx, storage, maintenance) {
  const { mutateRequest } = storage;
  const { runWrite } = maintenance;

  function scrubFreeText(value, maxLength) {
    if (value === undefined || value === null) {
      return { ok: true, value: null };
    }
    if (typeof value !== 'string') return { ok: false };
    // Scrub BEFORE any length or control-character validation (F9).
    let text = redactSensitiveText(value);
    if (ctx.scrubber) {
      let candidate;
      try {
        candidate = ctx.scrubber(text);
      } catch {
        return { ok: false };
      }
      if (typeof candidate !== 'string') return { ok: false };
      text = candidate;
    }
    if (text.length > maxLength) return { ok: false };
    if (SINGLE_LINE_CONTROL_RE.test(text)) return { ok: false };
    const trimmed = text.trim();
    if (trimmed === '') return { ok: false };
    return { ok: true, value: trimmed };
  }

  function validateExecution(execution) {
    if (!execution || typeof execution !== 'object' || Array.isArray(execution)) {
      return { ok: false };
    }
    if (!EXECUTION_OUTCOMES.has(execution.outcome)) return { ok: false };
    const summary = scrubFreeText(execution.summary, SUMMARY_MAX_CHARS);
    if (!summary.ok) return { ok: false };
    const reportedBy = scrubFreeText(execution.reported_by, REPORTED_BY_MAX_CHARS);
    if (!reportedBy.ok) return { ok: false };
    let executionId = null;
    if (execution.execution_id !== undefined && execution.execution_id !== null) {
      if (typeof execution.execution_id !== 'string' || !EXECUTION_ID_RE.test(execution.execution_id)) {
        return { ok: false };
      }
      executionId = execution.execution_id;
    }
    return {
      ok: true,
      value: {
        outcome: execution.outcome,
        summary: summary.value,
        execution_id: executionId,
        reported_by: reportedBy.value,
      },
    };
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [execution]
   */
  function recordExecution(requestId, execution = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    const executionNow =
      execution && typeof execution === 'object' && !Array.isArray(execution) ? execution.now : undefined;
    return runWrite(executionNow, (opNow) =>
      mutateRequest(requestId, opNow, (state) => {
        if (!state.found) {
          return { result: { ok: false, reason: 'not_found', record: null } };
        }
        const current = state.record;
        const status = current.status;
        if (status === 'applied' || status === 'failed') {
          const existingId = current.execution?.execution_id ?? null;
          const raw = execution && typeof execution === 'object' && !Array.isArray(execution) ? execution : null;
          const rawOutcome = raw ? raw.outcome : undefined;
          const rawId = raw && raw.execution_id !== undefined && raw.execution_id !== null ? raw.execution_id : null;
          if (rawOutcome === 'applied' || rawOutcome === 'failed') {
            if (rawOutcome !== status) {
              return {
                result: {
                  ok: false,
                  reason: status === 'applied' ? 'already_applied' : 'already_failed',
                  record: normalizeRecord(current),
                },
              };
            }
            if (rawId === existingId) {
              return {
                result: {
                  ok: true,
                  idempotent: true,
                  already: true,
                  record: normalizeRecord(current),
                },
              };
            }
            return {
              result: {
                ok: false,
                reason: 'execution_conflict',
                record: normalizeRecord(current),
              },
            };
          }
          return {
            result: {
              ok: false,
              reason: status === 'applied' ? 'already_applied' : 'already_failed',
              record: normalizeRecord(current),
            },
          };
        }
        if (status === 'resolved') {
          const validated = validateExecution(execution);
          if (!validated.ok) {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          const { outcome, summary, execution_id, reported_by } = validated.value;
          const next = structuredClone(current);
          next.status = outcome;
          next.execution = {
            outcome,
            summary,
            execution_id,
            reported_by,
            reported_at: nowIso(opNow),
            card_patched_at: null,
            card_patch_error: null,
          };
          next.updated_at = nowIso(opNow);
          return {
            nextRecord: next,
            afterSuccess: (record) => ({
              ok: true,
              changed: true,
              record: normalizeRecord(record),
            }),
          };
        }
        return {
          result: {
            ok: false,
            reason: 'not_resolved',
            record: normalizeRecord(current),
          },
        };
      }),
    );
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  function markApplied(requestId, execution = {}, options = {}) {
    const exec = execution === undefined || execution === null ? {} : execution;
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    if (!exec || typeof exec !== 'object' || Array.isArray(exec)) {
      return recordExecution(requestId, { now: opts.now });
    }
    return recordExecution(requestId, {
      outcome: 'applied',
      summary: exec.summary,
      execution_id: exec.execution_id,
      reported_by: exec.reported_by,
      now: opts.now ?? exec.now,
    });
  }

  /**
   * @param {string} requestId
   * @param {any} [execution]
   * @param {Record<string, any>} [options]
   */
  function markFailed(requestId, execution = {}, options = {}) {
    const exec = execution === undefined || execution === null ? {} : execution;
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    if (!exec || typeof exec !== 'object' || Array.isArray(exec)) {
      return recordExecution(requestId, { now: opts.now });
    }
    return recordExecution(requestId, {
      outcome: 'failed',
      summary: exec.summary,
      execution_id: exec.execution_id,
      reported_by: exec.reported_by,
      now: opts.now ?? exec.now,
    });
  }

  /**
   * @param {string} requestId
   * @param {Record<string, any>} [patch]
   */
  function recordExecutionPatch(requestId, patch = {}) {
    if (typeof requestId !== 'string' || requestId === '') {
      return { ok: false, reason: 'not_found', record: null };
    }
    const nowValue = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch.now : undefined;
    return runWrite(nowValue, (opNow) =>
      mutateRequest(
        requestId,
        opNow,
        (state) => {
          if (!state.found) {
            return { result: { ok: false, reason: 'not_found', record: null } };
          }
          const current = state.record;
          if (current.status !== 'applied' && current.status !== 'failed') {
            return {
              result: {
                ok: false,
                reason: 'not_resolved',
                record: normalizeRecord(current),
              },
            };
          }
          if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          if (typeof patch.ok !== 'boolean') {
            return {
              result: {
                ok: false,
                reason: 'invalid_execution',
                record: normalizeRecord(current),
              },
            };
          }
          let patchError = null;
          if (patch.ok !== true) {
            if (patch.error === undefined || patch.error === null) {
              patchError = 'card patch failed';
            } else {
              const validatedError = scrubFreeText(patch.error, SUMMARY_MAX_CHARS);
              if (!validatedError.ok) {
                return {
                  result: {
                    ok: false,
                    reason: 'invalid_execution',
                    record: normalizeRecord(current),
                  },
                };
              }
              patchError = validatedError.value;
            }
          }
          const next = structuredClone(current);
          const existing =
            next.execution && typeof next.execution === 'object' && !Array.isArray(next.execution)
              ? next.execution
              : {
                  outcome: current.status,
                  summary: null,
                  execution_id: null,
                  reported_by: null,
                  reported_at: current.updated_at ?? nowIso(opNow),
                  card_patched_at: null,
                  card_patch_error: null,
                };
          existing.card_patched_at = patch.ok === true ? nowIso(opNow) : null;
          existing.card_patch_error = patch.ok === true ? null : patchError;
          next.execution = existing;
          next.updated_at = nowIso(opNow);
          return { nextRecord: next };
        },
        { retryOnConflict: true },
      ),
    );
  }

  return {
    recordExecution,
    markApplied,
    markFailed,
    recordExecutionPatch,
  };
}
