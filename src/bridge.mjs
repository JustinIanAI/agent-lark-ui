/**
 * Inbound WebSocket bridge: Feishu `im.message.receive_v1` -> configured
 * webhook, plus the `card.action.trigger` HITL decision loop on one shared
 * WSClient long connection.
 *
 * Security posture is fail-closed:
 *   - non-user senders are ignored;
 *   - an empty ALLOWED_USER_IDS rejects every message and logs the sender's
 *     open_id exactly once per message so the owner can enroll it;
 *   - a populated user allowlist drops unknown senders;
 *   - a populated ALLOWED_CHAT_IDS drops messages from other chats;
 *   - group messages require a bot mention by default.
 */

import { DedupeCache } from './dedupe.mjs';
import { createCardActionHandler } from './hitl-callback.mjs';
import { HitlRequestStore } from './hitl-store.mjs';
import { createAuditLog } from './audit-metrics.mjs';
import { createOutboxStore } from './outbox-store.mjs';
import { scrubConfiguredSecrets } from './hitl-store.mjs';
import { downloadMessageImage } from './media.mjs';
import { extractMessageText, hasBotMention } from './messages.mjs';
import {
  expandMergeForward,
  DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
  DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
} from './merge-forward.mjs';
import { addMessageReaction } from './reactions.mjs';
import {
  buildIncomingMessagePayload,
  forwardWebhook,
} from './adapters/webhook.mjs';
import { toSdkLoggerLevel } from './sdk.mjs';

/** Service secrets that must never appear in an expansion failure reason. */
function mergeForwardSecrets(config) {
  return [config.webhookUrl, config.appSecret, config.appId].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
}

export function dedupeKeysForEvent(data) {
  const keys = [];
  if (typeof data?.event_id === 'string' && data.event_id) {
    keys.push(`event:${data.event_id}`);
  }
  const messageId = data?.message?.message_id;
  if (typeof messageId === 'string' && messageId) {
    keys.push(`message:${messageId}`);
  }
  return keys;
}

/**
 * Build the event handler. Exported separately from the WebSocket wiring so
 * tests can drive it with plain event objects and a fake fetch.
 *
 * @param {object} params
 * @param {Readonly<object>} params.config
 * @param {object} params.logger
 * @param {DedupeCache} [params.dedupe]
 * @param {typeof fetch} [params.fetchImpl]
 * @param {null | ((args: {messageId: string, emoji: string}) => Promise<unknown>)} [params.ackReaction]
 * @param {object} [params.client] Feishu SDK client used for image downloads
 * @param {null | ((args: {messageId: string, imageKey: string}) => Promise<object>)} [params.downloadImage]
 * @param {null | ((messageId: string) => Promise<unknown>)} [params.getMessage] Feishu im.message.get wrapper for merge_forward expansion
 * @param {() => string} [params.now]
 * @param {(ms: number) => Promise<void> | void} [params.sleep] injectable webhook retry delay
 */
export function createIncomingHandler({
  config,
  logger,
  dedupe = new DedupeCache(),
  fetchImpl = globalThis.fetch,
  ackReaction = null,
  client = null,
  downloadImage = null,
  getMessage = null,
  now = () => new Date().toISOString(),
  sleep,
}) {
  return async function handleFeishuEvent(data) {
    const message = data?.message;
    const sender = data?.sender;
    const senderType = sender?.sender_type ?? '';
    const senderOpenId =
      sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? '';

    if (senderType !== 'user') {
      logger.debug('Ignoring non-user Feishu sender', {
        sender_type: senderType,
        message_id: message?.message_id,
      });
      return { status: 'ignored_non_user' };
    }

    if (!message || !message.message_id) {
      logger.warn('Ignoring Feishu event without a message_id');
      return { status: 'ignored_missing_message' };
    }

    const dedupeKeys = dedupeKeysForEvent(data);
    if (!dedupe.checkAndAddMany(dedupeKeys)) {
      logger.info('Duplicate Feishu delivery ignored', {
        event_id: data?.event_id,
        message_id: message.message_id,
      });
      return { status: 'duplicate' };
    }

    const extracted = extractMessageText(message);
    let text = extracted.text;
    const attachments = [];

    if (config.allowedOpenIds.length === 0) {
      logger.warn(
        `Feishu message rejected: ALLOWED_USER_IDS is empty (fail-closed). Add this sender to .env to enable forwarding: ALLOWED_USER_IDS=${senderOpenId || '<open_id>'} (sender_open_id=${senderOpenId || '(unknown)'})`,
        {
          sender_open_id: senderOpenId,
          chat_id: message.chat_id ?? '',
          chat_type: message.chat_type ?? '',
          message_id: message.message_id,
          hint: `ALLOWED_USER_IDS=${senderOpenId}`,
        },
      );
      return { status: 'rejected_no_allowlist', senderOpenId };
    }

    if (!senderOpenId || !config.allowedOpenIds.includes(senderOpenId)) {
      logger.warn('Feishu sender is not in ALLOWED_USER_IDS; message dropped', {
        sender_open_id: senderOpenId || '(unknown)',
        chat_id: message.chat_id ?? '',
        message_id: message.message_id,
      });
      return { status: 'rejected_not_allowlisted', senderOpenId };
    }

    if (
      Array.isArray(config.allowedChatIds) &&
      config.allowedChatIds.length > 0 &&
      !config.allowedChatIds.includes(message.chat_id ?? '')
    ) {
      logger.warn('Feishu chat is not in ALLOWED_CHAT_IDS; message dropped', {
        chat_id: message.chat_id ?? '',
        message_id: message.message_id,
      });
      return { status: 'rejected_chat_not_allowlisted' };
    }

    const chatType = message.chat_type ?? '';
    if (
      chatType === 'group' &&
      config.groupRequireMention &&
      !hasBotMention(message)
    ) {
      logger.info('Group message without a bot mention ignored', {
        chat_id: message.chat_id ?? '',
        message_id: message.message_id,
      });
      return { status: 'ignored_no_mention' };
    }

    if (!extracted.supported) {
      logger.warn('Forwarding unsupported Feishu message type as a placeholder', {
        message_type: extracted.messageType,
        message_id: message.message_id,
      });
    }

    // UX-003: merge_forward auto-expansion. Runs ONLY after every inbound
    // security gate above (sender allowlist, chat allowlist, group mention
    // requirement, dedup) has passed — im.message.get is never called for
    // unauthorized or duplicate events. Fail-graceful: any expansion failure
    // degrades to a clear fallback string so the webhook still delivers.
    if (extracted.messageType === 'merge_forward') {
      const expansion = await expandMergeForward({
        message,
        getMessage:
          typeof getMessage === 'function'
            ? getMessage
            : (messageId) => client.im.message.get({ path: { message_id: messageId } }),
        maxDepth: config.mergeForwardMaxDepth ?? DEFAULT_MERGE_FORWARD_MAX_DEPTH,
        maxMessages: config.mergeForwardMaxMessages ?? DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
        maxItemChars: config.mergeForwardMaxItemChars ?? DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
        maxTotalChars: config.mergeForwardMaxTotalChars ?? DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
        timeoutMs: config.mergeForwardTimeoutMs ?? DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
        // Configured service secrets are scrubbed from API failure reasons so
        // a credential-bearing SDK error can never reach the webhook payload.
        redact: (text) =>
          scrubConfiguredSecrets(text, mergeForwardSecrets(config)),
      });
      if (expansion.ok) {
        text = expansion.text;
      } else {
        text = expansion.text; // fallback string; keeps delivery reliable
        logger.warn('merge_forward expansion failed; forwarding fallback transcript', {
          message_id: message.message_id,
          reason: expansion.text,
        });
      }
    }

    // Media download happens only after every access-control gate (allowlists,
    // chat allowlist and group mention requirement) has passed.
    const mediaEnabled = config.mediaEnabled !== false;
    if (mediaEnabled && Array.isArray(extracted.images) && extracted.images.length > 0) {
      const notes = [];
      for (const image of extracted.images) {
        try {
          let downloaded;
          if (typeof downloadImage === 'function') {
            downloaded = await downloadImage({
              messageId: message.message_id,
              imageKey: image.imageKey,
            });
          } else if (client) {
            downloaded = await downloadMessageImage({
              client,
              messageId: message.message_id,
              imageKey: image.imageKey,
              mediaDir: config.mediaDir,
              maxBytes: config.mediaMaxBytes,
              ttlMs: config.mediaTtlMs,
              maxFiles: config.mediaMaxFiles,
              logger,
            });
          } else {
            throw new Error('image downloader is not configured');
          }
          attachments.push(downloaded);
          notes.push(`[image: ${downloaded.path}]`);
        } catch (error) {
          const reason = String(error?.message ?? error ?? 'unknown error')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200);
          notes.push(
            `[image download failed: ${image.imageKey} — ${reason || 'unknown error'}]`,
          );
          logger.warn('Feishu image download failed (non-fatal)', {
            message_id: message.message_id,
            image_key: image.imageKey,
            error,
          });
        }
      }
      if (notes.length > 0) {
        text = text ? `${text}\n${notes.join('\n')}` : notes.join('\n');
      }
    }

    if (config.ackEmoji && typeof ackReaction === 'function') {
      try {
        await ackReaction({
          messageId: message.message_id,
          emoji: config.ackEmoji,
        });
      } catch (error) {
        // Reactions are cosmetic; never block the actual forward.
        logger.warn('Feishu acknowledgement reaction failed (non-fatal)', {
          error,
          message_id: message.message_id,
        });
      }
    }

    const payload = buildIncomingMessagePayload({
      message,
      senderOpenId,
      text,
      receivedAt: now(),
      attachments,
    });

    const inboundIdempotencyKey =
      typeof payload.message_id === 'string' && payload.message_id
        ? `im.message.receive_v1:${payload.message_id}`
        : typeof data?.event_id === 'string' && data.event_id
          ? `im.message.receive_v1:${data.event_id}`
          : undefined;

    try {
      const result = await forwardWebhook({
        url: config.webhookUrl,
        payload,
        format: config.webhookFormat ?? 'generic',
        timeoutMs: config.webhookTimeoutMs,
        maxRetries: config.webhookMaxRetries,
        idempotencyKey: inboundIdempotencyKey,
        fetchImpl,
        sleep,
        logger,
      });
      logger.info('Forwarded Feishu message to webhook', {
        message_id: payload.message_id,
        chat_id: payload.chat_id,
        chat_type: payload.chat_type,
        message_type: payload.message_type,
        http_status: result.status,
        webhook: config.webhookDisplay,
        webhook_format: config.webhookFormat ?? 'generic',
      });
      return { status: 'forwarded', payload, httpStatus: result.status };
    } catch (error) {
      // Every retry was exhausted without acknowledgement. Release this
      // delivery's dedupe keys so Feishu's legitimate redelivery can recover
      // the message instead of silently dropping it forever.
      if (typeof dedupe?.deleteMany === 'function') {
        dedupe.deleteMany(dedupeKeys);
      } else if (typeof dedupe?.remove === 'function') {
        for (const key of dedupeKeys) dedupe.remove(key);
      }
      logger.error('Failed to forward Feishu message to webhook', {
        error,
        message_id: payload.message_id,
        webhook: config.webhookDisplay,
      });
      return { status: 'forward_failed', payload, error };
    }
  };
}

/**
 * Create and start the Feishu/Lark WebSocket long connection.
 *
 * @param {object} params
 * @param {Readonly<object>} params.config
 * @param {object} params.logger
 * @param {object} params.sdk imported `@larksuiteoapi/node-sdk`
 * @param {typeof fetch} [params.fetchImpl]
 */
export async function startBridge({
  config,
  logger,
  sdk,
  fetchImpl = globalThis.fetch,
}) {
  const client = new sdk.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: sdk.Domain.Feishu,
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  });

  const ackReaction = async ({ messageId, emoji }) => {
    await addMessageReaction(client, messageId, emoji);
  };

  const handler = createIncomingHandler({
    config,
    logger,
    dedupe: new DedupeCache(),
    fetchImpl,
    ackReaction,
    client,
  });

  // Durable `agent_hitl_v1` state. A null path keeps tests fully in memory.
  const hitlStore = new HitlRequestStore({
    filePath: config.hitlStorePath ?? null,
  });

  // v0.8.0: optional outbox + audit log. Strictly opt-in via config keys.
  // Unset means null — zero new disk files are created.
  // B3: configured service secrets are scrubbed from every persisted
  // payload/error/audit event (webhook URL + app credentials).
  const configuredSecrets = [config.webhookUrl, config.appSecret, config.appId].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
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
      })
    : null;

  const forwardCardAction = async (payload, context = {}) => {
    const fallbackIdempotencyKey =
      typeof payload?.request_id === 'string' && payload.request_id
        ? `hitl:${payload.request_id}`
        : undefined;
    const idempotencyKey =
      typeof context?.idempotencyKey === 'string' &&
      context.idempotencyKey.trim() !== ''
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
        error,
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
  });

  const eventDispatcher = new sdk.EventDispatcher({
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
  }).register({
    'im.message.receive_v1': handler,
    'card.action.trigger': cardActionHandler,
  });

  const wsClient = new sdk.WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: sdk.Domain.Feishu,
    loggerLevel: toSdkLoggerLevel(sdk, config.logLevel),
    autoReconnect: true,
    handshakeTimeoutMs: 15_000,
    onReady: () => {
      logger.info('Feishu/Lark WebSocket connected (open.feishu.cn)');
    },
    onReconnecting: () => {
      logger.warn('Feishu/Lark WebSocket disconnected; reconnecting');
    },
    onReconnected: () => {
      logger.info('Feishu/Lark WebSocket reconnected');
    },
    onError: (error) => {
      logger.error('Feishu/Lark WebSocket error', { error });
    },
  });

  logger.info('Starting Feishu/Lark bridge', {
    app_id: config.appId,
    webhook: config.webhookDisplay,
    webhook_format: config.webhookFormat ?? 'generic',
    webhook_max_retries: config.webhookMaxRetries ?? 2,
    allowed_open_ids: config.allowedOpenIds.length,
    allowed_chat_ids: config.allowedChatIds?.length ?? 0,
    group_require_mention: config.groupRequireMention,
    env_file: config.envFile ?? '(none)',
  });

  await wsClient.start({ eventDispatcher });

  return { wsClient, client, handler, hitlStore, cardActionHandler, outboxStore, auditLog };
}
