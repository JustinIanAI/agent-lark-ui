/**
 * Inbound watermark reconciliation sweep and serialized sweep scheduler.
 */

import { DEFAULT_INBOUND_SWEEP_CONCURRENCY } from '../config.mjs';
import { sanitizeError } from '../error-redact.mjs';
import { mergeForwardSecrets, normalizeSweepListItem } from './gating.mjs';

function compareNewestFirst(a, b) {
  return (
    b.received_at - a.received_at ||
    b.state_version - a.state_version ||
    String(b.message_id).localeCompare(String(a.message_id))
  );
}

async function sweepChat({
  chatId,
  chatTypeByChat,
  inbox,
  config,
  client,
  logger,
  handler,
  maxPages,
  bootstrapMs,
  nowValue,
}) {
  const cursor = inbox.sweepCursor(chatId);
  const startTime = cursor > 0 ? cursor : bootstrapMs > 0 ? nowValue - bootstrapMs : nowValue;
  const startTimeSeconds = Math.max(0, Math.floor(startTime / 1000));
  const chatType = chatTypeByChat
    ? (chatTypeByChat.get(chatId) ?? '')
    : (inbox.listByChat(chatId).find((record) => record.chat_type)?.chat_type ?? '');
  let pageToken;
  const seenTokens = new Set();
  let pages = 0;
  let newest = cursor;
  let aborted = false;
  while (true) {
    if (maxPages > 0 && pages >= maxPages) break;
    pages += 1;
    let response;
    try {
      response = await client.im.message.list({
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          start_time: startTimeSeconds,
          sort_type: 'ByCreateTimeAsc',
          page_size: 50,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
    } catch (error) {
      logger?.warn?.('inbound sweep page read failed; aborting chat', {
        chat_id: chatId,
        error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
      });
      aborted = true;
      break;
    }
    const data = response?.data ?? response ?? {};
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      const created = Number(item.create_time ?? item.createTime ?? 0);
      if (item?.deleted === true) {
        if (created > newest) newest = created;
        continue;
      }
      if (cursor > 0 && created && created <= cursor) continue;
      const event = normalizeSweepListItem(item, { chatId, chatType: item.chat_type ?? chatType });
      if (typeof handler === 'function') {
        try {
          await handler(event);
        } catch (error) {
          logger?.warn?.('inbound sweep enqueue failed; aborting chat without advancing cursor', {
            chat_id: chatId,
            message_id: item?.message_id,
            error: sanitizeError(error, { secrets: mergeForwardSecrets(config) }),
          });
          aborted = true;
          break;
        }
      }
      if (created > newest) newest = created;
    }
    if (aborted) break;
    const nextToken = data.page_token ?? data.pageToken;
    if (nextToken && seenTokens.has(nextToken)) {
      aborted = true;
      break;
    }
    if (nextToken) seenTokens.add(nextToken);
    if (!data.has_more || !nextToken) break;
    pageToken = nextToken;
  }
  if (!aborted && (newest !== cursor || cursor === 0)) {
    const nextCursor = newest !== cursor ? newest : cursor > 0 ? cursor : startTime;
    inbox.sweepCursor(chatId, { at: nextCursor, chatType });
  }
}

/**
 * Watermark reconciliation sweep: per-chat cursors, shared gates, bounded paging.
 *
 * @param {{
 *   inbox?: any,
 *   config?: any,
 *   client?: any,
 *   logger?: any,
 *   handler?: any,
 *   nowMs?: () => number,
 *   localHitl?: boolean,
 * }} [options]
 */
export async function runInboundSweep({
  inbox,
  config,
  client,
  logger,
  handler,
  nowMs = () => Date.now(),
  localHitl,
} = {}) {
  const effectiveLocalHitl = localHitl === undefined ? config?.localHitl === true : localHitl === true;
  const inboundDisabled = effectiveLocalHitl && !config?.webhookUrl;
  if (inboundDisabled) return { chats: 0 };
  if (!inbox || !client?.im?.message?.list) return { chats: 0 };
  if (config?.inboundSweepMs !== undefined && config?.inboundSweepMs !== null && !(Number(config.inboundSweepMs) > 0)) {
    return { chats: 0 };
  }
  const chats = new Set();
  if (Array.isArray(config.allowedChatIds)) {
    for (const id of config.allowedChatIds) {
      if (id) chats.add(id);
    }
  }
  let chatTypeByChat = null;
  if (typeof inbox.snapshot === 'function') {
    const snapshotRecords = inbox.snapshot();
    chatTypeByChat = new Map();
    const bestRecordByChat = new Map();
    if (Array.isArray(snapshotRecords)) {
      for (const record of snapshotRecords) {
        const chatId = record?.chat_id;
        if (!chatId) continue;
        chats.add(chatId);
        if (!record.chat_type) continue;
        const currentBest = bestRecordByChat.get(chatId);
        if (!currentBest || compareNewestFirst(record, currentBest) < 0) {
          bestRecordByChat.set(chatId, record);
          chatTypeByChat.set(chatId, record.chat_type);
        }
      }
    }
  } else {
    for (const id of inbox.listChatIds()) chats.add(id);
  }
  const chatIds = [...chats];
  if (chatIds.length === 0) return { chats: 0 };

  const maxPages = Number(config.inboundSweepMaxPages ?? 20);
  const bootstrapMs = Number(config.inboundSweepBootstrapMs ?? 86_400_000);
  const rawConcurrency = Number(config.inboundSweepConcurrency ?? DEFAULT_INBOUND_SWEEP_CONCURRENCY);
  const concurrency = Number.isFinite(rawConcurrency) ? Math.floor(rawConcurrency) : DEFAULT_INBOUND_SWEEP_CONCURRENCY;
  const workerCount = Math.max(1, Math.min(concurrency, chatIds.length));
  const nowValue = nowMs();

  let nextIndex = 0;
  let swept = 0;
  const runWorker = async () => {
    while (nextIndex < chatIds.length) {
      const chatId = chatIds[nextIndex++];
      await sweepChat({
        chatId,
        chatTypeByChat,
        inbox,
        config,
        client,
        logger,
        handler,
        maxPages,
        bootstrapMs,
        nowValue,
      });
      swept += 1;
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return { chats: swept };
}

/**
 * Serialize inbound sweeps so interval ticks and WebSocket reconnects never
 * overlap. Interval ticks while a sweep is in flight are ignored; reconnects
 * coalesce into at most one queued follow-up sweep after settlement.
 *
 * @param {() => Promise<unknown>} run
 * @param {{ onError?: (error: unknown) => void }} [options]
 */
export function createSweepScheduler(run, { onError } = {}) {
  let inFlight = false;
  let pendingFollowUp = false;
  let stopped = false;

  const trigger = ({ queueIfBusy = false } = {}) => {
    if (stopped) return false;
    if (inFlight) {
      if (queueIfBusy) pendingFollowUp = true;
      return false;
    }
    inFlight = true;
    let promise;
    try {
      promise = Promise.resolve(run());
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise
      .catch((error) => {
        onError?.(error);
      })
      .finally(() => {
        inFlight = false;
        if (pendingFollowUp && !stopped) {
          pendingFollowUp = false;
          trigger({ queueIfBusy: false });
        }
      });
    return true;
  };

  trigger.stop = () => {
    stopped = true;
    pendingFollowUp = false;
  };
  trigger.isInFlight = () => inFlight;
  trigger.hasPending = () => pendingFollowUp;
  return trigger;
}
