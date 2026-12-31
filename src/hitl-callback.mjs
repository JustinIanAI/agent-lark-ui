/**
 * Universal `card.action.trigger` handler for `agent_hitl_v1` (and the legacy
 * `orca_hitl_v1` alias).
 *
 * Feishu enforces a hard ~3s response deadline on card callbacks; missing it
 * surfaces as error `200672`. The handler therefore runs a fast-ACK design:
 *
 *   synchronous (<50ms): allowlist -> dedupe -> state check -> atomic
 *   `processing` reservation -> return a locked "submitted" card.
 *
 *   background: forward to the configured webhook, then atomically commit
 *   `resolved` (or roll back to `pending` on failure) and patch the card.
 *
 * Every return value is a strict Feishu callback object `{ toast?, card? }`;
 * custom keys such as `status` are never serialized back to Feishu.
 */

import { createHash } from 'node:crypto';
import { parseActionValue, PROTOCOL_VERSION, REQUEST_ID_RE, SUPPORTED_PROTOCOLS } from './hitl-protocol.mjs';
import {
  renderAppliedDecisionCard,
  renderCancelledDecisionCard,
  renderDecisionCard,
  renderExpiredDecisionCard,
  renderFailedDecisionCard,
  renderInvalidatedDecisionCard,
  renderProcessingDecisionCard,
  renderResolvedDecisionCard,
} from './hitl-card.mjs';
import { DEFAULT_PROCESSING_LEASE_MS, HitlStoreError, redactSensitiveText } from './hitl-store.mjs';
import { isValidFeishuOpenId } from './internal/identifiers.mjs';
import { sanitizeError } from './error-redact.mjs';

const MAX_INPUT_CHARS = 2000;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

function str(value) {
  return typeof value === 'string' ? value : '';
}

function allowlistFor(config) {
  if (Array.isArray(config?.allowedSenderOpenIds)) {
    return config.allowedSenderOpenIds;
  }
  if (Array.isArray(config?.allowedOpenIds)) return config.allowedOpenIds;
  return [];
}

function toast(type, content) {
  return { toast: { type, content } };
}

function isStoreBusyError(error) {
  if (!error) return false;
  if (error instanceof HitlStoreError || error?.name === 'HitlStoreError') {
    return true;
  }
  if (error?.code === 'ELOCKTIMEOUT') return true;
  const message = String(error?.message ?? '');
  return /HITL request store lock|HITL store lock|lock timed out|lock timeout|timed out .*lock/i.test(message);
}

function rawCard(card) {
  return { type: 'raw', data: card };
}

function extractChoiceId(value, action) {
  if (typeof value?.choice_id === 'string' && value.choice_id.trim() !== '') {
    return value.choice_id.trim();
  }
  const formValue = action?.form_value && typeof action.form_value === 'object' ? action.form_value : null;
  if (formValue) {
    const field =
      typeof value?.select_field === 'string' && value.select_field ? value.select_field : 'selected_choice';
    const selected = Object.hasOwn(formValue, field) ? formValue[field] : undefined;
    if (typeof selected === 'string' && selected.trim() !== '') {
      return selected.trim();
    }
    if (
      field !== 'selected_choice' &&
      Object.hasOwn(formValue, 'selected_choice') &&
      typeof formValue.selected_choice === 'string' &&
      formValue.selected_choice.trim() !== ''
    ) {
      return formValue.selected_choice.trim();
    }
  }
  if (typeof action?.option === 'string' && action.option.trim() !== '') {
    return action.option.trim();
  }
  if (Array.isArray(action?.options)) {
    const first = action.options.find((entry) => typeof entry === 'string' && entry.trim() !== '');
    if (first) return first.trim();
  }
  return '';
}

function extractInputText(action) {
  const formValue = action?.form_value && typeof action.form_value === 'object' ? action.form_value : null;
  let raw = '';
  if (formValue && typeof formValue.remark === 'string') {
    raw = formValue.remark;
  } else if (typeof action?.input_value === 'string') {
    raw = action.input_value;
  }
  return raw.trim().slice(0, MAX_INPUT_CHARS);
}

function resolvedResponse(record, content, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(renderResolvedDecisionCard(record.request, record.resolution, renderOptions)),
  };
}

function expiredResponse(record, content, at, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(
      renderExpiredDecisionCard(
        record.request,
        {
          reason: record.expired_reason ?? '该决策已超过有效期',
          at,
        },
        renderOptions,
      ),
    ),
  };
}

function invalidatedResponse(record, content, at, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(
      renderInvalidatedDecisionCard(
        record.request,
        {
          reason: record.invalidated_reason ?? '对象版本已更新',
          superseded_by: record.superseded_by ?? null,
          at: record.invalidated_at ?? at,
        },
        renderOptions,
      ),
    ),
  };
}

function cancelledResponse(record, content, at, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(
      renderCancelledDecisionCard(
        record.request,
        {
          reason: record.cancelled_reason ?? '该决策已取消',
          at: record.cancelled_at ?? at,
        },
        renderOptions,
      ),
    ),
  };
}

function receiptInfoForRecord(record, fallbackAt) {
  const execution = record?.execution && typeof record.execution === 'object' ? record.execution : {};
  return {
    ...execution,
    choice_label: record?.resolution?.choice_label ?? null,
    at: execution.reported_at ?? fallbackAt,
  };
}

function appliedResponse(record, content, fallbackAt, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(renderAppliedDecisionCard(record.request, receiptInfoForRecord(record, fallbackAt), renderOptions)),
  };
}

function failedResponse(record, content, fallbackAt, renderOptions) {
  return {
    toast: { type: 'warning', content },
    card: rawCard(renderFailedDecisionCard(record.request, receiptInfoForRecord(record, fallbackAt), renderOptions)),
  };
}

function processingResponse(request, processing, content, targetLabel, renderOptions) {
  return {
    toast: { type: 'info', content },
    card: rawCard(
      renderProcessingDecisionCard(
        request,
        {
          choice_label: processing?.choice_label ?? '所选项',
          at: processing?.started_at,
          targetLabel,
        },
        renderOptions,
      ),
    ),
  };
}

/**
 * @param {object} params
 * @param {Readonly<object>} params.config
 * @param {{checkAndAddMany?: Function, deleteMany?: Function, remove?: Function}} [params.dedupe]
 * @param {import('./hitl-store.mjs').HitlRequestStore} params.hitlStore
 * @param {(payload: object, meta?: object) => Promise<{ok?: boolean, error?: string}>} [params.forwardToWebhook]
 * @param {(args: {messageId: string, card: object}) => Promise<unknown>} [params.patchCard]
 * @param {object} [params.logger]
 * @param {() => string} [params.now]
 * @param {number} [params.processingLeaseMs]
 * @param {object} [params.outboxStore] v0.8.0 outbox injectable (null = disabled)
 * @param {object} [params.auditLog] v0.8.0 audit log injectable (null = disabled)
 * @param {boolean} [params.localHitl] commit card actions locally without webhook
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId] optional channel-specific approver ID validator
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null } | null} [params.channel] optional ChannelAdapter carrying validateApproverId
 */
export function createCardActionHandler({
  config,
  dedupe,
  hitlStore,
  forwardToWebhook,
  patchCard = null,
  logger,
  now = () => new Date().toISOString(),
  processingLeaseMs = DEFAULT_PROCESSING_LEASE_MS,
  outboxStore = null,
  auditLog = null,
  localHitl,
  validateApproverId = undefined,
  channel = null,
}) {
  const resolvedValidateApproverId =
    typeof validateApproverId === 'function'
      ? validateApproverId
      : typeof channel?.validateApproverId === 'function'
        ? channel.validateApproverId
        : undefined;
  const cardRenderOptions = resolvedValidateApproverId ? { validateApproverId: resolvedValidateApproverId } : undefined;
  const isValidApproverEntry = (entry) => {
    if (typeof entry !== 'string') return false;
    if (resolvedValidateApproverId) {
      if (entry.trim() === '' || entry !== entry.trim() || CONTROL_CHAR_RE.test(entry)) {
        return false;
      }
      try {
        return resolvedValidateApproverId(entry) === true;
      } catch {
        return false;
      }
    }
    return isValidFeishuOpenId(entry);
  };
  const effectiveLocalHitl = localHitl === undefined ? config?.localHitl === true : localHitl === true;
  const callbackSecrets = [config?.webhookUrl, config?.appSecret].filter(
    (value) => typeof value === 'string' && value.trim() !== '',
  );
  const sanitizeCallbackError = (error) => {
    const raw = redactSensitiveText(String(error?.message ?? error ?? 'unknown error')).split(/\r?\n/)[0];
    return sanitizeError(new Error(raw), { secrets: callbackSecrets }).message;
  };
  if (
    typeof processingLeaseMs !== 'number' ||
    !Number.isFinite(processingLeaseMs) ||
    !Number.isInteger(processingLeaseMs) ||
    processingLeaseMs <= 0
  ) {
    throw new TypeError('processingLeaseMs must be a positive finite integer.');
  }
  const pending = new Set();
  let idleWaiters = [];

  const settle = (task) => {
    pending.delete(task);
    if (pending.size === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const track = (task) => {
    pending.add(task);
    task.then(
      () => settle(task),
      (error) => {
        logger?.error?.('Unhandled card action background task failure', {
          error: sanitizeCallbackError(error),
        });
        settle(task);
      },
    );
    return task;
  };

  const scheduleAudit = (payload, onError = null) => {
    if (!auditLog) return;
    const hasAsync = typeof auditLog.recordAsync === 'function';
    const hasSync = typeof auditLog.record === 'function';
    if (!hasAsync && !hasSync) return;
    track(
      Promise.resolve()
        .then(() => (hasAsync ? auditLog.recordAsync(payload) : auditLog.record(payload)))
        .catch((error) => {
          if (typeof onError === 'function') onError(error);
        }),
    );
  };

  /**
   * v0.8.0: best-effort audit append for terminal-state responses. Records
   * the locked audit event shape when an audit log is configured; the raw
   * open_id is passed as `actor_open_id` and hashed/masked inside the log.
   */
  const auditTerminal = (record, event, outcome) => {
    scheduleAudit({
      event,
      event_ts: now(),
      request_id: record?.request?.request_id ?? record?.request_id ?? null,
      subject_id: record?.request?.subject_id ?? null,
      execution_id: record?.execution?.execution_id ?? null,
      created_at: record?.request?.created_at ?? record?.created_at ?? null,
      resolved_at: record?.resolution?.resolved_at ?? null,
      reported_at: record?.execution?.reported_at ?? null,
      outcome,
      actor_open_id: record?.resolution?.operator_id ?? null,
      kind: record?.request?.kind ?? null,
      choice_id: record?.resolution?.choice_id ?? null,
      data: {},
    });
  };

  /**
   * B5: safePatch enqueues card_patch compensation with the REAL request id,
   * REAL target state and a deterministic canonical card content hash as
   * card_revision (never Date.now()).
   */
  const cardRevisionOf = (card) => {
    try {
      return createHash('sha256').update(JSON.stringify(card)).digest('hex').slice(0, 16);
    } catch {
      return `rev-${String(Date.now())}`;
    }
  };

  const readExpectedRevision = (requestId) => {
    if (!requestId || typeof hitlStore?.getRevisionState !== 'function') return undefined;
    try {
      const revState = hitlStore.getRevisionState(requestId);
      if (revState?.found && !revState.compacted && Number.isInteger(revState.revision) && revState.revision > 0) {
        return revState.revision;
      }
    } catch {
      // Best-effort revision capture; omit on read failure.
    }
    return undefined;
  };

  const safePatch = async (messageId, card, requestId = null, targetState = 'resolved') => {
    if (typeof patchCard !== 'function' || !messageId) return;
    const effectiveRequestId = requestId ?? card?.request_id ?? null;
    const expectedRevision = readExpectedRevision(effectiveRequestId);
    try {
      await patchCard({ messageId, card });
    } catch (error) {
      logger?.warn?.('Feishu card patch failed (non-fatal)', {
        message_id: messageId,
        error,
      });
      // v0.8.0: enqueue the failed card patch into the outbox so a later
      // drain can retry it. Best-effort — never breaks the callback response.
      if (outboxStore && typeof outboxStore.enqueueUnique === 'function') {
        try {
          const cardRevision = cardRevisionOf(card);
          outboxStore.enqueueUnique('card_patch', {
            request_id: effectiveRequestId,
            message_id: messageId,
            target_state: targetState,
            card_revision: cardRevision,
            payload: {
              messageId,
              card,
              targetState,
              cardRevision,
              ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
            },
          });
        } catch (enqueueError) {
          logger?.warn?.('Failed to enqueue card_patch into outbox', {
            message_id: messageId,
            error: enqueueError?.message ?? String(enqueueError),
          });
        }
      }
    }
  };

  const targetLabel = (typeof config?.targetLabel === 'string' && config.targetLabel.trim()) || 'Agent';

  const TERMINAL_RECORD_STATUSES = new Set(['resolved', 'expired', 'invalidated', 'cancelled', 'applied', 'failed']);

  const deliverInBackground = async ({ request, option, payload, messageId, chatId, resolution, leaseId }) => {
    let committed;
    /** @type {string | null} */
    let webhookDeliveredAt = null;
    const enqueuePostDeliveryReconciliation = () => {
      if (outboxStore && typeof outboxStore.enqueueUnique === 'function') {
        try {
          const entry = outboxStore.enqueueUnique(
            'webhook',
            {
              request_id: payload?.request_id ?? request.request_id,
              execution_id: null,
              payload,
            },
            {
              replacePending: true,
              reconcileDelivered: true,
              webhookDeliveredAt,
            },
          );
          if (
            entry?.state !== 'pending' ||
            typeof entry.webhook_delivered_at !== 'string' ||
            entry.webhook_delivered_at.trim() === ''
          ) {
            logger?.warn?.('Post-delivery webhook reconciliation did not yield a pending delivered outbox entry', {
              request_id: request.request_id,
              outbox_id: entry?.outbox_id ?? null,
              state: entry?.state ?? null,
              webhook_delivered_at: entry?.webhook_delivered_at ?? null,
            });
          }
        } catch (enqueueError) {
          logger?.warn?.('Failed to enqueue post-delivery webhook reconciliation into outbox', {
            request_id: request.request_id,
            error: sanitizeCallbackError(enqueueError),
          });
        }
      }
    };
    if (effectiveLocalHitl) {
      try {
        committed = hitlStore.commitResolved(request.request_id, resolution, {
          lease_id: leaseId,
        });
      } catch (error) {
        logger?.error?.('Failed to commit local card action resolution; request rolled back to pending', {
          request_id: request.request_id,
          choice_id: option.id,
          error: sanitizeCallbackError(error),
        });
        let rolled;
        try {
          rolled = hitlStore.rollbackPending(request.request_id, {
            reason: 'local commit failed',
            lease_id: leaseId,
          });
        } catch (rollbackError) {
          rolled = {
            ok: false,
            reason: sanitizeCallbackError(rollbackError),
          };
          logger?.warn?.('Failed to roll back local card action resolution', {
            request_id: request.request_id,
            error: sanitizeCallbackError(rollbackError),
          });
        }
        if (rolled?.ok) {
          await safePatch(
            messageId,
            renderDecisionCard(request, {
              notice: `⚠️ 投递 ${targetLabel} 失败，请点击重试`,
              ...(cardRenderOptions ?? {}),
            }),
            request.request_id,
            'retry',
          );
        }
        return;
      }
    } else {
      let delivery;
      try {
        // Strict logical decision identity: a retry click after rollback gets a
        // new event_id but must reuse the same key so upstream side effects are
        // not repeated.
        const idempotencyKey = `hitl:${payload?.request_id ?? request.request_id}`;
        delivery = await forwardToWebhook(payload, {
          messageId,
          chatId,
          idempotencyKey,
        });
      } catch (error) {
        delivery = { ok: false, error: error?.message ?? String(error) };
      }

      if (delivery?.ok !== true) {
        const deliveryError = sanitizeCallbackError(delivery?.error ?? 'unknown delivery failure');
        let rolled;
        try {
          rolled = hitlStore.rollbackPending(request.request_id, {
            reason: deliveryError,
            lease_id: leaseId,
          });
        } catch (rollbackError) {
          rolled = {
            ok: false,
            reason: sanitizeCallbackError(rollbackError),
          };
          logger?.warn?.('Failed to roll back webhook card action resolution', {
            request_id: request.request_id,
            error: sanitizeCallbackError(rollbackError),
          });
        }
        logger?.error?.('Failed to forward card action to webhook; request rolled back to pending', {
          request_id: request.request_id,
          choice_id: option.id,
          error: deliveryError,
          rollback: rolled?.ok ? 'pending' : rolled?.reason,
        });
        // v0.8.0: enqueue the failed webhook payload into the outbox so a
        // later drain can retry it. Best-effort — never breaks the callback.
        if (outboxStore && typeof outboxStore.enqueueUnique === 'function') {
          try {
            outboxStore.enqueueUnique(
              'webhook',
              {
                request_id: payload?.request_id ?? request.request_id,
                execution_id: null,
                payload,
              },
              { replacePending: true },
            );
          } catch (error) {
            logger?.warn?.('Failed to enqueue webhook delivery error into outbox', {
              request_id: request.request_id,
              error: sanitizeCallbackError(error),
            });
          }
        }
        if (rolled?.ok) {
          await safePatch(
            messageId,
            renderDecisionCard(request, {
              notice: `⚠️ 投递 ${targetLabel} 失败，请点击重试`,
              ...(cardRenderOptions ?? {}),
            }),
            request.request_id,
            'retry',
          );
        }
        return;
      }
      const rawDeliveredAt = now();
      webhookDeliveredAt =
        typeof rawDeliveredAt === 'string' && rawDeliveredAt.trim() !== '' ? rawDeliveredAt : new Date().toISOString();
      try {
        committed = hitlStore.commitResolved(request.request_id, resolution, {
          lease_id: leaseId,
        });
      } catch (error) {
        logger?.error?.('Card action webhook delivered but failed to commit resolved state', {
          request_id: request.request_id,
          choice_id: option.id,
          error: sanitizeCallbackError(error),
        });
        if (typeof hitlStore.rollbackPending === 'function') {
          try {
            hitlStore.rollbackPending(request.request_id, {
              reason: 'commit resolved failed after webhook delivery',
              lease_id: leaseId,
            });
          } catch (rollbackError) {
            logger?.warn?.('Failed to roll back webhook processing lease after commit error', {
              request_id: request.request_id,
              error: sanitizeCallbackError(rollbackError),
            });
          }
        }
        enqueuePostDeliveryReconciliation();
        await safePatch(
          messageId,
          renderResolvedDecisionCard(request, resolution, cardRenderOptions),
          request.request_id,
          'resolved',
        );
        return;
      }
    }

    if (!committed.ok) {
      const record = committed.record ?? hitlStore.get(request.request_id);
      logger?.warn?.(
        effectiveLocalHitl
          ? 'Card action local commit was refused'
          : 'Card action webhook delivered but commit was refused',
        {
          request_id: request.request_id,
          reason: committed.reason,
          status: record?.status ?? null,
        },
      );
      if (record?.status === 'resolved' && record.resolution) {
        await safePatch(
          messageId,
          renderResolvedDecisionCard(record.request, record.resolution, cardRenderOptions),
          record.request?.request_id ?? request.request_id,
          'resolved',
        );
      } else if (record?.status === 'expired') {
        await safePatch(
          messageId,
          renderExpiredDecisionCard(
            record.request,
            {
              reason: record.expired_reason,
              at: resolution.resolved_at,
            },
            cardRenderOptions,
          ),
          record.request?.request_id ?? request.request_id,
          'expired',
        );
      } else if (record?.status === 'invalidated') {
        await safePatch(
          messageId,
          renderInvalidatedDecisionCard(
            record.request,
            {
              reason: record.invalidated_reason,
              superseded_by: record.superseded_by,
              at: record.invalidated_at,
            },
            cardRenderOptions,
          ),
          record.request?.request_id ?? request.request_id,
          'invalidated',
        );
      } else if (record?.status === 'cancelled') {
        await safePatch(
          messageId,
          renderCancelledDecisionCard(
            record.request,
            {
              reason: record.cancelled_reason,
              at: record.cancelled_at,
            },
            cardRenderOptions,
          ),
          record.request?.request_id ?? request.request_id,
          'cancelled',
        );
      } else if (record?.status === 'applied') {
        await safePatch(
          messageId,
          renderAppliedDecisionCard(
            record.request,
            receiptInfoForRecord(record, resolution.resolved_at),
            cardRenderOptions,
          ),
          record.request?.request_id ?? request.request_id,
          'applied',
        );
      } else if (record?.status === 'failed') {
        await safePatch(
          messageId,
          renderFailedDecisionCard(
            record.request,
            receiptInfoForRecord(record, resolution.resolved_at),
            cardRenderOptions,
          ),
          record.request?.request_id ?? request.request_id,
          'failed',
        );
      } else if (!effectiveLocalHitl && webhookDeliveredAt && !TERMINAL_RECORD_STATUSES.has(record?.status)) {
        enqueuePostDeliveryReconciliation();
      }
      return;
    }

    if (effectiveLocalHitl) {
      logger?.info?.('Resolved agent_hitl_v1 decision locally (local-hitl)', {
        request_id: request.request_id,
        choice_id: option.id,
        message_id: messageId ?? null,
        chat_id: chatId ?? null,
      });
    } else {
      logger?.info?.('Resolved agent_hitl_v1 decision', {
        request_id: request.request_id,
        choice_id: option.id,
        operator_open_id: resolution.operator_id,
        event_id: resolution.event_id,
      });
    }
    // v0.8.0: audit `decision_resolved` when an audit log is configured.
    // B4: use the persisted store record's created_at (never null when the
    // store record carries one).
    if (auditLog && (typeof auditLog.recordAsync === 'function' || typeof auditLog.record === 'function')) {
      let persisted = null;
      try {
        persisted = hitlStore.get(request.request_id);
      } catch (error) {
        logger?.warn?.('Failed to read persisted record for decision_resolved audit event', {
          request_id: request.request_id,
          error: error?.message ?? String(error),
        });
      }
      scheduleAudit(
        {
          event: 'decision_resolved',
          event_ts: now(),
          request_id: request.request_id,
          subject_id: request.subject_id ?? null,
          execution_id: null,
          created_at: persisted?.created_at ?? request.created_at ?? null,
          resolved_at: resolution.resolved_at,
          reported_at: null,
          outcome: 'resolved',
          actor_open_id: resolution.operator_id ?? null,
          kind: request.kind ?? null,
          choice_id: resolution.choice_id ?? null,
          data: {},
        },
        (error) => {
          logger?.warn?.('Failed to record decision_resolved audit event', {
            request_id: request.request_id,
            error: error?.message ?? String(error),
          });
        },
      );
    }
    await safePatch(messageId, renderResolvedDecisionCard(request, resolution, cardRenderOptions), request.request_id);
  };

  /**
   * v0.8.0 Slice 2 (REQ-RA-009): fail-closed card-level authorization —
   * handler step 2.5. Runs AFTER the global allowlist and protocol parse and
   * BEFORE any store mutation, card patch, dedupe write or webhook dispatch.
   * Zero writes; exactly one `unauthorized_attempt` audit append when an
   * auditLog is wired. The toast never echoes the allowlist.
   */
  const rejectUnauthorized = (recordId, actorOpenId) => {
    logger?.warn?.('Feishu card action rejected: actor is not an allowed approver', {
      request_id: recordId,
      operator_open_id: actorOpenId || '(unknown)',
    });
    scheduleAudit({
      event: 'unauthorized_attempt',
      event_ts: now(),
      request_id: recordId,
      subject_id: null,
      execution_id: null,
      created_at: null,
      resolved_at: null,
      reported_at: null,
      outcome: null,
      actor_open_id: actorOpenId ?? null,
      kind: null,
      choice_id: null,
      data: {},
    });
    return toast('warning', '仅指定审批人可操作此决策');
  };

  async function runCardAction(data, state = { dedupeKey: null }) {
    const event = data?.event ?? data ?? {};
    const action = event.action ?? {};
    const operatorOpenId = str(event.operator?.open_id);
    const value = action.value ?? {};
    const requestId = str(value.request_id);
    const eventId = str(data?.header?.event_id) || str(data?.event_id) || '';

    // 1. Fail-closed operator allowlist. Never touches the store or webhook.
    const allowlist = allowlistFor(config);
    if (allowlist.length === 0 || !operatorOpenId || !allowlist.includes(operatorOpenId)) {
      logger?.warn?.('Feishu card action rejected: operator is not in ALLOWED_USER_IDS', {
        operator_open_id: operatorOpenId || '(unknown)',
        request_id: requestId || '(unknown)',
        event_id: eventId || null,
        reason: allowlist.length === 0 ? 'empty_allowlist' : 'not_allowlisted',
      });
      return toast('warning', '无权限操作此决策卡片');
    }

    // 2. Protocol validation (agent_hitl_v1 or legacy orca_hitl_v1).
    const parsedValue = parseActionValue(value);
    if (!parsedValue) {
      if (!value || typeof value !== 'object' || !SUPPORTED_PROTOCOLS.has(value.protocol)) {
        logger?.warn?.('Feishu card action rejected: unsupported protocol', {
          protocol: value?.protocol ?? null,
          request_id: requestId || '(unknown)',
          operator_open_id: operatorOpenId,
        });
        return toast('error', '无法识别的决策协议');
      }
      if (requestId && !REQUEST_ID_RE.test(requestId)) {
        logger?.warn?.('Feishu card action references an invalid request_id', {
          request_id: requestId,
          operator_open_id: operatorOpenId,
          event_id: eventId || null,
        });
        return toast('error', '该决策不存在或已失效');
      }
      return toast('error', '无法识别的决策协议');
    }

    const recordId = parsedValue.request_id;

    // 3. Local state lookup and idempotency checks (all synchronous).
    let record = hitlStore.get(recordId);
    if (!record) {
      logger?.warn?.('Feishu card action references an unknown request_id', {
        request_id: recordId,
        operator_open_id: operatorOpenId,
        event_id: eventId || null,
      });
      return toast('error', '该决策不存在或已失效');
    }

    // 2.5 Card-level authorization (REQ-RA-009): fail-closed BEFORE any
    // store mutation, card patch, dedupe write or webhook dispatch — and
    // before the terminal-state reads below, so an unauthorized click on a
    // resolved card also fails closed instead of leaking the resolution.
    // BLOCK-2 (Codex R1/R2): ANY persisted value !== undefined — including
    // malformed `null` / `[]` / non-array / invalid entries — fails closed
    // immediately (zero writes, exactly one unauthorized_attempt audit event).
    // A persisted `null` is NOT treated as omitted: only an absent field
    // (undefined) means open-chat approval.
    const allowedApprovers = record?.request?.allowed_approvers;
    if (
      allowedApprovers !== undefined &&
      (!Array.isArray(allowedApprovers) ||
        allowedApprovers.length === 0 ||
        allowedApprovers.some((entry) => !isValidApproverEntry(entry)) ||
        !operatorOpenId ||
        !allowedApprovers.includes(operatorOpenId))
    ) {
      return rejectUnauthorized(recordId, operatorOpenId);
    }

    // Receipt states are terminal and locked: return the matching receipt
    // card before dedupe registration so repeated clicks never pollute the
    // dedupe cache, write to the store or forward a webhook.
    if (record.status === 'applied') {
      auditTerminal(record, 'decision_applied', 'applied');
      return appliedResponse(record, '该决策已执行', now(), cardRenderOptions);
    }
    if (record.status === 'failed') {
      auditTerminal(record, 'decision_failed', 'failed');
      return failedResponse(record, '该决策执行失败', now(), cardRenderOptions);
    }

    let duplicate = false;
    if (dedupe && typeof dedupe.checkAndAddMany === 'function' && eventId) {
      const dedupeKey = `card:${eventId}`;
      const added = dedupe.checkAndAddMany([dedupeKey]);
      duplicate = !added;
      if (added) state.dedupeKey = dedupeKey;
    }

    if (record.status === 'resolved') {
      auditTerminal(record, 'decision_resolved', 'resolved');
      return resolvedResponse(record, '该决策已处理', cardRenderOptions);
    }
    if (record.status === 'invalidated') {
      auditTerminal(record, 'decision_invalidated', 'invalidated');
      return invalidatedResponse(record, '该决策已失效（对象版本已更新）', now(), cardRenderOptions);
    }
    if (record.status === 'cancelled') {
      auditTerminal(record, 'decision_cancelled', 'cancelled');
      return cancelledResponse(record, '该决策已取消', now(), cardRenderOptions);
    }
    const storedRevision =
      typeof record.request?.subject_revision === 'string' && record.request.subject_revision.trim() !== ''
        ? record.request.subject_revision.trim()
        : null;
    if (storedRevision !== null && parsedValue.subject_revision !== storedRevision) {
      logger?.warn?.('Feishu card action rejected: subject_revision mismatch', {
        request_id: recordId,
        operator_open_id: operatorOpenId,
        event_id: eventId || null,
      });
      return {
        toast: { type: 'warning', content: '该决策已失效（对象版本已更新）' },
        card: rawCard(
          renderInvalidatedDecisionCard(
            record.request,
            {
              reason: '对象版本已更新',
              at: now(),
            },
            cardRenderOptions,
          ),
        ),
      };
    }
    if (record.status === 'processing') {
      const checkNow = now();
      if (hitlStore.isProcessingStale(record, checkNow, processingLeaseMs)) {
        hitlStore.reclaimStaleProcessing(checkNow, {
          leaseMs: processingLeaseMs,
          requestId: recordId,
        });
        record = hitlStore.get(recordId) ?? record;
      }
    }
    if (record.status === 'processing') {
      return processingResponse(
        record.request,
        record.processing,
        '⏳ 正在处理中，请勿重复点击',
        targetLabel,
        cardRenderOptions,
      );
    }
    if (record.status === 'expired' || (record.status === 'pending' && hitlStore.isExpired(record, now()))) {
      let current = record;
      if (record.status !== 'expired') {
        const marked = hitlStore.markExpired(recordId, '该决策已超过有效期', now());
        if (marked.reason === 'processing' && marked.record) {
          return processingResponse(
            marked.record.request,
            marked.record.processing,
            '⏳ 正在处理中，请勿重复点击',
            targetLabel,
            cardRenderOptions,
          );
        }
        if (marked.record) current = marked.record;
      }
      auditTerminal(current, 'decision_expired', 'expired');
      return expiredResponse(current, '该决策已处理或已失效', now(), cardRenderOptions);
    }
    if (duplicate) {
      return toast('warning', '该操作正在处理中，请稍候');
    }

    // 4. Parse the selected option from button or form payloads.
    if (!parsedValue.choice_id && !action?.form_value) {
      return toast('error', '无法识别的决策协议');
    }
    const choiceId = extractChoiceId(parsedValue, action);
    if (!choiceId) return toast('error', '请先选择一个选项');
    const option = (record.request.options ?? []).find((entry) => entry.id === choiceId);
    if (!option) {
      logger?.warn?.('Feishu card action has an unknown choice_id', {
        request_id: recordId,
        choice_id: choiceId,
        operator_open_id: operatorOpenId,
      });
      return toast('error', '选项无效，请刷新卡片后重试');
    }

    const inputText = extractInputText(action);
    const triggeredAt = now();
    const context = event.context ?? {};
    const messageId = str(context.open_message_id) || str(record.message_id) || '';
    const chatId = str(context.open_chat_id) || str(record.chat_id) || '';
    const request = record.request;

    // 5. Atomic in-flight reservation. A second click can never double-deliver.
    const begun = hitlStore.beginProcessing(
      recordId,
      {
        operator_id: operatorOpenId,
        event_id: eventId || null,
        choice_id: option.id,
        choice_label: option.label,
        input_text: inputText,
        started_at: triggeredAt,
      },
      triggeredAt,
    );
    if (!begun.ok) {
      if (begun.reason === 'already_resolved' && begun.record) {
        return resolvedResponse(begun.record, '该决策已处理', cardRenderOptions);
      }
      if (begun.reason === 'expired' && begun.record) {
        return expiredResponse(begun.record, '该决策已处理或已失效', triggeredAt, cardRenderOptions);
      }
      if (begun.reason === 'already_processing' && begun.record) {
        return processingResponse(
          begun.record.request,
          begun.record.processing,
          '⏳ 正在处理中，请勿重复点击',
          targetLabel,
          cardRenderOptions,
        );
      }
      if (begun.reason === 'invalidated' && begun.record) {
        return invalidatedResponse(begun.record, '该决策已失效（对象版本已更新）', triggeredAt, cardRenderOptions);
      }
      if (begun.reason === 'cancelled' && begun.record) {
        return cancelledResponse(begun.record, '该决策已取消', triggeredAt, cardRenderOptions);
      }
      if (begun.reason === 'already_applied' && begun.record) {
        return appliedResponse(begun.record, '该决策已执行', triggeredAt, cardRenderOptions);
      }
      if (begun.reason === 'already_failed' && begun.record) {
        return failedResponse(begun.record, '该决策执行失败', triggeredAt, cardRenderOptions);
      }
      return toast('error', '该决策不存在或已失效');
    }

    const resolution = {
      choice_id: option.id,
      choice_label: option.label,
      input_text: inputText,
      operator_id: operatorOpenId,
      resolved_at: triggeredAt,
      event_id: eventId || null,
    };
    const payload = {
      event_type: 'card.action.trigger',
      protocol: PROTOCOL_VERSION,
      request_id: request.request_id,
      source_bot: request.source_bot,
      goal_id: request.goal_id ?? null,
      item_id: request.item_id ?? null,
      subject_id: request.subject_id ?? null,
      subject_revision: request.subject_revision ?? null,
      choice_id: option.id,
      choice_label: option.label,
      choice_payload: option.payload ?? null,
      input_text: inputText,
      operator_open_id: operatorOpenId,
      event_id: eventId,
      triggered_at: triggeredAt,
    };

    const leaseId = begun.record?.processing?.lease_id ?? null;

    // 6. Fast ACK: return a locked "submitted" card now, deliver in background.
    track(
      deliverInBackground({
        request,
        option,
        payload,
        messageId,
        chatId,
        resolution,
        leaseId,
      }),
    );

    return {
      toast: { type: 'info', content: `已收到选择，正在同步至 ${targetLabel}…` },
      card: rawCard(
        renderProcessingDecisionCard(
          request,
          {
            choice_label: option.label,
            at: triggeredAt,
            targetLabel,
          },
          cardRenderOptions,
        ),
      ),
    };
  }

  async function handleCardAction(data) {
    const state = { dedupeKey: null };
    try {
      return await runCardAction(data, state);
    } catch (error) {
      if (isStoreBusyError(error)) {
        if (state.dedupeKey && dedupe) {
          if (typeof dedupe.deleteMany === 'function') {
            try {
              dedupe.deleteMany([state.dedupeKey]);
            } catch {
              // Dedupe release is best-effort during busy degradation.
            }
          } else if (typeof dedupe.remove === 'function') {
            try {
              dedupe.remove(state.dedupeKey);
            } catch {
              // Dedupe release is best-effort during busy degradation.
            }
          }
        }
        logger?.warn?.('Feishu card action deferred: HITL store busy', {
          error: error?.message ?? String(error),
          dedupe_released: Boolean(state.dedupeKey),
        });
        return toast('warning', '系统繁忙，请稍后重试');
      }
      throw error;
    }
  }

  handleCardAction.pending = pending;
  handleCardAction.waitForIdle = async () => {
    while (pending.size > 0) {
      await Promise.allSettled([...pending]);
    }
  };
  return handleCardAction;
}
