/**
 * Pure-read status projection for `agent_hitl_v1` decision requests.
 */

import { REQUEST_ID_RE } from '../hitl-protocol.mjs';
import { HitlRequestStore } from '../hitl-store.mjs';
import { CONTROL_CHAR_RE, normalizeServicePatchError } from './shared.mjs';

/**
 * Pure-read status projection for one decision request. Never writes to the
 * store, never loads credentials, never calls Feishu.
 */
export function getDecisionStatus({
  storePath = undefined,
  requestId = undefined,
  now = () => new Date().toISOString(),
} = {}) {
  const safeRequestId =
    typeof requestId === 'string' ? requestId.replace(CONTROL_CHAR_RE, ' ').trim().slice(0, 128) : null;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      found: false,
      request_id: safeRequestId,
      message: `Decision request not found: ${safeRequestId ?? ''}`,
    };
  }
  let status;
  try {
    const store = new HitlRequestStore({ filePath: storePath, now });
    status = store.getStatus(requestId);
  } catch (error) {
    return {
      ok: false,
      code: 'STORE_ERROR',
      found: false,
      request_id: requestId,
      message: normalizeServicePatchError(error?.message ?? 'decision store read failed', []),
    };
  }
  if (!status.found) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      found: false,
      request_id: safeRequestId,
      message: `Decision request not found: ${safeRequestId}`,
    };
  }
  return {
    ok: true,
    found: true,
    request_id: status.request_id,
    status: status.status,
    decision_resolved: status.decision_resolved,
    resolution: status.resolution,
    execution: status.execution,
    message_id: status.message_id,
    chat_id: status.chat_id,
    created_at: status.created_at,
    expires_at: status.expires_at,
    updated_at: status.updated_at,
  };
}
