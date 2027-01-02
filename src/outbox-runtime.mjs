/**
 * Shared outbox runtime: unified delivery dispatch (`createOutboxDeliverer`)
 * and single-flight periodic scheduling (`createOutboxScheduler`) for both the
 * WebSocket bridge daemon and the manual CLI `--outbox-drain` command.
 *
 * Keeps `src/bridge.mjs` and `src/decision-send.mjs` free of duplicated
 * delivery logic and scheduler state, with zero circular imports.
 */

import { createOutboxWorker } from './outbox-worker.mjs';
import { forwardWebhook, WEBHOOK_TIMEOUT_MS } from './adapters/webhook.mjs';
import { sanitizeError } from './error-redact.mjs';
import { renderResolvedDecisionCard } from './hitl-card.mjs';

export const DEFAULT_OUTBOX_DRAIN_MS = 5_000;
export const DEFAULT_OUTBOX_COMPACT_MS = 3_600_000;
const DEFAULT_SYNC_METHOD_SYMBOL = Symbol.for('agent-lark-ui.outbox.defaultSyncMethod');

function shouldUseAsyncMethod(store, syncName, asyncName) {
  if (typeof store?.[asyncName] !== 'function') return false;
  const syncFn = store?.[syncName];
  if (typeof syncFn === 'function' && !syncFn[DEFAULT_SYNC_METHOD_SYMBOL]) {
    return false;
  }
  return true;
}

// Reasons from HitlRequestStore lease/commit calls that represent a durable
// terminal decision (safe to skip pre-delivery outbox webhook replay) versus
// transient contention that must be retried.
const TERMINAL_HITL_REASONS = new Set([
  'already_resolved',
  'already_applied',
  'already_failed',
  'already_expired',
  'expired',
  'invalidated',
  'cancelled',
  'compacted',
  'resolved',
  'applied',
  'failed',
  'not_found',
]);
// Post-2xx terminal reasons that represent an already-resolved decision
// (safe idempotent skip after upstream webhook HTTP 2xx).
const POST_2XX_IDEMPOTENT_REASONS = new Set([
  'already_resolved',
  'already_applied',
  'already_failed',
  'resolved',
  'applied',
  'failed',
  'compacted',
]);
// Post-2xx terminal reasons that conflict with an already-delivered upstream
// HTTP 2xx approval and must fail loudly rather than silently skipping.
const POST_2XX_CONFLICT_TERMINAL_REASONS = new Set(['expired', 'already_expired', 'invalidated', 'cancelled']);
const TRANSIENT_HITL_CONFLICT_REASONS = new Set(['conflict', 'revision_conflict']);

// Monotonic state rank for card_patch replay checks. Higher ranks must never
// be overwritten by lower-rank delayed patches, and distinct Rank 3 terminal
// branches must never overwrite each other.
const CARD_PATCH_STATE_RANK = Object.freeze({
  pending: 0,
  retry: 0,
  processing: 1,
  resolved: 2,
  applied: 3,
  failed: 3,
  expired: 3,
  invalidated: 3,
  cancelled: 3,
  compacted: 3,
});

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function parseOptionalPositiveInt(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  const trimmed = nonEmptyString(value);
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalNonNegativeInt(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  const trimmed = nonEmptyString(value);
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function isProcessingLeaseStale(hitlStore, record) {
  if (typeof hitlStore?.isProcessingStale === 'function') {
    return hitlStore.isProcessingStale(record);
  }
  const leaseExpiresMs = Date.parse(record?.processing?.lease_expires_at ?? '');
  if (Number.isFinite(leaseExpiresMs)) {
    return Date.now() >= leaseExpiresMs;
  }
  return false;
}

function readHitlRevisionState(hitlStore, requestId) {
  if (!hitlStore || !requestId) return null;
  if (typeof hitlStore.getRevisionState === 'function') {
    return hitlStore.getRevisionState(requestId);
  }
  if (typeof hitlStore.get === 'function') {
    const record = hitlStore.get(requestId);
    if (!record) {
      return { found: false, compacted: false, revision: 0, record: null };
    }
    return { found: true, compacted: false, revision: 0, record };
  }
  return null;
}

function readExpectedRevision(hitlStore, requestId) {
  if (!hitlStore || !requestId || typeof hitlStore.getRevisionState !== 'function') return undefined;
  try {
    const state = hitlStore.getRevisionState(requestId);
    if (state?.found && !state.compacted && Number.isInteger(state.revision) && state.revision > 0) {
      return state.revision;
    }
  } catch {
    // Best-effort revision capture; omit on read error.
  }
  return undefined;
}

function evaluateCardPatchMonotonicity({
  hitlStore,
  requestId,
  messageId,
  targetState,
  expectedRevision,
  logger,
  delivererSecrets,
}) {
  if (!hitlStore || !requestId) return null;
  let storeState;
  try {
    storeState = readHitlRevisionState(hitlStore, requestId);
  } catch (error) {
    const safeErr = sanitizeError(error, { secrets: delivererSecrets });
    logger?.warn?.('Outbox card_patch pre-delivery store check failed', {
      request_id: requestId,
      message_id: messageId,
      error: safeErr,
    });
    return { ok: false, error: safeErr.message };
  }
  if (!storeState?.found) return null;

  if (storeState.compacted) {
    logger?.info?.('Skipping stale outbox card_patch for compacted decision', {
      request_id: requestId,
      message_id: messageId,
      target_state: targetState || null,
      status: 'compacted',
      reason: 'status_compacted',
    });
    return { ok: true, skipped: true, reason: 'status_compacted' };
  }

  const record = storeState.record;
  if (record?.message_id && record.message_id !== messageId) {
    logger?.info?.('Skipping stale outbox card_patch for mismatched message_id', {
      request_id: requestId,
      message_id: messageId,
      store_message_id: record.message_id,
      target_state: targetState || null,
      status: record.status ?? null,
      reason: 'message_id_mismatch',
    });
    return { ok: true, skipped: true, reason: 'message_id_mismatch' };
  }

  const currentStatus = nonEmptyString(record?.status);
  if (targetState === 'retry' && currentStatus === 'processing' && !isProcessingLeaseStale(hitlStore, record)) {
    logger?.info?.('Deferring outbox card_patch delivery while decision processing lease is active', {
      request_id: requestId,
      message_id: messageId,
      target_state: targetState,
      status: currentStatus,
      reason: 'decision_processing_lease_active',
    });
    return { ok: false, deferred: true, reason: 'decision_processing_lease_active' };
  }

  const targetRank = targetState ? CARD_PATCH_STATE_RANK[targetState] : undefined;
  const currentRank = currentStatus ? CARD_PATCH_STATE_RANK[currentStatus] : undefined;
  if (targetRank !== undefined && currentRank !== undefined) {
    if (targetRank < currentRank || (targetRank === 3 && currentRank === 3 && targetState !== currentStatus)) {
      logger?.info?.('Skipping stale outbox card_patch for advanced decision state', {
        request_id: requestId,
        message_id: messageId,
        target_state: targetState,
        status: currentStatus,
        reason: `status_${currentStatus}`,
      });
      return { ok: true, skipped: true, reason: `status_${currentStatus}` };
    }
  }

  if (
    expectedRevision !== undefined &&
    Number.isInteger(storeState.revision) &&
    storeState.revision > expectedRevision
  ) {
    logger?.info?.('Skipping stale outbox card_patch for superseded revision', {
      request_id: requestId,
      message_id: messageId,
      target_state: targetState || null,
      status: currentStatus || null,
      expected_revision: expectedRevision,
      current_revision: storeState.revision,
      reason: 'revision_superseded',
    });
    return { ok: true, skipped: true, reason: 'revision_superseded' };
  }

  return null;
}

/**
 * Create a unified outbox entry deliverer supporting `webhook` and `card_patch`
 * entries.
 *
 * Precedence for webhook settings: explicit option > env override > config >
 * safe default. Never fabricates `{ ok: true }` when endpoints or credentials
 * are missing.
 */
export function createOutboxDeliverer({
  config = null,
  env = null,
  client = null,
  feishuClient = null,
  sdk = null,
  fetchImpl = undefined,
  logger = null,
  hitlStore = null,
  outboxStore = null,
  patchCard = null,
  webhookUrl = undefined,
  webhookFormat = undefined,
  webhookTimeoutMs = undefined,
  webhookMaxRetries = undefined,
  feishuApiTimeoutMs = undefined,
  validateApproverId = undefined,
  channel = null,
} = {}) {
  const resolvedValidateApproverId =
    typeof validateApproverId === 'function'
      ? validateApproverId
      : typeof channel?.validateApproverId === 'function'
        ? channel.validateApproverId
        : undefined;
  const cardRenderOptions = resolvedValidateApproverId ? { validateApproverId: resolvedValidateApproverId } : undefined;
  const resolvedWebhookUrl =
    nonEmptyString(webhookUrl) || nonEmptyString(env?.AGENT_WEBHOOK_URL) || nonEmptyString(config?.webhookUrl);

  const resolvedWebhookFormat = (
    nonEmptyString(webhookFormat) ||
    nonEmptyString(env?.AGENT_WEBHOOK_FORMAT) ||
    nonEmptyString(env?.WEBHOOK_FORMAT) ||
    nonEmptyString(config?.webhookFormat) ||
    'generic'
  ).toLowerCase();

  const resolvedTimeoutMs =
    parseOptionalPositiveInt(webhookTimeoutMs) ??
    parseOptionalPositiveInt(env?.AGENT_WEBHOOK_TIMEOUT_MS) ??
    parseOptionalPositiveInt(env?.WEBHOOK_TIMEOUT_MS) ??
    parseOptionalPositiveInt(config?.webhookTimeoutMs) ??
    WEBHOOK_TIMEOUT_MS;

  const resolvedMaxRetries =
    parseOptionalNonNegativeInt(webhookMaxRetries) ??
    parseOptionalNonNegativeInt(env?.AGENT_WEBHOOK_MAX_RETRIES) ??
    parseOptionalNonNegativeInt(env?.WEBHOOK_MAX_RETRIES) ??
    parseOptionalNonNegativeInt(config?.webhookMaxRetries);

  const resolvedAppId =
    nonEmptyString(env?.LARK_APP_ID) || nonEmptyString(env?.FEISHU_APP_ID) || nonEmptyString(config?.appId);

  const resolvedAppSecret =
    nonEmptyString(env?.LARK_APP_SECRET) || nonEmptyString(env?.FEISHU_APP_SECRET) || nonEmptyString(config?.appSecret);

  const resolvedFeishuDomain = config?.feishuDomain ?? 'feishu';
  const resolvedFeishuApiTimeoutMs =
    parseOptionalPositiveInt(feishuApiTimeoutMs) ??
    parseOptionalPositiveInt(env?.FEISHU_API_TIMEOUT_MS) ??
    parseOptionalPositiveInt(env?.AGENT_FEISHU_API_TIMEOUT_MS) ??
    parseOptionalPositiveInt(config?.feishuApiTimeoutMs);
  const delivererSecrets = [resolvedWebhookUrl, resolvedAppSecret].filter(Boolean);

  let cachedClient = client ?? feishuClient ?? null;

  async function resolveFeishuClient() {
    if (cachedClient) return { ok: true, client: cachedClient };
    if (!resolvedAppId || !resolvedAppSecret) {
      return {
        ok: false,
        error: 'Feishu credentials missing (LARK_APP_ID / LARK_APP_SECRET)',
      };
    }
    try {
      const { loadSdk, createFeishuClient } = await import('./sdk.mjs');
      const resolvedSdk = sdk ?? (await loadSdk());
      cachedClient = createFeishuClient(resolvedSdk, {
        appId: resolvedAppId,
        appSecret: resolvedAppSecret,
        logLevel: 'silent',
        feishuDomain: resolvedFeishuDomain,
        ...(resolvedFeishuApiTimeoutMs !== undefined ? { feishuApiTimeoutMs: resolvedFeishuApiTimeoutMs } : {}),
      });
      return { ok: true, client: cachedClient };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  async function lockResolvedCard(resolvedRecord, requestId, resolution) {
    if (!resolvedRecord?.message_id || !resolvedRecord?.request) return;
    const expectedRevision = readExpectedRevision(hitlStore, requestId);
    let lockedCard = null;
    try {
      lockedCard = renderResolvedDecisionCard(resolvedRecord.request, resolution, cardRenderOptions);
      if (typeof patchCard === 'function') {
        await patchCard({ messageId: resolvedRecord.message_id, card: lockedCard });
      } else {
        const resolved = await resolveFeishuClient();
        if (!resolved.ok) {
          throw new Error(resolved.error);
        }
        const response = await resolved.client.im.message.patch({
          path: { message_id: resolvedRecord.message_id },
          data: { content: JSON.stringify(lockedCard) },
        });
        if (response && typeof response.code === 'number' && response.code !== 0) {
          throw new Error(`message patch API returned code ${response.code}`);
        }
      }
    } catch (patchError) {
      logger?.warn?.('Outbox webhook reconciled store, but failed to lock card', {
        request_id: requestId,
        error: sanitizeError(patchError, { secrets: delivererSecrets }),
      });
      if (lockedCard && outboxStore && typeof outboxStore.enqueueUnique === 'function') {
        try {
          outboxStore.enqueueUnique('card_patch', {
            request_id: requestId,
            message_id: resolvedRecord.message_id,
            target_state: 'resolved',
            card_revision: resolution.event_id ?? resolution.resolved_at,
            payload: {
              messageId: resolvedRecord.message_id,
              card: lockedCard,
              ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
            },
          });
        } catch (enqueueError) {
          logger?.warn?.('Outbox webhook reconciled store, but failed to enqueue card_patch retry', {
            request_id: requestId,
            message_id: resolvedRecord.message_id,
            error: sanitizeError(enqueueError, { secrets: delivererSecrets }),
          });
        }
      }
    }
  }

  /**
   * @param {any} entry
   * @param {{ signal?: AbortSignal }} [options]
   */
  return async function deliverOutboxEntry(entry, { signal } = {}) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: 'invalid outbox entry' };
    }

    if (entry.kind === 'webhook') {
      if (signal?.aborted) {
        return { ok: false, deferred: true, reason: 'aborted', error: 'outbox delivery aborted' };
      }
      const existingWebhookDeliveredAt = nonEmptyString(entry.webhook_delivered_at) || null;
      if (!existingWebhookDeliveredAt && !resolvedWebhookUrl) {
        return { ok: false, error: 'no webhook endpoint configured (AGENT_WEBHOOK_URL)' };
      }
      const payload = entry.payload ?? {};
      const requestId = entry.identity?.request_id ?? payload?.request_id ?? null;
      const resolution =
        typeof payload.choice_id === 'string' && payload.choice_id !== ''
          ? {
              choice_id: payload.choice_id,
              choice_label: payload.choice_label ?? payload.choice_id,
              input_text: payload.input_text ?? '',
              operator_id: payload.operator_open_id ?? payload.operator_id ?? null,
              resolved_at: payload.triggered_at ?? new Date().toISOString(),
              event_id: payload.event_id ?? null,
            }
          : null;

      // Post-2xx reconciliation path: the upstream webhook already succeeded
      // before expires_at. Bypass beginProcessing (which would expire pending
      // records against the live clock) and reconcile atomically.
      if (existingWebhookDeliveredAt) {
        const webhookDeliveredAt = existingWebhookDeliveredAt;
        logger?.info?.(
          'Skipping duplicate webhook POST for already-delivered outbox entry; reconciling HITL store directly',
          {
            request_id: requestId,
            webhook_delivered_at: webhookDeliveredAt,
          },
        );
        if (!hitlStore || !requestId || !resolution) {
          return { ok: true };
        }
        if (typeof hitlStore.reconcileDelivered === 'function') {
          let reconciled;
          try {
            reconciled = hitlStore.reconcileDelivered(requestId, resolution);
          } catch (reconcileError) {
            const safeErr = sanitizeError(reconcileError, { secrets: delivererSecrets });
            logger?.warn?.('Outbox webhook delivered, but store reconciliation failed', {
              request_id: requestId,
              webhook_delivered_at: webhookDeliveredAt,
              error: safeErr,
            });
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: safeErr.message,
            };
          }
          if (reconciled?.ok === true) {
            const resolvedRecord =
              reconciled.record ?? (typeof hitlStore.get === 'function' ? hitlStore.get(requestId) : null);
            await lockResolvedCard(resolvedRecord, requestId, resolution);
            return { ok: true };
          }
          const reason = reconciled?.reason ?? 'unknown';
          if (reason === 'already_processing') {
            logger?.info?.('Deferring post-2xx outbox reconciliation while decision processing lease is active', {
              request_id: requestId,
              status: reconciled?.record?.status ?? 'processing',
              webhook_delivered_at: webhookDeliveredAt,
            });
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: 'decision processing lease active',
            };
          }
          if (reason === 'not_found') {
            return { ok: true };
          }
          if (POST_2XX_IDEMPOTENT_REASONS.has(reason)) {
            const status = reconciled?.record?.status ?? reason;
            logger?.info?.('Skipping post-2xx outbox reconciliation for already-resolved decision', {
              request_id: requestId,
              status,
              reason,
              webhook_delivered_at: webhookDeliveredAt,
            });
            return { ok: true, skipped: true, reason: `status_${status}` };
          }
          if (POST_2XX_CONFLICT_TERMINAL_REASONS.has(reason)) {
            const status = reconciled?.record?.status ?? reason;
            const safeErr = sanitizeError(
              new Error(`post-2xx reconciliation conflict: decision is ${status} (${reason})`),
              { secrets: delivererSecrets },
            );
            logger?.error?.('Post-2xx outbox reconciliation conflicted with terminal decision state', {
              request_id: requestId,
              status,
              reason,
              webhook_delivered_at: webhookDeliveredAt,
              error: safeErr,
            });
            return {
              ok: false,
              webhookDeliveredAt,
              error: safeErr.message,
            };
          }
          if (TRANSIENT_HITL_CONFLICT_REASONS.has(reason)) {
            logger?.info?.('Deferring post-2xx outbox reconciliation after transient store conflict', {
              request_id: requestId,
              reason,
              webhook_delivered_at: webhookDeliveredAt,
            });
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: `decision reconciliation conflict (${reason})`,
            };
          }
          const safeErr = sanitizeError(new Error(`decision reconciliation not applied (${reason})`), {
            secrets: delivererSecrets,
          });
          logger?.warn?.('Post-2xx outbox reconciliation did not apply', {
            request_id: requestId,
            reason,
            webhook_delivered_at: webhookDeliveredAt,
            error: safeErr,
          });
          return {
            ok: false,
            deferred: true,
            webhookDeliveredAt,
            error: safeErr.message,
          };
        }

        // Legacy/mock store fallback without reconcileDelivered: never invoke
        // beginProcessing (which can mutate pending records to expired).
        let existing = null;
        if (typeof hitlStore.get === 'function') {
          try {
            existing = hitlStore.get(requestId);
          } catch (readError) {
            const safeErr = sanitizeError(readError, { secrets: delivererSecrets });
            logger?.warn?.('Outbox post-2xx store read failed', {
              request_id: requestId,
              webhook_delivered_at: webhookDeliveredAt,
              error: safeErr,
            });
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: safeErr.message,
            };
          }
          if (!existing) {
            return { ok: true };
          }
          if (existing.status === 'processing' && !isProcessingLeaseStale(hitlStore, existing)) {
            logger?.info?.('Deferring post-2xx outbox reconciliation while decision processing lease is active', {
              request_id: requestId,
              status: existing.status,
              webhook_delivered_at: webhookDeliveredAt,
            });
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: 'decision processing lease active',
            };
          }
          if (POST_2XX_IDEMPOTENT_REASONS.has(existing.status)) {
            logger?.info?.('Skipping post-2xx outbox reconciliation for already-resolved decision', {
              request_id: requestId,
              status: existing.status,
              webhook_delivered_at: webhookDeliveredAt,
            });
            return { ok: true, skipped: true, reason: `status_${existing.status}` };
          }
          if (POST_2XX_CONFLICT_TERMINAL_REASONS.has(existing.status)) {
            const safeErr = sanitizeError(
              new Error(`post-2xx reconciliation conflict: decision is ${existing.status}`),
              { secrets: delivererSecrets },
            );
            logger?.error?.('Post-2xx outbox reconciliation conflicted with terminal decision state', {
              request_id: requestId,
              status: existing.status,
              webhook_delivered_at: webhookDeliveredAt,
              error: safeErr,
            });
            return {
              ok: false,
              webhookDeliveredAt,
              error: safeErr.message,
            };
          }
        }

        if (typeof hitlStore.commitResolved !== 'function') {
          return { ok: true };
        }
        const canReconcile =
          !existing ||
          existing.status === 'pending' ||
          (existing.status === 'processing' && isProcessingLeaseStale(hitlStore, existing));
        if (!canReconcile) {
          return { ok: true, skipped: true, reason: `status_${existing.status}` };
        }
        let committed = null;
        try {
          committed = hitlStore.commitResolved(requestId, resolution);
        } catch (reconcileError) {
          const safeErr = sanitizeError(reconcileError, { secrets: delivererSecrets });
          logger?.warn?.('Outbox webhook delivered, but store reconciliation failed', {
            request_id: requestId,
            webhook_delivered_at: webhookDeliveredAt,
            error: safeErr,
          });
          return {
            ok: false,
            deferred: true,
            webhookDeliveredAt,
            error: safeErr.message,
          };
        }
        if (committed?.ok !== true) {
          const reason = committed?.reason ?? 'unknown';
          if (POST_2XX_IDEMPOTENT_REASONS.has(reason) || reason === 'not_found') {
            logger?.info?.('Skipping post-2xx outbox reconciliation for already-resolved decision', {
              request_id: requestId,
              reason,
              webhook_delivered_at: webhookDeliveredAt,
            });
            return { ok: true, skipped: true, reason: `commit_${reason}` };
          }
          if (POST_2XX_CONFLICT_TERMINAL_REASONS.has(reason)) {
            const status = committed?.record?.status ?? reason;
            const safeErr = sanitizeError(
              new Error(`post-2xx reconciliation conflict: decision is ${status} (${reason})`),
              { secrets: delivererSecrets },
            );
            logger?.error?.('Post-2xx outbox reconciliation conflicted with terminal decision state', {
              request_id: requestId,
              status,
              reason,
              webhook_delivered_at: webhookDeliveredAt,
              error: safeErr,
            });
            return {
              ok: false,
              webhookDeliveredAt,
              error: safeErr.message,
            };
          }
          const safeErr = sanitizeError(new Error(`decision commit not applied (${reason})`), {
            secrets: delivererSecrets,
          });
          logger?.warn?.('Outbox webhook delivered, but decision commit did not apply', {
            request_id: requestId,
            reason,
            webhook_delivered_at: webhookDeliveredAt,
            error: safeErr,
          });
          return {
            ok: false,
            deferred: true,
            webhookDeliveredAt,
            error: safeErr.message,
          };
        }
        const resolvedRecord =
          committed.record ?? existing ?? (typeof hitlStore.get === 'function' ? hitlStore.get(requestId) : null);
        await lockResolvedCard(resolvedRecord, requestId, resolution);
        return { ok: true };
      }

      let acquiredLeaseId = null;
      let leasedRecord = null;
      /** @type {'none' | 'acquired' | 'untracked' | 'legacy'} */
      let leaseAcquisition = 'none';

      // Acquire a HitlRequestStore processing lease BEFORE forwarding the
      // webhook so outbox replay and live card clicks are serialized on the
      // same request_id with zero in-flight split-brain window.
      if (hitlStore && requestId) {
        if (typeof hitlStore.beginProcessing !== 'function') {
          leaseAcquisition = 'legacy';
        }
        if (typeof hitlStore.beginProcessing === 'function') {
          try {
            const begun = hitlStore.beginProcessing(requestId, {
              operator_id: resolution?.operator_id ?? null,
              event_id: resolution?.event_id ?? null,
              choice_id: resolution?.choice_id ?? null,
              choice_label: resolution?.choice_label ?? null,
              input_text: resolution?.input_text ?? '',
            });
            if (begun?.ok) {
              acquiredLeaseId = begun.record?.processing?.lease_id ?? null;
              leasedRecord = begun.record ?? null;
              leaseAcquisition = 'acquired';
            } else if (begun?.reason === 'already_processing') {
              logger?.info?.('Deferring outbox webhook delivery while decision processing lease is active', {
                request_id: requestId,
                status: begun.record?.status ?? 'processing',
              });
              return { ok: false, deferred: true, error: 'decision processing lease active' };
            } else if (begun?.reason === 'not_found') {
              // Untracked decision: proceed with webhook delivery without a lease.
              leaseAcquisition = 'untracked';
            } else if (TERMINAL_HITL_REASONS.has(begun?.reason)) {
              const status = begun?.record?.status ?? begun?.reason ?? 'unknown';
              logger?.info?.('Skipping stale outbox webhook delivery for non-pending decision', {
                request_id: requestId,
                status,
              });
              return { ok: true, skipped: true, reason: `status_${status}` };
            } else if (TRANSIENT_HITL_CONFLICT_REASONS.has(begun?.reason)) {
              logger?.info?.('Deferring outbox webhook delivery after transient processing lease conflict', {
                request_id: requestId,
                reason: begun.reason,
              });
              return {
                ok: false,
                deferred: true,
                error: `decision processing lease conflict (${begun.reason})`,
              };
            } else {
              const reason = begun?.reason ?? 'unknown';
              logger?.warn?.('Outbox webhook processing lease acquisition was inconclusive', {
                request_id: requestId,
                reason,
              });
              return { ok: false, error: `processing lease acquisition failed: ${reason}` };
            }
          } catch (error) {
            const safeErr = sanitizeError(error, { secrets: delivererSecrets });
            logger?.warn?.('Outbox webhook processing lease acquisition failed', {
              request_id: requestId,
              error: safeErr,
            });
            return { ok: false, error: safeErr.message };
          }
        } else if (typeof hitlStore.get === 'function') {
          try {
            const existing = hitlStore.get(requestId);
            if (existing) {
              if (existing.status === 'processing') {
                if (!isProcessingLeaseStale(hitlStore, existing)) {
                  logger?.info?.('Deferring outbox webhook delivery while decision processing lease is active', {
                    request_id: requestId,
                    status: existing.status,
                  });
                  return { ok: false, deferred: true, error: 'decision processing lease active' };
                }
              } else if (existing.status !== 'pending') {
                logger?.info?.('Skipping stale outbox webhook delivery for non-pending decision', {
                  request_id: requestId,
                  status: existing.status,
                });
                return { ok: true, skipped: true, reason: `status_${existing.status}` };
              }
            }
          } catch (error) {
            logger?.warn?.('Outbox webhook pre-delivery store check failed', {
              request_id: requestId,
              error: sanitizeError(error, { secrets: delivererSecrets }),
            });
          }
        }
      }

      const releaseLease = (reason) => {
        if (acquiredLeaseId === null || typeof hitlStore?.rollbackPending !== 'function') return;
        try {
          hitlStore.rollbackPending(requestId, {
            reason,
            lease_id: acquiredLeaseId,
          });
        } catch (rollbackError) {
          logger?.warn?.('Outbox webhook failed to roll back processing lease', {
            request_id: requestId,
            error: sanitizeError(rollbackError, { secrets: delivererSecrets }),
          });
        }
      };

      const idempotencyKey = requestId ? `hitl:${requestId}` : undefined;
      /** @type {string | null} */
      let webhookDeliveredAt = null;
      try {
        /** @type {any} */
        const result = await forwardWebhook({
          url: resolvedWebhookUrl,
          payload,
          format: resolvedWebhookFormat,
          timeoutMs: resolvedTimeoutMs,
          ...(resolvedMaxRetries !== undefined ? { maxRetries: resolvedMaxRetries } : {}),
          idempotencyKey,
          ...(signal ? { signal } : {}),
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(logger ? { logger } : {}),
        });
        const ok =
          result &&
          typeof result === 'object' &&
          (result.ok === true || (Number.isInteger(result.status) && result.status >= 200 && result.status < 300));
        if (!ok) {
          const deliveryError = result?.error ?? `webhook returned status ${result?.status ?? 'unknown'}`;
          releaseLease(deliveryError);
          return {
            ok: false,
            error: deliveryError,
          };
        }
        webhookDeliveredAt = new Date().toISOString();

        // Reconcile HitlRequestStore using the held lease_id and lock the card
        // so agent, store, and card stay consistent after replay succeeds.
        if (hitlStore && requestId && resolution && typeof hitlStore.commitResolved === 'function') {
          let committed = null;
          let attemptedCommit = false;
          try {
            if (acquiredLeaseId !== null) {
              attemptedCommit = true;
              committed = hitlStore.commitResolved(requestId, resolution, {
                lease_id: acquiredLeaseId,
              });
            } else if (typeof hitlStore.beginProcessing !== 'function') {
              const current = typeof hitlStore.get === 'function' ? hitlStore.get(requestId) : null;
              const canReconcile =
                current &&
                (current.status === 'pending' ||
                  (current.status === 'processing' && isProcessingLeaseStale(hitlStore, current)));
              if (canReconcile) {
                attemptedCommit = true;
                leasedRecord = current;
                committed = hitlStore.commitResolved(requestId, resolution);
              }
            } else if (leaseAcquisition === 'acquired') {
              logger?.warn?.('Outbox webhook acquired a processing lease without a lease_id', {
                request_id: requestId,
              });
              return {
                ok: false,
                deferred: true,
                webhookDeliveredAt,
                error: 'processing lease missing lease_id',
              };
            }
          } catch (reconcileError) {
            logger?.warn?.('Outbox webhook delivered, but store reconciliation failed', {
              request_id: requestId,
              error: sanitizeError(reconcileError, { secrets: delivererSecrets }),
            });
            releaseLease('store reconciliation failed after webhook delivery');
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: 'store reconciliation failed after webhook delivery',
            };
          }

          if (attemptedCommit && committed?.ok !== true) {
            const reason = committed?.reason ?? 'unknown';
            if (POST_2XX_IDEMPOTENT_REASONS.has(reason) || reason === 'not_found') {
              logger?.info?.(
                'Outbox webhook delivered, but decision is already terminal; skipping stale reconciliation',
                {
                  request_id: requestId,
                  reason,
                },
              );
              return { ok: true, skipped: true, reason: `commit_${reason}` };
            }
            if (POST_2XX_CONFLICT_TERMINAL_REASONS.has(reason)) {
              const status = committed?.record?.status ?? reason;
              const safeErr = sanitizeError(
                new Error(`post-2xx reconciliation conflict: decision is ${status} (${reason})`),
                { secrets: delivererSecrets },
              );
              logger?.error?.('Post-2xx outbox reconciliation conflicted with terminal decision state', {
                request_id: requestId,
                status,
                reason,
                webhook_delivered_at: webhookDeliveredAt,
                error: safeErr,
              });
              releaseLease(`post-2xx reconciliation conflict: ${reason}`);
              return {
                ok: false,
                webhookDeliveredAt,
                error: safeErr.message,
              };
            }
            logger?.warn?.('Outbox webhook delivered, but decision commit did not apply', {
              request_id: requestId,
              reason,
            });
            releaseLease(`decision commit not applied: ${reason}`);
            return {
              ok: false,
              deferred: true,
              webhookDeliveredAt,
              error: `decision commit not applied (${reason})`,
            };
          }

          if (!attemptedCommit) {
            // Legacy store without beginProcessing: nothing to reconcile.
            return { ok: true };
          }

          const resolvedRecord =
            committed?.record ??
            leasedRecord ??
            (typeof hitlStore.get === 'function' ? hitlStore.get(requestId) : null);
          await lockResolvedCard(resolvedRecord, requestId, resolution);
        } else if (acquiredLeaseId !== null) {
          releaseLease('missing choice_id in webhook payload');
        }
        return { ok: true };
      } catch (error) {
        const deliveryError = error?.message ?? String(error);
        releaseLease(deliveryError);
        if (signal?.aborted) {
          return {
            ok: false,
            deferred: true,
            reason: 'aborted',
            ...(webhookDeliveredAt ? { webhookDeliveredAt } : {}),
            error: deliveryError,
          };
        }
        if (webhookDeliveredAt) {
          return {
            ok: false,
            deferred: true,
            webhookDeliveredAt,
            error: deliveryError,
          };
        }
        return { ok: false, error: deliveryError };
      }
    }

    if (entry.kind === 'card_patch') {
      const payload = entry.payload ?? {};
      const { messageId, card } = payload;
      if (!messageId || !card) {
        return { ok: false, error: 'card_patch payload missing messageId/card' };
      }
      const requestId = nonEmptyString(entry.identity?.request_id) || nonEmptyString(payload.request_id);
      const targetState = nonEmptyString(entry.identity?.target_state) || nonEmptyString(payload.targetState);
      const expectedRevision = parseOptionalPositiveInt(payload.expected_revision);
      const guardResult = evaluateCardPatchMonotonicity({
        hitlStore,
        requestId,
        messageId,
        targetState,
        expectedRevision,
        logger,
        delivererSecrets,
      });
      if (guardResult) return guardResult;

      if (typeof patchCard === 'function') {
        try {
          await patchCard({ messageId, card });
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error?.message ?? String(error) };
        }
      }
      const resolved = await resolveFeishuClient();
      if (!resolved.ok) return resolved;
      try {
        const response = await resolved.client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        });
        if (response && typeof response.code === 'number' && response.code !== 0) {
          return { ok: false, error: `message patch API returned code ${response.code}` };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }

    return { ok: false, error: `unknown outbox kind: ${entry.kind}` };
  };
}

/**
 * Create a single-flight background outbox scheduler managing startup
 * `recover()`, periodic `drainAll({ signal })`, periodic `compact()`,
 * on-demand `triggerDrain()`, and clean `AbortController` teardown via `stop()`.
 * @param {{
 *   store?: any,
 *   deliver?: (entry: any, ctx?: any) => Promise<any>,
 *   worker?: any,
 *   drainIntervalMs?: number,
 *   compactIntervalMs?: number,
 *   now?: () => string,
 *   logger?: any,
 *   secrets?: string[],
 *   runOnStart?: boolean,
 *   setIntervalImpl?: typeof setInterval,
 *   clearIntervalImpl?: typeof clearInterval,
 *   maxAttempts?: number,
 *   maxDefers?: number,
 *   baseBackoffMs?: number,
 *   maxBackoffMs?: number,
 *   leaseMs?: number,
 *   backoffMs?: (attempt: number) => number,
 *   concurrency?: number,
 *   auditLog?: any,
 * }} [options]
 */
export function createOutboxScheduler({
  store,
  deliver,
  worker: injectedWorker = null,
  drainIntervalMs = DEFAULT_OUTBOX_DRAIN_MS,
  compactIntervalMs = DEFAULT_OUTBOX_COMPACT_MS,
  now = () => new Date().toISOString(),
  logger = null,
  secrets = [],
  runOnStart = true,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  maxAttempts,
  maxDefers,
  baseBackoffMs,
  maxBackoffMs,
  leaseMs,
  backoffMs,
  concurrency,
  auditLog,
} = {}) {
  if (!store || typeof store.claimNext !== 'function') {
    throw new TypeError('store must expose claimNext().');
  }
  const worker =
    injectedWorker ??
    createOutboxWorker({
      store,
      deliver,
      now,
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(maxDefers !== undefined ? { maxDefers } : {}),
      ...(baseBackoffMs !== undefined ? { baseBackoffMs } : {}),
      ...(maxBackoffMs !== undefined ? { maxBackoffMs } : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
      ...(backoffMs !== undefined ? { backoffMs } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(auditLog !== undefined ? { auditLog } : {}),
    });

  const resolvedDrainMs =
    drainIntervalMs === undefined || drainIntervalMs === null ? DEFAULT_OUTBOX_DRAIN_MS : Number(drainIntervalMs);
  const resolvedCompactMs =
    compactIntervalMs === undefined || compactIntervalMs === null
      ? DEFAULT_OUTBOX_COMPACT_MS
      : Number(compactIntervalMs);

  let started = false;
  let stopped = false;
  let abortController = null;
  let drainTimer = null;
  let compactTimer = null;
  let inFlightDrain = null;
  let inFlightCompact = null;
  let pendingTrigger = false;

  function logWarn(message, error) {
    logger?.warn?.(message, {
      error: sanitizeError(error, { secrets }),
    });
  }

  function runRecover() {
    if (stopped || typeof store.recover !== 'function') return null;
    try {
      return store.recover(now());
    } catch (error) {
      logWarn('outbox recover failed', error);
      return null;
    }
  }

  function runCompact() {
    if (shouldUseAsyncMethod(store, 'compact', 'compactAsync')) {
      if (stopped) return Promise.resolve(null);
      if (inFlightCompact) return inFlightCompact;
      if (!abortController) {
        abortController = new AbortController();
      }
      const signal = abortController.signal;
      inFlightCompact = (async () => {
        try {
          if (stopped || signal.aborted) return null;
          return await store.compactAsync(now(), { signal });
        } catch (error) {
          logWarn('outbox compact failed', error);
          return null;
        } finally {
          inFlightCompact = null;
        }
      })();
      return inFlightCompact;
    }
    if (stopped || typeof store.compact !== 'function') return null;
    try {
      return store.compact(now());
    } catch (error) {
      logWarn('outbox compact failed', error);
      return null;
    }
  }

  function triggerDrain() {
    if (stopped) return Promise.resolve(null);
    if (inFlightDrain) {
      pendingTrigger = true;
      return inFlightDrain;
    }
    if (!abortController) {
      abortController = new AbortController();
    }
    const signal = abortController.signal;
    inFlightDrain = (async () => {
      let lastSummary = null;
      try {
        do {
          pendingTrigger = false;
          if (stopped || signal.aborted) break;
          lastSummary = await worker.drainAll({ signal });
        } while (pendingTrigger && !stopped && !signal.aborted);
      } catch (error) {
        logWarn('outbox drain failed', error);
      } finally {
        inFlightDrain = null;
      }
      return lastSummary;
    })();
    return inFlightDrain;
  }

  function start() {
    if (started || stopped) return;
    started = true;
    if (!abortController) {
      abortController = new AbortController();
    }
    runRecover();
    if (runOnStart) {
      triggerDrain();
    }
    if (Number.isFinite(resolvedDrainMs) && resolvedDrainMs > 0) {
      drainTimer = setIntervalImpl(() => {
        triggerDrain();
      }, resolvedDrainMs);
      if (drainTimer && typeof drainTimer.unref === 'function') {
        drainTimer.unref();
      }
    }
    if (Number.isFinite(resolvedCompactMs) && resolvedCompactMs > 0) {
      compactTimer = setIntervalImpl(() => {
        runCompact();
      }, resolvedCompactMs);
      if (compactTimer && typeof compactTimer.unref === 'function') {
        compactTimer.unref();
      }
    }
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    pendingTrigger = false;
    if (abortController) {
      abortController.abort();
    }
    if (drainTimer !== null) {
      clearIntervalImpl(drainTimer);
      drainTimer = null;
    }
    if (compactTimer !== null) {
      clearIntervalImpl(compactTimer);
      compactTimer = null;
    }
  }

  async function waitForIdle() {
    while (inFlightDrain || inFlightCompact) {
      const currentDrain = inFlightDrain;
      const currentCompact = inFlightCompact;
      const pending = [];
      if (currentDrain) pending.push(currentDrain);
      if (currentCompact) pending.push(currentCompact);
      await Promise.allSettled(pending);
      if (inFlightDrain === currentDrain && inFlightCompact === currentCompact) break;
    }
  }

  return {
    start,
    stop,
    triggerDrain,
    runRecover,
    runCompact,
    waitForIdle,
    isRunning: () => started && !stopped,
  };
}
