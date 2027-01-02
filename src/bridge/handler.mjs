/**
 * Inbound Feishu event handler composition.
 *
 * Wires fail-closed gating (`./gating.mjs`), deduplication, media and
 * merge-forward enrichment (`./enrichment.mjs`), durable inbox batch
 * dispatch (`./dispatch.mjs`), and direct webhook forwarding.
 */

import { buildIncomingMessagePayload, forwardWebhook } from '../adapters/webhook.mjs';
import { deriveContextHint } from '../context-hint.mjs';
import { DedupeCache } from '../dedupe.mjs';
import { extractMessageText } from '../messages.mjs';
import { createInboxDispatcher } from './dispatch.mjs';
import { createInboundEnricher } from './enrichment.mjs';
import { createBridgeRedactors, dedupeKeysForEvent, evaluateInboundGate } from './gating.mjs';

/**
 * Build the event handler. Exported separately from the WebSocket wiring so
 * tests can drive it with plain event objects and a fake fetch.
 *
 * @param {{
 *   config: any,
 *   logger: any,
 *   dedupe?: any,
 *   fetchImpl?: any,
 *   ackReaction?: any,
 *   client?: any,
 *   downloadImage?: any,
 *   getMessage?: any,
 *   now?: () => string,
 *   sleep?: (ms: number) => Promise<void>,
 *   inbox?: any,
 *   nowMs?: () => number,
 *   localHitl?: boolean,
 *   hitlStore?: any,
 * }} options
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
  inbox = null,
  nowMs = () => Date.now(),
  localHitl,
  hitlStore = null,
}) {
  const effectiveLocalHitl = localHitl === undefined ? config?.localHitl === true : localHitl === true;
  const inboundDisabled = effectiveLocalHitl && !config?.webhookUrl;
  const { redactError, sanitizeFailureReason } = createBridgeRedactors(config);

  const enricher = createInboundEnricher({
    config,
    logger,
    client,
    downloadImage,
    getMessage,
    inbox,
    nowMs,
    redactError,
    sanitizeFailureReason,
  });

  const dispatcher = createInboxDispatcher({
    config,
    logger,
    inbox,
    fetchImpl,
    sleep,
    nowMs,
    inboundDisabled,
    startEnrichment: enricher.startEnrichment,
    getActiveEnrichments: enricher.getActiveEnrichments,
    redactError,
  });

  function scheduleAckReaction(messageId, { defer = false } = {}) {
    if (!config.ackEmoji || typeof ackReaction !== 'function') return null;
    const run = () => {
      try {
        return Promise.resolve(
          ackReaction({
            messageId,
            emoji: config.ackEmoji,
          }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const task = defer ? new Promise((resolve) => setImmediate(resolve)).then(run) : run();
    return dispatcher.track(
      task.catch((error) => {
        logger?.warn?.('Feishu acknowledgement reaction failed (non-fatal)', {
          error: redactError(error),
          message_id: messageId,
        });
      }),
    );
  }

  function isDuplicateReadOnly(keys) {
    if (typeof dedupe?.hasAny === 'function') {
      return dedupe.hasAny(keys);
    }
    if (typeof dedupe?.has === 'function') {
      return keys.some((key) => dedupe.has(key));
    }
    return false;
  }

  async function handleFeishuEvent(data) {
    const gate = evaluateInboundGate({ data, config, logger, inboundDisabled });
    if (!gate.ok) return gate.result;

    const { message, senderOpenId } = gate;
    const dedupeKeys = dedupeKeysForEvent(data);

    if (inbox) {
      if (isDuplicateReadOnly(dedupeKeys)) {
        logger.info('Duplicate Feishu delivery ignored', {
          event_id: data?.event_id,
          message_id: message.message_id,
        });
        return { status: 'duplicate' };
      }

      const extracted = extractMessageText(message);
      const record = inbox.enqueue({
        message_id: message.message_id,
        chat_id: message.chat_id ?? '',
        chat_type: message.chat_type ?? '',
        sender_open_id: senderOpenId,
        message_type: extracted.messageType || message.message_type || '',
        text: extracted.text || '',
        root_id: message.root_id ?? '',
        parent_id: message.parent_id ?? '',
        raw_content: message.content ?? null,
        mentions: Array.isArray(message.mentions) ? message.mentions : [],
        context_hint: deriveContextHint({ message, store: hitlStore }),
      });
      if (typeof dedupe?.checkAndAddMany === 'function') {
        dedupe.checkAndAddMany(dedupeKeys);
      }
      scheduleAckReaction(message.message_id, { defer: true });
      dispatcher.schedule(record);
      return { status: 'persisted', record };
    }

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

    if (!extracted.supported) {
      logger.warn('Forwarding unsupported Feishu message type as a placeholder', {
        message_type: extracted.messageType,
        message_id: message.message_id,
      });
    }

    if (extracted.messageType === 'merge_forward') {
      const expansion = await enricher.expandMergeForwardMessage(message);
      if (expansion.ok) {
        text = expansion.text;
      } else {
        text = expansion.text;
        logger.warn('merge_forward expansion failed; forwarding fallback transcript', {
          message_id: message.message_id,
          reason: expansion.text,
        });
      }
    }

    const resolvedImages = await enricher.resolveInboundImages({
      messageId: message.message_id,
      images: extracted.images,
      failFast: false,
      concurrency: config.mediaDownloadConcurrency,
    });
    attachments.push(...resolvedImages.attachments);
    if (resolvedImages.notes.length > 0) {
      text = text ? `${text}\n${resolvedImages.notes.join('\n')}` : resolvedImages.notes.join('\n');
    }

    scheduleAckReaction(message.message_id);

    const payload = buildIncomingMessagePayload({
      message,
      senderOpenId,
      text,
      receivedAt: now(),
      attachments,
      contextHint: deriveContextHint({ message, store: hitlStore }),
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
      if (typeof dedupe?.deleteMany === 'function') {
        dedupe.deleteMany(dedupeKeys);
      } else if (typeof dedupe?.remove === 'function') {
        for (const key of dedupeKeys) dedupe.remove(key);
      }
      logger.error('Failed to forward Feishu message to webhook', {
        error: redactError(error),
        message_id: payload.message_id,
        webhook: config.webhookDisplay,
      });
      return { status: 'forward_failed', payload, error };
    }
  }

  handleFeishuEvent.flush = dispatcher.flush;
  handleFeishuEvent.tick = dispatcher.tick;
  handleFeishuEvent.stop = dispatcher.stop;
  handleFeishuEvent.handleRecallEvent = dispatcher.handleRecallEvent;
  return handleFeishuEvent;
}
