/**
 * Core decision delivery, lifecycle transitions, execution receipts, and
 * status reads for `agent_hitl_v1`.
 *
 * Extracted from `src/decision-send.mjs` so channel adapters (e.g.
 * `src/channels/feishu.mjs`) and MCP handlers can invoke decision delivery
 * and lifecycle operations without importing CLI argument parsing or
 * process entrypoints.
 */

import { defaultHitlStorePath, resolveHitlStorePath } from './config.mjs';
import { decorateDecisionCard } from './decision-pipeline.mjs';
import {
  renderAppliedDecisionCard,
  renderCancelledDecisionCard,
  renderFailedDecisionCard,
  renderInvalidatedDecisionCard,
} from './hitl-card.mjs';
import { REQUEST_ID_RE, validateDecisionRequest } from './hitl-protocol.mjs';
import { HitlRequestStore, VALID_DECISION_LIFECYCLE_STATUSES } from './hitl-store.mjs';
import { headerTemplateForIntent } from './im-capability.mjs';
import { UsageError } from './internal/errors.mjs';
import { isPlainObject } from './internal/utils.mjs';
import { normalizeSecrets, scrubConfiguredSecrets as scrubSecrets } from './secret-scrub.mjs';
import { redactSensitiveText } from './security/redact.mjs';

export { UsageError };

export const DEFAULT_STORE_PATH = defaultHitlStorePath();
export { REQUEST_ID_RE };
export const EXECUTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const SUMMARY_MAX_CHARS = 500;
export const REPORTED_BY_MAX_CHARS = 128;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const DEFAULT_SUPERSEDED_PATCH_CONCURRENCY = 4;

const SERVICE_SECRET_ENV_KEYS = [
  'LARK_APP_SECRET',
  'FEISHU_APP_SECRET',
  'LARK_APP_ID',
  'FEISHU_APP_ID',
  'AGENT_WEBHOOK_URL',
];

async function patchDecisionCard(client, messageId, card) {
  if (!client || !messageId || typeof client.im?.message?.patch !== 'function') {
    return { ok: false, error: 'Feishu message.patch is unavailable.' };
  }
  try {
    const response = await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: `Feishu API rejected the card patch: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

async function patchDecisionCardViaChannel(channel, messageId, card) {
  if (!channel || !messageId || typeof channel.patchCard !== 'function') {
    return { ok: false, error: 'Channel patchCard is unavailable.' };
  }
  return patchDecisionCardViaFn(channel.patchCard, messageId, card);
}

async function patchDecisionCardViaFn(patchCard, messageId, card) {
  if (typeof patchCard !== 'function' || !messageId) {
    return { ok: false, error: 'Channel patchCard is unavailable.' };
  }
  try {
    const response = await patchCard({ messageId, card });
    if (response && typeof response === 'object' && response.ok === false) {
      return {
        ok: false,
        error:
          typeof response.error === 'string' && response.error !== ''
            ? response.error
            : 'Channel rejected the card patch.',
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

async function patchDecisionCardViaTransport({ patchCard, client, messageId, card }) {
  if (typeof patchCard === 'function') {
    return patchDecisionCardViaFn(patchCard, messageId, card);
  }
  return patchDecisionCard(client, messageId, card);
}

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
  const targetStatus = action === 'cancel' ? 'cancelled' : 'invalidated';
  const renderLocked = (record, info = {}) =>
    action === 'cancel'
      ? renderCancelledDecisionCard(record.request, info)
      : renderInvalidatedDecisionCard(record.request, info);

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

export function collectServiceSecrets(env, config, extra = []) {
  const values = [];
  if (config && typeof config === 'object') {
    values.push(config.appSecret, config.appId, config.webhookUrl);
  }
  if (env && typeof env === 'object') {
    for (const key of SERVICE_SECRET_ENV_KEYS) {
      values.push(env[key]);
    }
  }
  if (Array.isArray(extra)) values.push(...extra);
  else if (extra) values.push(extra);
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))].sort(
    (left, right) => right.length - left.length,
  );
}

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

export function normalizeServicePatchError(value, secrets = []) {
  let text = String(value ?? 'card patch failed');
  text = text.split(/\r\n|[\r\n\u2028\u2029]/)[0];
  text = scrubSecrets(text, secrets);
  text = redactSensitiveText(text);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  text = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  if (text.length > 500) text = text.slice(0, 500);
  return text === '' ? 'card patch failed' : text;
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

function renderExecutionReceiptCard(record, execution) {
  const info = {
    ...execution,
    choice_label: record?.resolution?.choice_label ?? null,
    at: execution?.reported_at ?? null,
  };
  return record.status === 'failed'
    ? renderFailedDecisionCard(record.request, info)
    : renderAppliedDecisionCard(record.request, info);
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
        card: renderExecutionReceiptCard({ ...current, status: outcome, resolution: current.resolution }, execution),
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
        card: execution ? renderExecutionReceiptCard(current, execution) : null,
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
      const card = renderExecutionReceiptCard(record, record.execution);
      patchResult = await patchDecisionCardViaChannel(channel, record.message_id, card);
    } else if (client) {
      const card = renderExecutionReceiptCard(record, record.execution);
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

/**
 * @param {object} params
 * @param {any} [params.client] Feishu SDK client (legacy direct callers)
 * @param {((options: { chatId: string, card: object }) => Promise<any>) | null} [params.sendCard] Channel sendCard transport
 * @param {((options: { messageId: string, card: object }) => Promise<any>) | null} [params.patchCard] Channel patchCard transport
 * @param {((value: string) => boolean) | null} [params.validateApproverId] Optional channel-scoped approver ID validator
 * @param {any} params.request normalized DecisionRequest
 * @param {string} params.chatId
 * @param {string} [params.storePath]
 * @param {any} [params.card]
 * @param {() => string} [params.now]
 * @param {string[]} [params.secrets]
 * @param {any} [params.auditStore]
 * @param {any} [params.feedDedup]
 * @param {string | null} [params.feedChatId]
 * @param {string | null} [params.feedDedupKey]
 * @param {string} [params.feedPriority]
 * @param {string} [params.feedUrgency]
 * @param {string | null} [params.feedSubjectId]
 * @param {string | null} [params.feedEventType]
 * @param {string[] | null} [params.allowedApprovers]
 * @param {string} [params.intent]
 * @param {Record<string, string | undefined>} [params.env]
 * @param {string} [params.envFile]
 * @param {string} [params.packageRoot]
 * @param {string} [params.cwd]
 * @param {(path: string) => boolean} [params.existsSync]
 * @param {(path: string, encoding?: any) => any} [params.readFileSync]
 * @param {any} [params.readbackStore]
 * @param {any} [params.storeFactory]
 * @param {number} [params.supersededPatchConcurrency]
 */
export async function sendDecisionRequest({
  client,
  sendCard = null,
  patchCard = null,
  validateApproverId = null,
  request,
  chatId,
  storePath,
  card: prebuiltCard = null,
  now = () => new Date().toISOString(),
  secrets = [],
  auditStore = null,
  // v0.8.0 Slice 2 (REQ-RA-012): optional feed-dedup guard. When supplied,
  // decide() runs BEFORE the Feishu send: suppress/coalesce skips the send
  // and surfaces a FEED_SUPPRESSED/FEED_COALESCED warning on the result envelope.
  feedDedup = null,
  feedChatId = null,
  feedDedupKey = null,
  feedPriority = 'normal',
  feedUrgency = 'normal',
  feedSubjectId = null,
  feedEventType = null,
  // v0.8.0 Slice 2 (REQ-RA-011): orthogonal allowed_approvers attach —
  // validated with REQ-RA-008 rules and attached onto the request BEFORE
  // card rendering and persistence.
  allowedApprovers = null,
  // Wave 3.5: semantic header intent and canonical Store resolution inputs.
  intent,
  env,
  envFile,
  packageRoot,
  cwd,
  existsSync,
  readFileSync,
  // Programmatic test seams for Store persistence/readback.
  readbackStore = null,
  storeFactory = null,
  supersededPatchConcurrency = DEFAULT_SUPERSEDED_PATCH_CONCURRENCY,
}) {
  // S2-T5: orthogonal allowed_approvers attach — validate then attach onto
  // the request object before card rendering and persistence.
  let outboundRequest = request;
  if (allowedApprovers !== null && allowedApprovers !== undefined) {
    const validation = validateDecisionRequest(
      {
        ...request,
        allowed_approvers: allowedApprovers,
      },
      typeof validateApproverId === 'function' ? { validateApproverId } : undefined,
    );
    if (!validation.ok) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ALLOWED_APPROVERS',
          message: validation.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; '),
        },
      };
    }
    outboundRequest = validation.request;
  }

  // Wave 3.5 (REQ-W35-011): validate intent in step 1, before feed-dedup,
  // Store resolution/preflight, render, send, persist, or readback.
  if (intent !== undefined) {
    try {
      headerTemplateForIntent(intent);
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'INVALID_INTENT',
          message: error?.message ?? 'intent must be one of success, info, warning, error.',
        },
      };
    }
  }

  // S2-T4: feed-dedup decision runs BEFORE the Feishu send.
  const feedDecision = feedDedup
    ? feedDedup.decide({
        chatId: feedChatId ?? chatId,
        dedupKey: feedDedupKey ?? outboundRequest.request_id,
        priority: feedPriority,
        urgency: feedUrgency,
        subjectId: feedSubjectId,
        eventType: feedEventType,
        at: now(),
      })
    : null;
  if (feedDecision && feedDecision.action !== 'send') {
    // REQ-RA-012: every suppress/coalesce emits exactly one `feed_suppressed`
    // audit event when an audit store is configured, then surfaces the
    // non-blocking warnings[] entry.
    if (auditStore && typeof auditStore.record === 'function') {
      try {
        auditStore.record({
          event: 'feed_suppressed',
          event_ts: now(),
          request_id: outboundRequest.request_id,
          subject_id: outboundRequest.subject_id ?? null,
          execution_id: null,
          created_at: request.created_at ?? null,
          resolved_at: null,
          reported_at: null,
          outcome: feedDecision.action,
          actor_open_id: null,
          kind: outboundRequest.kind ?? null,
          choice_id: null,
          data: {
            reason: feedDecision.reason,
            suppressed_count: feedDecision.suppressed_count ?? 0,
            next_allowed_at: feedDecision.next_allowed_at ?? null,
          },
        });
      } catch {
        /* audit is best-effort */
      }
    }
    return {
      ok: true,
      request_id: outboundRequest.request_id,
      warnings: [
        {
          code: feedDecision.action === 'suppress' ? 'FEED_SUPPRESSED' : 'FEED_COALESCED',
          reason: feedDecision.reason,
          suppressed_count: feedDecision.suppressed_count ?? 0,
          next_allowed_at: feedDecision.next_allowed_at ?? null,
        },
      ],
    };
  }

  // Wave 3.5 (REQ-W35-015): canonical Store path preflight runs strictly
  // AFTER feed-dedup and BEFORE render, send, persist, or readback.
  if (storePath !== undefined && storePath !== null && (typeof storePath !== 'string' || storePath.trim() === '')) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path is blank or not a string.',
      },
    };
  }
  let resolvedStorePath;
  try {
    resolvedStorePath = resolveHitlStorePath({
      ...(typeof storePath === 'string' && storePath.trim() !== '' ? { explicitPath: storePath } : {}),
      env: env ?? process.env,
      envFile,
      packageRoot,
      cwd,
      ...(existsSync !== undefined ? { existsSync } : {}),
      ...(readFileSync !== undefined ? { readFileSync } : {}),
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: scrubSecrets(error?.message ?? 'Failed to resolve HITL store path.', secrets),
      },
    };
  }
  if (typeof resolvedStorePath !== 'string' || resolvedStorePath.trim() === '') {
    return {
      ok: false,
      error: {
        code: 'STORE_PATH_UNRESOLVED',
        message: 'HITL store path resolved to an empty value.',
      },
    };
  }

  // Preserve template/prebuilt Card 2.0 elements when attaching the
  // authorization badge; only raw requests without a prebuilt card render
  // through renderDecisionCard.
  const { card } = decorateDecisionCard({
    request: outboundRequest,
    card: prebuiltCard,
    isTemplate: prebuiltCard != null,
    allowedApprovers:
      allowedApprovers !== null && allowedApprovers !== undefined ? outboundRequest.allowed_approvers : null,
    intent,
    ...(typeof validateApproverId === 'function' ? { validateApproverId } : {}),
  });
  let messageId;
  if (typeof sendCard === 'function') {
    let response;
    try {
      response = await sendCard({ chatId, card });
    } catch (error) {
      if (error?.code === 'FEISHU_API_ERROR' || error?.code === 'NO_MESSAGE_ID') {
        return {
          ok: false,
          error: {
            code: error.code,
            message: scrubSecrets(error?.message ?? String(error), secrets),
          },
        };
      }
      throw error;
    }
    if (!response || typeof response !== 'object' || response.ok === false) {
      const code = typeof response?.code === 'string' && response.code !== '' ? response.code : 'CHANNEL_SEND_ERROR';
      const detail =
        typeof response?.error === 'string' && response.error !== ''
          ? response.error
          : typeof response?.message === 'string' && response.message !== ''
            ? response.message
            : 'Channel rejected the card.';
      return {
        ok: false,
        error: {
          code,
          message: scrubSecrets(detail, secrets),
        },
      };
    }
    messageId = response.message_id;
    if (typeof messageId !== 'string' || messageId === '') {
      return {
        ok: false,
        error: {
          code: 'NO_MESSAGE_ID',
          message: 'Channel accepted the request but returned no message_id.',
        },
      };
    }
  } else {
    const response = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    if (!response || (typeof response.code === 'number' && response.code !== 0)) {
      return {
        ok: false,
        error: {
          code: 'FEISHU_API_ERROR',
          message: `Feishu API rejected the card: code=${response?.code ?? 'unknown'} msg=${response?.msg ?? 'unknown'}`,
        },
      };
    }
    messageId = response?.data?.message_id;
    if (typeof messageId !== 'string' || messageId === '') {
      return {
        ok: false,
        error: {
          code: 'NO_MESSAGE_ID',
          message: 'Feishu accepted the request but returned no message_id.',
        },
      };
    }
  }

  const openStore = () => {
    if (typeof storeFactory === 'function') {
      return storeFactory({ filePath: resolvedStorePath, now });
    }
    if (storeFactory && typeof storeFactory === 'object') return storeFactory;
    return new HitlRequestStore({ filePath: resolvedStorePath, now });
  };

  const orphanFailure = async (code, message, reason) => {
    /** @type {{ ok: boolean; error?: string }} */
    let patchOutcome = { ok: false, error: 'Orphan patch failed.' };
    try {
      const lockedCard = renderInvalidatedDecisionCard(
        outboundRequest,
        {
          reason: '决策状态写入校验失败',
          superseded_by: null,
          at: now(),
        },
        typeof validateApproverId === 'function' ? { validateApproverId } : undefined,
      );
      patchOutcome = await patchDecisionCardViaTransport({
        patchCard,
        client,
        messageId,
        card: lockedCard,
      });
    } catch (error) {
      patchOutcome = {
        ok: false,
        error: error?.message ?? String(error),
      };
    }
    const failure = {
      ok: false,
      request_id: outboundRequest.request_id,
      message_id: messageId,
      chat_id: chatId,
      persisted: false,
      delivery: 'orphan',
      orphan_card_patched: patchOutcome.ok === true,
      error: { code, message },
    };
    if (reason !== undefined) failure.error.reason = reason;
    if (patchOutcome.ok !== true) {
      failure.orphan_patch_error = scrubSecrets(patchOutcome.error ?? 'Orphan patch failed.', secrets);
    }
    return failure;
  };

  let store;
  let registered;
  try {
    store = openStore();
    registered = store.registerAndSupersede(
      outboundRequest,
      {
        message_id: messageId,
        chat_id: chatId,
        created_at: now(),
      },
      {
        now: now(),
        reason: '对象版本已更新',
      },
    );
  } catch (error) {
    const detail = error?.message ?? (typeof error === 'string' ? error : 'Failed to persist decision request');
    const message = scrubSecrets(detail, secrets);
    return orphanFailure('STORE_PERSIST_FAILED', message);
  }
  if (registered?.ok === false) {
    const reason =
      typeof registered.reason === 'string' && registered.reason.trim() !== '' ? registered.reason.trim() : undefined;
    const detail =
      typeof registered.error === 'string' && registered.error.trim() !== ''
        ? registered.error
        : typeof registered.message === 'string' && registered.message.trim() !== ''
          ? registered.message
          : reason
            ? `Store rejected decision registration (${reason}).`
            : 'Store rejected decision registration.';
    const message = scrubSecrets(detail, secrets);
    return orphanFailure('STORE_PERSIST_FAILED', message, reason);
  }

  // Wave 3.5 (REQ-W35-016): post-write readback directly from disk.
  // HitlRequestStore.get() performs a fresh disk read with no in-memory record
  // cache, so we reuse the store instance and verify both status and record
  // fields from a single readback instead of constructing a second cold store
  // and scanning twice.
  let readbackStatus;
  let readbackRecord;
  try {
    const rbStore = readbackStore ?? (store instanceof HitlRequestStore ? store : openStore());
    if (rbStore instanceof HitlRequestStore) {
      readbackRecord = rbStore.get(outboundRequest.request_id);
      readbackStatus = readbackRecord
        ? {
            found: true,
            status: readbackRecord.status,
            message_id: readbackRecord.message_id ?? null,
            chat_id: readbackRecord.chat_id ?? null,
          }
        : { found: false };
    } else {
      readbackStatus = rbStore.getStatus(outboundRequest.request_id);
      readbackRecord = rbStore.get(outboundRequest.request_id);
    }
  } catch (error) {
    const detail = scrubSecrets(error?.message ?? (typeof error === 'string' ? error : 'read failed'), secrets);
    return orphanFailure('STORE_READBACK_FAILED', `Store readback failed: ${detail}`, 'read_error');
  }
  let readbackReason = null;
  if (!readbackStatus || readbackStatus.found !== true || !readbackRecord) {
    readbackReason = 'missing_record';
  } else if (
    !VALID_DECISION_LIFECYCLE_STATUSES.has(readbackStatus.status) ||
    !VALID_DECISION_LIFECYCLE_STATUSES.has(readbackRecord.status) ||
    readbackStatus.status !== readbackRecord.status
  ) {
    readbackReason = 'status_mismatch';
  } else if (readbackStatus.message_id !== messageId || readbackRecord.message_id !== messageId) {
    readbackReason = 'message_id_mismatch';
  } else if (readbackStatus.chat_id !== chatId || readbackRecord.chat_id !== chatId) {
    readbackReason = 'chat_id_mismatch';
  } else if (
    readbackRecord.request_id !== outboundRequest.request_id ||
    readbackRecord.request?.request_id !== outboundRequest.request_id
  ) {
    readbackReason = 'request_id_mismatch';
  }
  if (readbackReason !== null) {
    return orphanFailure(
      'STORE_READBACK_FAILED',
      `Store readback verification failed (${readbackReason}).`,
      readbackReason,
    );
  }

  const hasSubject = Boolean(outboundRequest.subject_id && outboundRequest.subject_revision);
  const supersededRequestIds = [];
  const supersededPatchErrors = [];
  if (hasSubject) {
    const patchTasks = [];
    for (const entry of registered?.superseded ?? []) {
      supersededRequestIds.push(entry.request_id);
      if (!entry.message_id) continue;
      patchTasks.push(entry);
    }
    if (patchTasks.length > 0) {
      const parsedLimit = Number(supersededPatchConcurrency);
      const limit = Math.max(
        1,
        Math.min(
          patchTasks.length,
          Number.isFinite(parsedLimit) && parsedLimit >= 1
            ? Math.trunc(parsedLimit)
            : DEFAULT_SUPERSEDED_PATCH_CONCURRENCY,
        ),
      );
      /** @type {Array<{ request_id: string, message_id: string, error: string } | null>} */
      const patchErrorSlots = new Array(patchTasks.length).fill(null);
      let nextIndex = 0;

      async function runPatchWorker() {
        while (true) {
          const taskIndex = nextIndex;
          if (taskIndex >= patchTasks.length) return;
          nextIndex += 1;
          const entry = patchTasks[taskIndex];
          let patchOutcome;
          try {
            const supersededCard = renderInvalidatedDecisionCard(
              entry.request,
              {
                reason: entry.record.invalidated_reason,
                superseded_by: entry.record.superseded_by,
                at: entry.record.invalidated_at,
              },
              typeof validateApproverId === 'function' ? { validateApproverId } : undefined,
            );
            patchOutcome = await patchDecisionCardViaTransport({
              patchCard,
              client,
              messageId: entry.message_id,
              card: supersededCard,
            });
          } catch (error) {
            patchOutcome = {
              ok: false,
              error: error?.message ?? String(error),
            };
          }
          if (!patchOutcome.ok) {
            patchErrorSlots[taskIndex] = {
              request_id: entry.request_id,
              message_id: entry.message_id,
              error: scrubSecrets(patchOutcome.error ?? 'patch failed', secrets),
            };
          }
        }
      }

      await Promise.all(Array.from({ length: limit }, () => runPatchWorker()));
      for (const slot of patchErrorSlots) {
        if (slot !== null) {
          supersededPatchErrors.push(slot);
        }
      }
    }
  }
  if (
    readbackRecord.status === 'invalidated' &&
    typeof readbackRecord.superseded_by === 'string' &&
    readbackRecord.superseded_by.trim() !== ''
  ) {
    try {
      const selfSupersededCard = renderInvalidatedDecisionCard(outboundRequest, {
        reason: readbackRecord.invalidated_reason ?? '对象版本已更新',
        superseded_by: readbackRecord.superseded_by,
        at: readbackRecord.invalidated_at ?? now(),
      });
      await patchDecisionCard(client, messageId, selfSupersededCard);
    } catch {
      // Best-effort patch for a concurrently superseded card; never fail delivery.
    }
  }
  const result = {
    ok: true,
    request_id: outboundRequest.request_id,
    message_id: messageId,
    card_schema: '2.0',
  };
  if (hasSubject) {
    result.superseded_request_ids = supersededRequestIds;
    result.superseded_patch_errors = supersededPatchErrors;
  }
  // v0.8.0: record `decision_sent` when an audit store is configured.
  if (auditStore && typeof auditStore.record === 'function') {
    try {
      auditStore.record({
        event: 'decision_sent',
        event_ts: now(),
        request_id: outboundRequest.request_id,
        subject_id: outboundRequest.subject_id ?? null,
        execution_id: null,
        created_at: outboundRequest.created_at ?? null,
        resolved_at: null,
        reported_at: null,
        outcome: null,
        actor_open_id: null,
        kind: outboundRequest.kind ?? null,
        choice_id: null,
        data: {},
      });
    } catch {
      // audit is best-effort; never break the send
    }
  }
  return result;
}

const DECISION_CARD_SENDER_OPTIONS = Object.freeze([
  'request',
  'chatId',
  'storePath',
  'card',
  'now',
  'allowedApprovers',
  'feedDedup',
  'feedChatId',
  'feedDedupKey',
  'feedPriority',
  'feedUrgency',
  'feedSubjectId',
  'feedEventType',
  'intent',
  'auditStore',
  'env',
  'envFile',
  'packageRoot',
  'cwd',
  'existsSync',
  'readFileSync',
  'readbackStore',
  'storeFactory',
  'supersededPatchConcurrency',
  'secrets',
]);

/**
 * Compose a reusable `sendDecisionCard` channel adapter method over a
 * channel's `sendCard` and `patchCard` transport functions.
 *
 * Keeps store persistence, post-write readback verification, orphan card
 * locking, superseding patches, and feed dedup in the protocol delivery layer
 * so IM adapters only supply transport and ID validation.
 *
 * @param {object} [params]
 * @param {string | { id?: string, sendCard?: Function, patchCard?: Function, validateApproverId?: Function }} [params.channel]
 * @param {((options: { chatId: string, card: object }) => Promise<any>) | undefined} [params.sendCard]
 * @param {((options: { messageId: string, card: object }) => Promise<any>) | undefined} [params.patchCard]
 * @param {((value: string) => boolean) | undefined} [params.validateApproverId]
 * @param {string | string[]} [params.secrets]
 * @returns {(options: Record<string, any>) => Promise<any>}
 */
export function createDecisionCardSender({
  channel = undefined,
  sendCard = undefined,
  patchCard = undefined,
  validateApproverId = undefined,
  secrets = [],
} = {}) {
  const channelObj = channel && typeof channel === 'object' ? channel : null;
  const channelLabel =
    typeof channel === 'string' && channel.trim() !== ''
      ? channel.trim()
      : typeof channelObj?.id === 'string' && channelObj.id.trim() !== ''
        ? channelObj.id.trim()
        : 'channel';
  const resolvedSendCard =
    typeof sendCard === 'function'
      ? sendCard
      : typeof channelObj?.sendCard === 'function'
        ? /** @type {(options: { chatId: string, card: object }) => Promise<any>} */ (
            channelObj.sendCard.bind(channelObj)
          )
        : null;
  const resolvedPatchCard =
    typeof patchCard === 'function'
      ? patchCard
      : typeof channelObj?.patchCard === 'function'
        ? /** @type {(options: { messageId: string, card: object }) => Promise<any>} */ (
            channelObj.patchCard.bind(channelObj)
          )
        : null;
  const resolvedValidateApproverId =
    typeof validateApproverId === 'function'
      ? validateApproverId
      : typeof channelObj?.validateApproverId === 'function'
        ? /** @type {(value: string) => boolean} */ (channelObj.validateApproverId.bind(channelObj))
        : null;

  if (typeof resolvedSendCard !== 'function') {
    throw new UsageError(`${channelLabel} createDecisionCardSender requires a sendCard() function.`);
  }
  if (typeof resolvedPatchCard !== 'function') {
    throw new UsageError(`${channelLabel} createDecisionCardSender requires a patchCard() function.`);
  }

  const baseSecrets = normalizeSecrets(Array.isArray(secrets) ? secrets : [secrets]);

  return async function sendDecisionCard(options) {
    if (!isPlainObject(options, { allowNullPrototype: true })) {
      throw new UsageError(`${channelLabel} sendDecisionCard options must be a plain object.`);
    }
    for (const key of Object.keys(options)) {
      if (!DECISION_CARD_SENDER_OPTIONS.includes(key)) {
        throw new UsageError(`${channelLabel} sendDecisionCard received unknown option "${key}".`);
      }
    }
    const {
      request,
      chatId,
      storePath,
      card,
      now,
      allowedApprovers,
      feedDedup,
      feedChatId,
      feedDedupKey,
      feedPriority,
      feedUrgency,
      feedSubjectId,
      feedEventType,
      intent,
      auditStore,
      env,
      envFile,
      packageRoot,
      cwd,
      existsSync,
      readFileSync,
      readbackStore,
      storeFactory,
      supersededPatchConcurrency,
      secrets: callSecrets,
    } = options;

    if (!isPlainObject(request, { allowNullPrototype: true })) {
      throw new UsageError(`${channelLabel} sendDecisionCard request must be a plain object.`);
    }
    if (typeof chatId !== 'string' || chatId.trim() === '') {
      throw new UsageError(`${channelLabel} sendDecisionCard chatId must be a non-empty string.`);
    }
    if (storePath !== undefined && (typeof storePath !== 'string' || storePath.trim() === '')) {
      throw new UsageError(`${channelLabel} sendDecisionCard storePath must be a non-empty string.`);
    }
    if (card !== null && card !== undefined && !isPlainObject(card, { allowNullPrototype: true })) {
      throw new UsageError(`${channelLabel} sendDecisionCard card must be a plain object.`);
    }

    const mergedSecrets =
      callSecrets !== undefined
        ? normalizeSecrets([...baseSecrets, ...(Array.isArray(callSecrets) ? callSecrets : [callSecrets])])
        : baseSecrets;

    return sendDecisionRequest({
      sendCard: resolvedSendCard,
      patchCard: resolvedPatchCard,
      validateApproverId: resolvedValidateApproverId,
      request,
      chatId,
      ...(storePath !== undefined ? { storePath } : {}),
      card: card ?? null,
      ...(typeof now === 'function' ? { now } : {}),
      ...(allowedApprovers !== undefined ? { allowedApprovers } : {}),
      ...(feedDedup !== undefined ? { feedDedup } : {}),
      ...(feedChatId !== undefined ? { feedChatId } : {}),
      ...(feedDedupKey !== undefined ? { feedDedupKey } : {}),
      ...(feedPriority !== undefined ? { feedPriority } : {}),
      ...(feedUrgency !== undefined ? { feedUrgency } : {}),
      ...(feedSubjectId !== undefined ? { feedSubjectId } : {}),
      ...(feedEventType !== undefined ? { feedEventType } : {}),
      ...(intent !== undefined ? { intent } : {}),
      ...(auditStore !== undefined ? { auditStore } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(envFile !== undefined ? { envFile } : {}),
      ...(packageRoot !== undefined ? { packageRoot } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(existsSync !== undefined ? { existsSync } : {}),
      ...(readFileSync !== undefined ? { readFileSync } : {}),
      ...(readbackStore !== undefined ? { readbackStore } : {}),
      ...(storeFactory !== undefined ? { storeFactory } : {}),
      ...(supersededPatchConcurrency !== undefined ? { supersededPatchConcurrency } : {}),
      secrets: mergedSecrets,
    });
  };
}
