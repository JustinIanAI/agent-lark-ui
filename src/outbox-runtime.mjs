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
} = {}) {
  const resolvedWebhookUrl =
    nonEmptyString(webhookUrl) ||
    nonEmptyString(env?.AGENT_WEBHOOK_URL) ||
    nonEmptyString(config?.webhookUrl);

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
    nonEmptyString(env?.LARK_APP_ID) ||
    nonEmptyString(env?.FEISHU_APP_ID) ||
    nonEmptyString(config?.appId);

  const resolvedAppSecret =
    nonEmptyString(env?.LARK_APP_SECRET) ||
    nonEmptyString(env?.FEISHU_APP_SECRET) ||
    nonEmptyString(config?.appSecret);

  const resolvedFeishuDomain = config?.feishuDomain ?? 'feishu';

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
        logLevel: 'none',
        feishuDomain: resolvedFeishuDomain,
      });
      return { ok: true, client: cachedClient };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  return async function deliverOutboxEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: 'invalid outbox entry' };
    }

    if (entry.kind === 'webhook') {
      if (!resolvedWebhookUrl) {
        return { ok: false, error: 'no webhook endpoint configured (AGENT_WEBHOOK_URL)' };
      }
      const payload = entry.payload ?? {};
      const requestId = entry.identity?.request_id ?? payload?.request_id ?? null;

      // Pre-delivery staleness check: if the decision is no longer pending/processing
      // (already resolved, applied, failed, cancelled, invalidated, or expired),
      // skip replaying the stale click payload to the agent.
      if (hitlStore && requestId && typeof hitlStore.get === 'function') {
        try {
          const existing = hitlStore.get(requestId);
          if (
            existing &&
            existing.status !== 'pending' &&
            existing.status !== 'processing'
          ) {
            logger?.info?.(
              'Skipping stale outbox webhook delivery for non-pending decision',
              { request_id: requestId, status: existing.status },
            );
            return { ok: true, skipped: true, reason: `status_${existing.status}` };
          }
        } catch (error) {
          logger?.warn?.('Outbox webhook pre-delivery store check failed', {
            request_id: requestId,
            error: error?.message ?? String(error),
          });
        }
      }

      const idempotencyKey = requestId ? `hitl:${requestId}` : undefined;
      try {
        const result = await forwardWebhook({
          url: resolvedWebhookUrl,
          payload,
          format: resolvedWebhookFormat,
          timeoutMs: resolvedTimeoutMs,
          ...(resolvedMaxRetries !== undefined ? { maxRetries: resolvedMaxRetries } : {}),
          idempotencyKey,
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
          ...(logger ? { logger } : {}),
        });
        const ok =
          result &&
          typeof result === 'object' &&
          (result.ok === true ||
            (Number.isInteger(result.status) && result.status >= 200 && result.status < 300));
        if (!ok) {
          return {
            ok: false,
            error: result?.error ?? `webhook returned status ${result?.status ?? 'unknown'}`,
          };
        }

        // Reconcile HitlRequestStore and lock the card so agent, store, and
        // card do not split-brain after an outbox webhook replay succeeds.
        if (
          hitlStore &&
          requestId &&
          typeof hitlStore.get === 'function' &&
          typeof hitlStore.commitResolved === 'function' &&
          typeof payload.choice_id === 'string' &&
          payload.choice_id !== ''
        ) {
          try {
            const current = hitlStore.get(requestId);
            if (current && current.status === 'pending') {
              const resolution = {
                choice_id: payload.choice_id,
                choice_label: payload.choice_label ?? payload.choice_id,
                input_text: payload.input_text ?? '',
                operator_id: payload.operator_open_id ?? null,
                resolved_at: payload.triggered_at ?? new Date().toISOString(),
                event_id: payload.event_id ?? null,
              };
              let committed = null;
              if (typeof hitlStore.beginProcessing === 'function') {
                const begun = hitlStore.beginProcessing(requestId, {
                  operator_id: resolution.operator_id,
                  event_id: resolution.event_id,
                  choice_id: resolution.choice_id,
                  choice_label: resolution.choice_label,
                  input_text: resolution.input_text,
                  now: resolution.resolved_at,
                });
                if (begun?.ok) {
                  committed = hitlStore.commitResolved(requestId, resolution, {
                    lease_id: begun.record?.processing?.lease_id ?? null,
                  });
                }
              } else {
                committed = hitlStore.commitResolved(requestId, resolution);
              }
              if (committed?.ok && current.message_id && current.request) {
                const lockedCard = renderResolvedDecisionCard(
                  current.request,
                  resolution,
                );
                try {
                  if (typeof patchCard === 'function') {
                    await patchCard({ messageId: current.message_id, card: lockedCard });
                  } else {
                    const resolved = await resolveFeishuClient();
                    if (!resolved.ok) {
                      throw new Error(resolved.error);
                    }
                    const response = await resolved.client.im.message.patch({
                      path: { message_id: current.message_id },
                      data: { content: JSON.stringify(lockedCard) },
                    });
                    if (response && typeof response.code === 'number' && response.code !== 0) {
                      throw new Error(`message patch API returned code ${response.code}`);
                    }
                  }
                } catch (patchError) {
                  logger?.warn?.(
                    'Outbox webhook reconciled store, but failed to lock card',
                    {
                      request_id: requestId,
                      error: patchError?.message ?? String(patchError),
                    },
                  );
                  if (outboxStore && typeof outboxStore.enqueueUnique === 'function') {
                    try {
                      outboxStore.enqueueUnique('card_patch', {
                        message_id: current.message_id,
                        target_state: 'resolved',
                        card_revision: resolution.event_id ?? resolution.resolved_at,
                        payload: { messageId: current.message_id, card: lockedCard },
                      });
                    } catch {
                      // Best-effort retry enqueue.
                    }
                  }
                }
              }
            }
          } catch (reconcileError) {
            logger?.warn?.('Outbox webhook delivered, but store reconciliation failed', {
              request_id: requestId,
              error: reconcileError?.message ?? String(reconcileError),
            });
          }
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }

    if (entry.kind === 'card_patch') {
      const { messageId, card } = entry.payload ?? {};
      if (!messageId || !card) {
        return { ok: false, error: 'card_patch payload missing messageId/card' };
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
  baseBackoffMs,
  maxBackoffMs,
  leaseMs,
  backoffMs,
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
      ...(baseBackoffMs !== undefined ? { baseBackoffMs } : {}),
      ...(maxBackoffMs !== undefined ? { maxBackoffMs } : {}),
      ...(leaseMs !== undefined ? { leaseMs } : {}),
      ...(backoffMs !== undefined ? { backoffMs } : {}),
      ...(auditLog !== undefined ? { auditLog } : {}),
    });

  const resolvedDrainMs =
    drainIntervalMs === undefined || drainIntervalMs === null
      ? DEFAULT_OUTBOX_DRAIN_MS
      : Number(drainIntervalMs);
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

  return {
    start,
    stop,
    triggerDrain,
    runRecover,
    runCompact,
    isRunning: () => started && !stopped,
  };
}
