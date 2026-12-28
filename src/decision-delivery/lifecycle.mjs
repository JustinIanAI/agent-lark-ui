/**
 * Decision lifecycle transitions (invalidate / cancel) for `agent_hitl_v1`.
 */

import { renderCancelledDecisionCard, renderInvalidatedDecisionCard } from '../hitl-card.mjs';
import { REQUEST_ID_RE } from '../hitl-protocol.mjs';
import { HitlRequestStore } from '../hitl-store.mjs';
import { UsageError } from '../internal/errors.mjs';
import { CONTROL_CHAR_RE, patchDecisionCard, patchDecisionCardViaChannel } from './shared.mjs';

function lifecycleCode(reason) {
  switch (reason) {
    case 'not_found':
      return 'NOT_FOUND';
    case 'already_resolved':
      return 'ALREADY_RESOLVED';
    case 'processing':
      return 'PROCESSING';
    case 'resolved':
      return 'ALREADY_RESOLVED';
    default:
      return String(reason ?? 'FAILED').toUpperCase();
  }
}

/**
 * Invalidate or cancel one stored decision and best-effort patch its Feishu
 * card in place. Never overwrites a resolved decision.
 *
 * @param {object} params
 */
export async function updateDecisionLifecycle({
  client = null,
  channel = null,
  storePath,
  requestId,
  action,
  reason,
  dryRun = false,
  now = () => new Date().toISOString(),
  auditStore = null,
  validateApproverId = undefined,
}) {
  if (action !== 'invalidate' && action !== 'cancel') {
    throw new UsageError('action must be "invalidate" or "cancel".');
  }
  if (reason !== undefined) {
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500 || CONTROL_CHAR_RE.test(reason)) {
      throw new UsageError(
        'reason must be a non-blank string of at most 500 characters without C0/C1 control characters.',
      );
    }
  }
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      action,
      request_id: requestId,
      message: `Decision request not found: ${requestId}`,
    };
  }
  const store = new HitlRequestStore({ filePath: storePath, now });
  const current = store.get(requestId);
  if (!current) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      action,
      request_id: requestId,
      message: `Decision request not found: ${requestId}`,
    };
  }
  const resolvedValidateApproverId =
    typeof validateApproverId === 'function'
      ? validateApproverId
      : typeof channel?.validateApproverId === 'function'
        ? channel.validateApproverId
        : undefined;
  const cardRenderOptions = resolvedValidateApproverId ? { validateApproverId: resolvedValidateApproverId } : undefined;
  const targetStatus = action === 'cancel' ? 'cancelled' : 'invalidated';
  const renderLocked = (record, info = {}) =>
    action === 'cancel'
      ? renderCancelledDecisionCard(record.request, info, cardRenderOptions)
      : renderInvalidatedDecisionCard(record.request, info, cardRenderOptions);

  if (dryRun) {
    if (current.status === 'resolved') {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Resolved decisions cannot be invalidated or cancelled.',
      };
    }
    if (current.status === targetStatus) {
      return {
        ok: true,
        dry_run: true,
        already: true,
        action,
        request_id: requestId,
        status: targetStatus,
        message_id: current.message_id ?? null,
        card: renderLocked(current, {
          reason: action === 'cancel' ? (current.cancelled_reason ?? reason) : (current.invalidated_reason ?? reason),
          superseded_by: current.superseded_by ?? null,
          at: action === 'cancel' ? (current.cancelled_at ?? now()) : (current.invalidated_at ?? now()),
        }),
      };
    }
    if (current.status === 'processing' && !store.isProcessingStale(current, now())) {
      return {
        ok: false,
        code: 'PROCESSING',
        action,
        request_id: requestId,
        status: current.status,
        message: 'Decision is actively processing; retry after the lease expires.',
      };
    }
    if (current.status !== 'pending' && current.status !== 'processing') {
      return {
        ok: false,
        code: lifecycleCode(current.status),
        action,
        request_id: requestId,
        status: current.status,
        message: `Decision is already ${current.status}.`,
      };
    }
    const at = now();
    return {
      ok: true,
      dry_run: true,
      action,
      request_id: requestId,
      status: targetStatus,
      message_id: current.message_id ?? null,
      card: renderLocked(current, { reason, at }),
    };
  }

  const at = now();
  const updated =
    action === 'cancel'
      ? store.cancel(requestId, { reason, now: at })
      : store.invalidate(requestId, { reason, now: at });
  if (!updated.ok) {
    return {
      ok: false,
      code: lifecycleCode(updated.reason),
      action,
      request_id: requestId,
      status: updated.record?.status ?? null,
      message: `Unable to ${action} ${requestId}: ${updated.reason}`,
    };
  }
  const record = updated.record;
  const card = renderLocked(record, {
    reason: action === 'cancel' ? record.cancelled_reason : record.invalidated_reason,
    superseded_by: record.superseded_by ?? null,
    at: action === 'cancel' ? record.cancelled_at : record.invalidated_at,
  });
  let patched = false;
  let patchError = null;
  if ((channel || client) && record.message_id) {
    const result = channel
      ? await patchDecisionCardViaChannel(channel, record.message_id, card)
      : await patchDecisionCard(client, record.message_id, card);
    patched = result.ok;
    if (!result.ok) patchError = result.error;
  }
  const outcome = {
    ok: true,
    action,
    request_id: requestId,
    status: record.status,
    message_id: record.message_id ?? null,
    patched,
  };
  if (patchError !== null) outcome.patch_error = patchError;
  // v0.8.0: audit the lifecycle transition when configured.
  if (auditStore && typeof auditStore.record === 'function') {
    try {
      auditStore.record({
        event: action === 'cancel' ? 'decision_cancelled' : 'decision_invalidated',
        event_ts: at,
        request_id: requestId,
        subject_id: record.request?.subject_id ?? null,
        execution_id: null,
        created_at: record.created_at ?? null,
        resolved_at: null,
        reported_at: null,
        outcome: record.status,
        actor_open_id: null,
        kind: record.request?.kind ?? null,
        choice_id: null,
        data: { reason: action === 'cancel' ? record.cancelled_reason : record.invalidated_reason },
      });
    } catch {
      // best-effort
    }
  }
  return outcome;
}
