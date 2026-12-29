/**
 * Feishu/Lark WebSocket bridge runtime lifecycle.
 *
 * Wires the SDK WSClient, EventDispatcher, HITL store and card-action handler,
 * outbox scheduler, audit log, durable inbound inbox, and background timers.
 */

import { forwardWebhook } from '../adapters/webhook.mjs';
import { createAuditLog } from '../audit-metrics.mjs';
import { DEFAULT_INBOUND_GC_MS, PACKAGE_ROOT, resolveHitlStorePath } from '../config.mjs';
import { DedupeCache } from '../dedupe.mjs';
import { sanitizeError } from '../error-redact.mjs';
import { createCardActionHandler } from '../hitl-callback.mjs';
import { HitlRequestStore } from '../hitl-store.mjs';
import { DEFAULT_MAX_REVISIONS_PER_RECORD, createInboundInbox } from '../inbound-inbox.mjs';
import { createOutboxDeliverer, createOutboxScheduler } from '../outbox-runtime.mjs';
import { createOutboxStore } from '../outbox-store.mjs';
import { addMessageReaction } from '../reactions.mjs';
import { createFeishuClient, resolveSdkDomain, toSdkLoggerLevel } from '../sdk.mjs';
import { scrubConfiguredSecrets } from '../security/redact.mjs';
import { mergeForwardSecrets } from './gating.mjs';
import { createIncomingHandler } from './handler.mjs';
import { createSweepScheduler, runInboundSweep } from './sweep.mjs';

export const DEFAULT_HITL_MAINTAIN_MS = 300_000;

/**
 * Create and start the Feishu/Lark WebSocket long connection.
 *
 * @param {object} params
 * @param {any} params.config
 * @param {any} params.logger
 * @param {any} params.sdk imported `@larksuiteoapi/node-sdk`
 * @param {any} [params.fetchImpl]
 * @param {Record<string, string | undefined>} [params.env]
 * @param {string} [params.envFile]
 * @param {string} [params.cwd]
 * @param {string} [params.packageRoot]
 * @param {(p: string) => boolean} [params.existsSync]
 * @param {(p: string, enc?: any) => any} [params.readFileSync]
 * @param {{ validateApproverId?: ((approverId: string) => boolean) | null } | null} [params.channel]
 * @param {((approverId: string) => boolean) | null} [params.validateApproverId]
 */
export async function startBridge({
  config,
  logger,
  sdk,
  fetchImpl = globalThis.fetch,
  env,
  envFile,
  cwd,
  packageRoot,
  existsSync,
  readFileSync,
  channel = null,
  validateApproverId = undefined,
}) {
  const domain = resolveSdkDomain(sdk, config);
  const localHitl = config.localHitl === true;
  const inboundDisabled = localHitl && !config.webhookUrl;
  const client = createFeishuClient(sdk, config);

  const ackReaction = async ({ messageId, emoji }) => {
    await addMessageReaction(client, messageId, emoji);
  };

  const configuredSecrets = mergeForwardSecrets(config);
  const bridgeStorePath =
    config.hitlStorePath !== undefined
      ? config.hitlStorePath
      : resolveHitlStorePath({
          env: env ?? process.env,
          envFile: envFile ?? config.envFile,
          packageRoot: packageRoot ?? PACKAGE_ROOT,
          cwd: cwd ?? process.cwd(),
          ...(existsSync !== undefined ? { existsSync } : {}),
          ...(readFileSync !== undefined ? { readFileSync } : {}),
        });
  const hitlStore = new HitlRequestStore({
    filePath: bridgeStorePath ?? null,
  });

  const inbox = config.inboundInboxDir
    ? createInboundInbox({
        dir: config.inboundInboxDir,
        now: () => Date.now(),
        scrubber: (text) => scrubConfiguredSecrets(text, configuredSecrets),
        maxRetries: config.inboundMaxRetries ?? 5,
        ackTimeoutMs: config.inboundAckTimeoutMs ?? 60_000,
        coalesceMs: config.inboundCoalesceMs ?? 1_500,
        retentionMs: config.inboundRetentionMs ?? 86_400_000,
        maxRevisionsPerRecord: config.inboundMaxRevisions ?? DEFAULT_MAX_REVISIONS_PER_RECORD,
        batchByRoot: config.inboundBatchByRoot === true,
        appendMerge: config.inboundAppendMerge !== false,
      })
    : null;

  const handler = createIncomingHandler({
    config,
    logger,
    dedupe: new DedupeCache(),
    fetchImpl,
    ackReaction,
    client,
    inbox,
    localHitl,
    hitlStore,
  });

  const auditLog = config.auditPath
    ? createAuditLog({
        filePath: config.auditPath,
        scrubber: (text) => scrubConfiguredSecrets(text, configuredSecrets),
      })
    : null;
  const outboxStore = config.outboxPath
    ? createOutboxStore({
        filePath: config.outboxPath,
        scrubber: (text) => scrubConfiguredSecrets(text, configuredSecrets),
        auditLog,
        ...(config.outboxTombstoneRetentionMs !== undefined
          ? { tombstoneRetentionMs: config.outboxTombstoneRetentionMs }
          : {}),
      })
    : null;
  const outboxScheduler = outboxStore
    ? createOutboxScheduler({
        store: outboxStore,
        deliver: createOutboxDeliverer({
          config,
          client,
          fetchImpl,
          logger,
          hitlStore,
          outboxStore,
          ...(channel ? { channel } : {}),
          ...(validateApproverId !== undefined ? { validateApproverId } : {}),
        }),
        drainIntervalMs: config.outboxDrainMs,
        compactIntervalMs: config.outboxCompactMs,
        ...(config.outboxConcurrency !== undefined ? { concurrency: config.outboxConcurrency } : {}),
        logger,
        secrets: configuredSecrets,
      })
    : null;

  const forwardCardAction = async (payload, context = {}) => {
    const fallbackIdempotencyKey =
      typeof payload?.request_id === 'string' && payload.request_id ? `hitl:${payload.request_id}` : undefined;
    const idempotencyKey =
      typeof context?.idempotencyKey === 'string' && context.idempotencyKey.trim() !== ''
        ? context.idempotencyKey
        : fallbackIdempotencyKey;
    try {
      await forwardWebhook({
        url: config.webhookUrl,
        payload,
        format: config.webhookFormat ?? 'generic',
        context,
        timeoutMs: config.webhookTimeoutMs,
        maxRetries: config.webhookMaxRetries,
        idempotencyKey,
        fetchImpl,
        logger,
      });
      return { ok: true };
    } catch (error) {
      logger.error('Failed to forward Feishu card action to webhook', {
        error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
        request_id: payload?.request_id,
        choice_id: payload?.choice_id,
        webhook: config.webhookDisplay,
      });
      return { ok: false, error: error?.message ?? String(error) };
    }
  };

  const patchCard = async ({ messageId, card }) => {
    const response = await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    });
    if (response && typeof response.code === 'number' && response.code !== 0) {
      throw new Error(`message patch API returned code ${response.code}`);
    }
  };

  const cardActionHandler = createCardActionHandler({
    config,
    dedupe: new DedupeCache(),
    hitlStore,
    forwardToWebhook: forwardCardAction,
    patchCard,
    logger,
    outboxStore,
    auditLog,
    localHitl,
    ...(channel ? { channel } : {}),
    ...(validateApproverId !== undefined ? { validateApproverId } : {}),
  });

  let tickTimer = null;
  let sweepTimer = null;
  let gcTimer = null;
  let hitlMaintainTimer = null;
  let hitlMaintainRunning = false;
  const scheduleSweep = createSweepScheduler(
    () =>
      runInboundSweep({
        inbox,
        config,
        client,
        logger,
        handler,
        nowMs: () => Date.now(),
        localHitl,
      }),
    {
      onError: (error) => {
        logger.warn('inbound sweep failed', {
          error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
        });
      },
    },
  );
  const runSweep = (options) => {
    if (inboundDisabled) return;
    if (!inbox || !(Number(config.inboundSweepMs) > 0)) return;
    scheduleSweep(options);
  };
  const stopBackgroundTimers = () => {
    handler.stop?.();
    scheduleSweep.stop();
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (gcTimer) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
    if (hitlMaintainTimer) {
      clearInterval(hitlMaintainTimer);
      hitlMaintainTimer = null;
    }
    outboxScheduler?.stop();
  };

  const eventDispatcher = new sdk.EventDispatcher({
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  }).register({
    'im.message.receive_v1': handler,
    'im.message.recalled_v1': handler.handleRecallEvent,
    'card.action.trigger': cardActionHandler,
  });

  const domainHost = config.feishuDomain === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
  const wsClient = new sdk.WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain,
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
    autoReconnect: true,
    handshakeTimeoutMs: 15_000,
    onReady: () => {
      logger.info(`Feishu/Lark WebSocket connected (${domainHost})`);
    },
    onReconnecting: () => {
      logger.warn('Feishu/Lark WebSocket disconnected; reconnecting');
    },
    onReconnected: () => {
      logger.info('Feishu/Lark WebSocket reconnected');
      runSweep({ queueIfBusy: true });
      outboxScheduler?.triggerDrain();
    },
    onError: (error) => {
      logger.error('Feishu/Lark WebSocket error', {
        error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
      });
    },
  });

  logger.info('Starting Feishu/Lark bridge', {
    app_id: config.appId,
    feishu_domain: config.feishuDomain ?? 'feishu',
    local_hitl: localHitl,
    webhook: config.webhookDisplay,
    webhook_format: config.webhookFormat ?? 'generic',
    webhook_max_retries: config.webhookMaxRetries ?? 2,
    allowed_open_ids: config.allowedOpenIds.length,
    allowed_chat_ids: config.allowedChatIds?.length ?? 0,
    group_require_mention: config.groupRequireMention,
    env_file: config.envFile ?? '(none)',
  });

  if (inboundDisabled && inbox) {
    logger.warn('Inbound inbox delivery is disabled until AGENT_WEBHOOK_URL is configured (local-hitl mode)', {
      local_hitl: true,
      inbound_inbox: true,
    });
  }

  await wsClient.start({ eventDispatcher });

  outboxScheduler?.start();

  if (inbox && !inboundDisabled) {
    const ackTimeout = Number(config.inboundAckTimeoutMs ?? 60_000);
    const tickIntervalMs = ackTimeout > 0 ? Math.max(25, Math.min(1_000, ackTimeout)) : 1_000;
    tickTimer = setInterval(() => {
      try {
        handler.tick();
      } catch (error) {
        logger.warn('inbound dispatcher tick failed', {
          error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
        });
      }
    }, tickIntervalMs);
    if (typeof tickTimer.unref === 'function') tickTimer.unref();
  }
  if (inbox && !inboundDisabled && Number(config.inboundSweepMs) > 0) {
    runSweep();
    sweepTimer = setInterval(() => runSweep(), Number(config.inboundSweepMs));
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
  }
  const gcIntervalMs =
    config.inboundGcMs === undefined || config.inboundGcMs === null
      ? DEFAULT_INBOUND_GC_MS
      : Number(config.inboundGcMs);
  if (inbox && !inboundDisabled && Number.isFinite(gcIntervalMs) && gcIntervalMs > 0) {
    gcTimer = setInterval(() => {
      try {
        inbox.gc({ at: Date.now() });
      } catch (error) {
        logger.warn('inbound inbox gc failed', {
          error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
        });
      }
    }, gcIntervalMs);
    if (typeof gcTimer.unref === 'function') gcTimer.unref();
  }
  const hitlMaintainIntervalMs =
    config.hitlMaintainMs === undefined || config.hitlMaintainMs === null
      ? DEFAULT_HITL_MAINTAIN_MS
      : Number(config.hitlMaintainMs);
  if (hitlStore.filePath && Number.isFinite(hitlMaintainIntervalMs) && hitlMaintainIntervalMs > 0) {
    hitlMaintainTimer = setInterval(async () => {
      if (hitlMaintainRunning) return;
      hitlMaintainRunning = true;
      try {
        if (typeof hitlStore.maintainAsync === 'function') {
          await hitlStore.maintainAsync();
        } else {
          hitlStore.maintain();
        }
      } catch (error) {
        logger.warn('hitl store maintenance failed', {
          error: sanitizeError(error, { secrets: configuredSecrets }),
        });
      } finally {
        hitlMaintainRunning = false;
      }
    }, hitlMaintainIntervalMs);
    if (typeof hitlMaintainTimer.unref === 'function') hitlMaintainTimer.unref();
  }

  const DEFAULT_BRIDGE_SHUTDOWN_TIMEOUT_MS = 5_000;
  /** @type {Promise<{ timedOut: boolean }> | null} */
  let shutdownPromise = null;
  /**
   * Gracefully shut down the bridge: stop timers & WebSocket, drain active
   * card callbacks, inbound work, and outbox tasks, then flush audit writes
   * within a bounded timeout. Idempotent across repeated calls.
   *
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<{ timedOut: boolean }>}
   */
  const shutdown = ({ timeoutMs = DEFAULT_BRIDGE_SHUTDOWN_TIMEOUT_MS } = {}) => {
    if (shutdownPromise) return shutdownPromise;

    const resolvedTimeoutMs =
      timeoutMs !== undefined && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0
        ? Number(timeoutMs)
        : DEFAULT_BRIDGE_SHUTDOWN_TIMEOUT_MS;

    shutdownPromise = (async () => {
      try {
        stopBackgroundTimers();
      } catch (error) {
        logger.warn('Error while stopping bridge background timers', {
          error: sanitizeError(error, { secrets: configuredSecrets }),
        });
      }

      try {
        wsClient.close();
      } catch (error) {
        logger.warn('Error while closing Feishu WebSocket', {
          error: sanitizeError(error, { secrets: configuredSecrets }),
        });
      }

      const drain = async () => {
        const activeDrains = [
          { name: 'cardActionHandler.waitForIdle', fn: cardActionHandler?.waitForIdle },
          { name: 'handler.flush', fn: handler?.flush },
          { name: 'outboxScheduler.waitForIdle', fn: outboxScheduler?.waitForIdle },
        ];
        const results = await Promise.allSettled(
          activeDrains.map(async ({ name, fn }) => {
            if (typeof fn !== 'function') return;
            try {
              await fn();
            } catch (error) {
              logger.warn(`Error while draining ${name} during bridge shutdown`, {
                error: sanitizeError(error, { secrets: configuredSecrets }),
              });
            }
          }),
        );
        for (const item of results) {
          if (item.status === 'rejected') {
            logger.warn('Error while draining active bridge work during shutdown', {
              error: sanitizeError(item.reason, { secrets: configuredSecrets }),
            });
          }
        }

        if (typeof auditLog?.waitForIdle === 'function') {
          try {
            await auditLog.waitForIdle();
          } catch (error) {
            logger.warn('Error while flushing audit log during bridge shutdown', {
              error: sanitizeError(error, { secrets: configuredSecrets }),
            });
          }
        }
      };

      const drainPromise = drain();
      drainPromise.catch(() => {});

      let timedOut = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          logger.warn('Feishu bridge shutdown timed out before all work drained', {
            timeout_ms: resolvedTimeoutMs,
          });
          resolve(undefined);
        }, resolvedTimeoutMs);
      });

      await Promise.race([drainPromise, timeoutPromise]);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return { timedOut };
    })();

    return shutdownPromise;
  };

  return {
    wsClient,
    client,
    handler,
    hitlStore,
    cardActionHandler,
    outboxStore,
    outboxScheduler,
    auditLog,
    inbox,
    stopBackgroundTimers,
    shutdown,
  };
}
