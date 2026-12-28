/**
 * Tri-state execution receipts (`resolved -> applied | failed`) for `agent_hitl_v1`.
 */

import { renderAppliedDecisionCard, renderFailedDecisionCard } from '../hitl-card.mjs';
import { REQUEST_ID_RE } from '../hitl-protocol.mjs';
import { HitlRequestStore } from '../hitl-store.mjs';
import { UsageError } from '../internal/errors.mjs';
import { SAFE_ID_RE } from '../internal/identifiers.mjs';
import { scrubConfiguredSecrets as scrubSecrets } from '../secret-scrub.mjs';
import { redactSensitiveText } from '../security/redact.mjs';
import {
  CONTROL_CHAR_RE,
  normalizeServicePatchError,
  patchDecisionCard,
  patchDecisionCardViaChannel,
} from './shared.mjs';

export const EXECUTION_ID_RE = SAFE_ID_RE;
export const SUMMARY_MAX_CHARS = 500;
export const REPORTED_BY_MAX_CHARS = 128;

function scrubServiceFreeText(value, secrets, maxLength) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') return { ok: false };
  let text = scrubSecrets(value, secrets);
  text = redactSensitiveText(text);
  if (text.length > maxLength) return { ok: false };
  if (CONTROL_CHAR_RE.test(text)) return { ok: false };
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false };
  return { ok: true, value: trimmed };
}

export function validateDecisionExecutionInput(
  { summary = undefined, executionId = undefined, reportedBy = undefined } = {},
  secrets = [],
) {
  const scrubbedSummary = scrubServiceFreeText(summary, secrets, SUMMARY_MAX_CHARS);
  if (!scrubbedSummary.ok) {
    return {
      ok: false,
      error: `summary must be a non-blank string of at most ${SUMMARY_MAX_CHARS} characters without control characters after redaction.`,
    };
  }
  const scrubbedReportedBy = scrubServiceFreeText(reportedBy, secrets, REPORTED_BY_MAX_CHARS);
  if (!scrubbedReportedBy.ok) {
    return {
      ok: false,
      error: `reported_by must be a non-blank string of at most ${REPORTED_BY_MAX_CHARS} characters without control characters after redaction.`,
    };
  }
  let normalizedExecutionId = null;
  if (executionId !== undefined && executionId !== null) {
    if (typeof executionId !== 'string' || !EXECUTION_ID_RE.test(executionId)) {
      return {
        ok: false,
        error: 'execution_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.',
      };
    }
    normalizedExecutionId = executionId;
  }
  return {
    ok: true,
    summary: scrubbedSummary.value,
    execution_id: normalizedExecutionId,
    reported_by: scrubbedReportedBy.value,
  };
}

function executionReasonCode(reason) {
  switch (reason) {
    case 'not_found':
      return 'NOT_FOUND';
    case 'compacted':
      return 'NOT_FOUND';
    case 'not_resolved':
      return 'NOT_RESOLVED';
    case 'already_applied':
      return 'ALREADY_APPLIED';
    case 'already_failed':
      return 'ALREADY_FAILED';
    case 'execution_conflict':
      return 'EXECUTION_CONFLICT';
    case 'invalid_execution':
      return 'INVALID_ARGUMENTS';
    default:
      return 'STORE_ERROR';
  }
}

function executionConflictResult({ code, action, requestId, status = null, message }) {
  return {
    ok: false,
    code,
    action,
    request_id: requestId,
    status,
    message,
  };
}

function renderExecutionReceiptCard(record, execution, options = undefined) {
  const info = {
    ...execution,
    choice_label: record?.resolution?.choice_label ?? null,
    at: execution?.reported_at ?? null,
  };
  return record.status === 'failed'
    ? renderFailedDecisionCard(record.request, info, options)
    : renderAppliedDecisionCard(record.request, info, options);
}

/**
 * Record a tri-state execution receipt (resolved -> applied | failed) and
 * best-effort patch the Feishu card to the locked receipt card.
 *
 * @param {object} params
 */
export async function updateDecisionExecution({
  client = null,
  channel = null,
  storePath = undefined,
  requestId = undefined,
  action = undefined,
  summary = undefined,
  executionId = undefined,
  reportedBy = undefined,
  execution_id = undefined,
  reported_by = undefined,
  dryRun = false,
  now = () => new Date().toISOString(),
  secrets = [],
  patchUnavailableError = null,
  auditStore = null,
  validateApproverId = undefined,
} = {}) {
  if (action !== 'apply' && action !== 'fail') {
    throw new UsageError('action must be "apply" or "fail".');
  }
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    throw new UsageError('request_id must be 1-128 chars of [A-Za-z0-9._:-] starting alphanumeric.');
  }
  const resolvedExecutionId = executionId !== undefined ? executionId : execution_id;
  const resolvedReportedBy = reportedBy !== undefined ? reportedBy : reported_by;
  const validated = validateDecisionExecutionInput(
    {
      summary,
      executionId: resolvedExecutionId,
      reportedBy: resolvedReportedBy,
    },
    secrets,
  );
  if (!validated.ok) throw new UsageError(validated.error);

  const resolvedValidateApproverId =
    typeof validateApproverId === 'function'
      ? validateApproverId
      : typeof channel?.validateApproverId === 'function'
        ? channel.validateApproverId
        : undefined;
  const cardRenderOptions = resolvedValidateApproverId ? { validateApproverId: resolvedValidateApproverId } : undefined;
  const outcome = action === 'apply' ? 'applied' : 'failed';
  const scrubber = (text) => scrubSecrets(text, secrets);
  const storeErrorResult = (error) =>
    executionConflictResult({
      code: 'STORE_ERROR',
      action,
      requestId,
      status: null,
      message: normalizeServicePatchError(error?.message ?? 'decision store error', secrets),
    });
  let store;
  try {
    store = new HitlRequestStore({
      filePath: storePath,
      now,
      scrubber,
    });
  } catch (error) {
    return storeErrorResult(error);
  }

  if (dryRun) {
    let current;
    try {
      current = store.get(requestId);
    } catch (error) {
      return storeErrorResult(error);
    }
    if (!current) {
      return executionConflictResult({
        code: 'NOT_FOUND',
        action,
        requestId,
        status: null,
        message: `Decision request not found: ${requestId}`,
      });
    }
    if (current.status === 'resolved') {
      const at = now();
      const execution = {
        outcome,
        summary: validated.summary,
        execution_id: validated.execution_id,
        reported_by: validated.reported_by,
        reported_at: at,
        card_patched_at: null,
        card_patch_error: null,
      };
      return {
        ok: true,
        dry_run: true,
        action,
        request_id: requestId,
        status: outcome,
        message_id: current.message_id ?? null,
        card: renderExecutionReceiptCard(
          { ...current, status: outcome, resolution: current.resolution },
          execution,
          cardRenderOptions,
        ),
        execution,
      };
    }
    if (current.status === 'applied' || current.status === 'failed') {
      if (current.status !== outcome) {
        const code = current.status === 'applied' ? 'ALREADY_APPLIED' : 'ALREADY_FAILED';
        return executionConflictResult({
          code,
          action,
          requestId,
          status: current.status,
          message: `Decision is already ${current.status}: ${requestId}`,
        });
      }
      const currentExecutionId = current.execution?.execution_id ?? null;
      if (currentExecutionId !== validated.execution_id) {
        return executionConflictResult({
          code: 'EXECUTION_CONFLICT',
          action,
          requestId,
          status: current.status,
          message: `Decision execution conflict for ${requestId}.`,
        });
      }
      const execution = current.execution ?? null;
      return {
        ok: true,
        dry_run: true,
        idempotent: true,
        already: true,
        action,
        request_id: requestId,
        status: current.status,
        message_id: current.message_id ?? null,
        card: execution ? renderExecutionReceiptCard(current, execution, cardRenderOptions) : null,
        execution,
      };
    }
    return executionConflictResult({
      code: 'NOT_RESOLVED',
      action,
      requestId,
      status: current.status,
      message: `Decision is not resolved: ${requestId} (${current.status})`,
    });
  }

  let recordResult;
  try {
    recordResult = store.recordExecution(requestId, {
      outcome,
      summary: validated.summary,
      execution_id: validated.execution_id,
      reported_by: validated.reported_by,
      now: now(),
    });
  } catch (error) {
    return storeErrorResult(error);
  }
  if (!recordResult.ok) {
    const code = executionReasonCode(recordResult.reason);
    const status = recordResult.record?.status ?? null;
    let message;
    if (code === 'NOT_FOUND') {
      message = `Decision request not found: ${requestId}`;
    } else if (code === 'NOT_RESOLVED') {
      message = `Decision is not resolved: ${requestId}`;
    } else if (code === 'ALREADY_APPLIED' || code === 'ALREADY_FAILED') {
      message = `Decision is already ${status}: ${requestId}`;
    } else if (code === 'EXECUTION_CONFLICT') {
      message = `Decision execution conflict for ${requestId}.`;
    } else {
      message = `Unable to ${action} ${requestId}: ${recordResult.reason}`;
    }
    return executionConflictResult({
      code,
      action,
      requestId,
      status,
      message: scrubSecrets(message, secrets),
    });
  }

  let record = recordResult.record;
  const idempotent = recordResult.idempotent === true;
  const changed = recordResult.changed === true;
  let patched = false;
  let patchError = null;
  const patchedAlready = record.execution?.card_patched_at != null;
  const shouldPatch = (changed || (idempotent && !patchedAlready)) && Boolean(record.message_id);

  if (shouldPatch) {
    let patchResult;
    if (channel) {
      const card = renderExecutionReceiptCard(record, record.execution, cardRenderOptions);
      patchResult = await patchDecisionCardViaChannel(channel, record.message_id, card);
    } else if (client) {
      const card = renderExecutionReceiptCard(record, record.execution, cardRenderOptions);
      patchResult = await patchDecisionCard(client, record.message_id, card);
    } else {
      patchResult = {
        ok: false,
        error:
          typeof patchUnavailableError === 'string' && patchUnavailableError !== ''
            ? `Feishu client unavailable: ${patchUnavailableError}`
            : 'Feishu client unavailable.',
      };
    }
    patched = patchResult.ok;
    if (!patchResult.ok) {
      patchError = normalizeServicePatchError(patchResult.error, secrets);
    }
    try {
      const metadata = store.recordExecutionPatch(requestId, {
        ok: patchResult.ok,
        error: patchResult.ok ? null : patchError,
        now: now(),
      });
      if (metadata?.ok && metadata.record) {
        record = metadata.record;
      }
    } catch {
      // Metadata recording is non-fatal after the receipt state committed.
    }
  }

  const result = {
    ok: true,
    action,
    request_id: requestId,
    status: record.status,
    message_id: record.message_id ?? null,
    patched,
  };
  if (idempotent) {
    result.idempotent = true;
    result.already = true;
  }
  if (patchError !== null) result.patch_error = patchError;
  result.execution = record.execution ?? null;
  // v0.8.0: audit the execution receipt outcome when configured.
  if (auditStore && typeof auditStore.record === 'function' && changed) {
    try {
      auditStore.record({
        event: outcome === 'applied' ? 'decision_applied' : 'decision_failed',
        event_ts: now(),
        request_id: requestId,
        subject_id: record.request?.subject_id ?? null,
        execution_id: record.execution?.execution_id ?? null,
        created_at: record.created_at ?? null,
        resolved_at: record.resolution?.resolved_at ?? null,
        reported_at: record.execution?.reported_at ?? null,
        outcome,
        actor_open_id: null,
        kind: record.request?.kind ?? null,
        choice_id: record.resolution?.choice_id ?? null,
        data: { summary: validated.summary ?? null },
      });
    } catch {
      // best-effort
    }
  }
  return result;
}
