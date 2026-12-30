/**
 * Durable inbound inbox batching, coalesce timers, serialized per-chat
 * webhook dispatch, retry/dead-letter handling, and inbound recall events.
 */

import { forwardWebhook } from '../adapters/webhook.mjs';
import { deriveContextHintFromRecord, normalizeContextHint } from '../context-hint.mjs';
import { isoFromEpoch, normalizeBatchAppendOf, parseRecallEvent, recordTextForPayload } from './gating.mjs';

/**
 * Build the webhook payload for a claimed batch of inbox records.
 *
 * @param {any[]} records
 */
export function buildBatchPayload(records) {
  const ordered = [...records].sort(
    (a, b) => a.received_at - b.received_at || String(a.message_id).localeCompare(String(b.message_id)),
  );
  const first = ordered[0];
  const earliest = ordered.reduce((min, record) => Math.min(record.received_at, min), first.received_at);
  const payload = {
    event_type: 'im.message.receive_v1',
    sender_open_id: first.sender_open_id ?? '',
    chat_id: first.chat_id ?? '',
    chat_type: first.chat_type ?? '',
    message_id: first.message_id ?? '',
    root_id: first.root_id ?? '',
    parent_id: first.parent_id ?? '',
    message_type: first.message_type ?? '',
    text: recordTextForPayload(first),
    received_at: isoFromEpoch(earliest),
    context_hint:
      first.context_hint && typeof first.context_hint === 'object'
        ? normalizeContextHint(first.context_hint)
        : deriveContextHintFromRecord(first),
    append_of: normalizeBatchAppendOf(first.append_of),
    messages: ordered.map((record) => ({
      message_id: record.message_id,
      chat_id: record.chat_id,
      sender_open_id: record.sender_open_id,
      message_type: record.message_type,
      text: recordTextForPayload(record),
      received_at: isoFromEpoch(record.received_at),
      root_id: record.root_id,
      attachments: record.attachments ?? [],
      enrichment: record.enrichment,
    })),
  };
  if (Array.isArray(first.attachments) && first.attachments.length > 0) {
    payload.attachments = first.attachments;
  }
  return payload;
}

function mergeSnapshotRecords(records, updates) {
  if (!Array.isArray(records) || !Array.isArray(updates) || updates.length === 0) {
    return records;
  }
  const byId = new Map(updates.map((record) => [record.message_id, record]));
  return records.map((record) => byId.get(record.message_id) ?? record);
}

/**
 * Create the durable inbox dispatcher managing coalesce windows, serialized
 * per-chat webhook delivery, ack-timeout requeue/dead-letter ticks, and
 * inbound recall transitions.
 *
 * @param {{
 *   config: any,
 *   logger: any,
 *   inbox?: any,
 *   fetchImpl?: any,
 *   sleep?: (ms: number) => Promise<void> | void,
 *   nowMs?: () => number,
 *   inboundDisabled?: boolean,
 *   startEnrichment: (record: any) => Promise<any>,
 *   getActiveEnrichments?: () => Promise<any>[],
 *   redactError: (error: unknown) => any,
 * }} options
 */
export function createInboxDispatcher({
  config,
  logger,
  inbox = null,
  fetchImpl = globalThis.fetch,
  sleep,
  nowMs = () => Date.now(),
  inboundDisabled = false,
  startEnrichment,
  getActiveEnrichments = () => [],
  redactError,
}) {
  const work = new Set();
  const inflight = new Map();
  const coalesceWindows = new Map();
  const coalesceMs = Number(config?.inboundCoalesceMs ?? 0);
  const ackTimeoutMs = Number(config?.inboundAckTimeoutMs ?? 60_000);
  const earlyFlush = config?.inboundEarlyFlush !== false;
  const hasCustomSleep = typeof sleep === 'function';
  const sleepFn = hasCustomSleep ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function track(promise) {
    const started = Promise.resolve(promise)
      .catch((error) => {
        logger?.warn?.('Inbound background task failed (non-fatal)', {
          error: redactError(error),
        });
      })
      .finally(() => {
        work.delete(started);
      });
    work.add(started);
    return started;
  }

  async function dispatchChat(chatId, { steerOnly = false, bypassCoalesce = false } = {}) {
    if (inboundDisabled) return;
    if (!inbox) return;
    let records = typeof inbox.snapshot === 'function' ? inbox.snapshot() : null;
    const recoveredLeases = inbox.reclaimExpiredLease(records ? { at: nowMs(), records } : { at: nowMs() });
    records = mergeSnapshotRecords(records, recoveredLeases);
    const recoveredEnrichments = inbox.reclaimExpiredEnrichment(records ? { at: nowMs(), records } : { at: nowMs() });
    records = mergeSnapshotRecords(records, recoveredEnrichments);

    for (let groupIndex = 0; groupIndex < 100; groupIndex += 1) {
      const effectiveBypassCoalesce = bypassCoalesce === true && !coalesceWindows.has(chatId);
      const claimOptions = {
        at: nowMs(),
        steerOnly,
        ...(effectiveBypassCoalesce ? { bypassCoalesce: true } : {}),
        ...(records ? { records } : {}),
      };
      const claimed = inbox.claimBatch(chatId, claimOptions);
      if (claimed.length === 0) break;
      records = mergeSnapshotRecords(records, claimed);
      const ids = claimed.map((record) => record.message_id);
      const batchId = claimed[0].batch_id;
      const leaseId = claimed[0].lease_id;
      const attempt = Math.max(...claimed.map((record) => Number(record.attempts) || 0), 1);
      const payload = buildBatchPayload(claimed);
      let httpStatus = null;
      let forwardAttempted = false;
      try {
        inbox.assertDispatchable(ids, { leaseId, at: nowMs() });
        forwardAttempted = true;
        const result = await forwardWebhook({
          url: config.webhookUrl,
          payload,
          format: config.webhookFormat ?? 'generic',
          timeoutMs: config.webhookTimeoutMs,
          maxRetries: 0,
          idempotencyKey: batchId ? `inbound:${batchId}` : undefined,
          fetchImpl,
          sleep: sleepFn,
          logger,
        });
        const status = Number(result?.status ?? 0);
        httpStatus = status;
        if (status >= 200 && status < 300) {
          try {
            const dispatchedAt = nowMs();
            const finalized = inbox.markDispatched(ids, {
              batchId,
              at: dispatchedAt,
              ...(typeof leaseId === 'string' && leaseId !== '' ? { leaseId } : {}),
              afterDelivery: true,
            });
            if (records) {
              if (finalized && Array.isArray(finalized.dispatched_ids)) {
                const dispatchedSet = new Set(finalized.dispatched_ids);
                const recalledSet = new Set(Array.isArray(finalized.recalled_ids) ? finalized.recalled_ids : []);
                const finalizedUpdates = claimed.map((record) => {
                  if (recalledSet.has(record.message_id)) {
                    return {
                      ...record,
                      state: 'recalled',
                      recalled_at: record.recalled_at ?? dispatchedAt,
                      recalled_after_dispatch: true,
                      lease_id: null,
                      lease_expires_at: null,
                      state_version: (Number(record.state_version) || 0) + 1,
                    };
                  }
                  if (dispatchedSet.has(record.message_id)) {
                    return {
                      ...record,
                      state: 'dispatched',
                      dispatched_at: dispatchedAt,
                      lease_id: null,
                      lease_expires_at: null,
                      batch_id: record.batch_id ?? batchId ?? null,
                      state_version: (Number(record.state_version) || 0) + 1,
                    };
                  }
                  return record;
                });
                records = mergeSnapshotRecords(records, finalizedUpdates);
              } else if (Array.isArray(finalized)) {
                records = mergeSnapshotRecords(records, finalized);
              } else if (finalized && typeof finalized === 'object' && finalized.message_id) {
                records = mergeSnapshotRecords(records, [finalized]);
              }
            }
          } catch (error) {
            logger?.warn?.('Inbound dispatch final state update failed', {
              event: 'inbound_dispatch_finalize_failed',
              chat_id: chatId,
              batch_id: batchId ?? null,
              attempt,
              message_count: ids.length,
              message_ids: ids,
              http_status: status,
              error: redactError(error),
            });
          }
          logger?.info?.('Inbound dispatch attempted', {
            event: 'inbound_dispatch',
            outcome: 'succeeded',
            chat_id: chatId,
            batch_id: batchId ?? null,
            attempt,
            message_count: ids.length,
            message_ids: ids,
            http_status: status,
          });
          continue;
        }
        throw new Error(`webhook status ${status}`);
      } catch (error) {
        const live = [];
        for (const id of ids) {
          try {
            live.push(inbox.recordFor(id));
          } catch {
            // record vanished; nothing to release
          }
        }
        const isRecalled = (record) =>
          record.state === 'recalled' || (record.recalled_at !== null && record.recalled_at !== undefined);
        const inFlight = live.filter((record) => record.state === 'in_flight');
        const leaseOption = typeof leaseId === 'string' && leaseId !== '' ? { leaseId } : {};
        if (!forwardAttempted) {
          if (inFlight.length > 0) {
            try {
              inbox.releaseClaim(
                inFlight.map((record) => record.message_id),
                {
                  at: nowMs(),
                  error: String(error?.message ?? error),
                  ...leaseOption,
                },
              );
            } catch (releaseError) {
              logger?.warn?.('Inbound dispatch claim release failed', {
                event: 'inbound_dispatch_release_failed',
                chat_id: chatId,
                batch_id: batchId ?? null,
                message_ids: inFlight.map((record) => record.message_id),
                error: redactError(releaseError),
              });
            }
          }
          logger?.warn?.('Inbound dispatch aborted before forward', {
            event: 'inbound_dispatch',
            outcome: 'aborted_before_forward',
            chat_id: chatId,
            batch_id: batchId ?? null,
            attempt,
            message_count: ids.length,
            message_ids: ids,
            error: redactError(error),
          });
          break;
        }
        const exhausted = inFlight.filter((record) => !isRecalled(record) && record.attempts > record.max_retries);
        const retryable = inFlight.filter((record) => !isRecalled(record) && record.attempts <= record.max_retries);
        const releaseable = inFlight.filter((record) => isRecalled(record) || record.attempts <= record.max_retries);
        let releaseFailed = false;
        if (releaseable.length > 0) {
          try {
            inbox.releaseClaim(
              releaseable.map((record) => record.message_id),
              {
                at: nowMs(),
                error: String(error?.message ?? error),
                ...leaseOption,
              },
            );
          } catch (releaseError) {
            releaseFailed = true;
            logger?.warn?.('Inbound dispatch claim release failed', {
              event: 'inbound_dispatch_release_failed',
              chat_id: chatId,
              batch_id: batchId ?? null,
              message_ids: releaseable.map((record) => record.message_id),
              error: redactError(releaseError),
            });
          }
        }
        let exhaustedToDeadLetter = exhausted;
        if (exhausted.length > 0) {
          if (releaseFailed) {
            exhaustedToDeadLetter = [];
          } else {
            try {
              inbox.assertDispatchable(
                exhausted.map((record) => record.message_id),
                { leaseId, at: nowMs() },
              );
            } catch (ownershipError) {
              exhaustedToDeadLetter = [];
              logger?.warn?.('Inbound dispatch claim release failed', {
                event: 'inbound_dispatch_release_failed',
                chat_id: chatId,
                batch_id: batchId ?? null,
                message_ids: exhausted.map((record) => record.message_id),
                error: redactError(ownershipError),
              });
            }
          }
        }
        let deadLettered = [];
        if (exhaustedToDeadLetter.length > 0) {
          try {
            inbox.markDeadLetter(
              exhaustedToDeadLetter.map((record) => record.message_id),
              { at: nowMs(), error: String(error?.message ?? error) },
            );
            deadLettered = exhaustedToDeadLetter.map((record) => record.message_id);
          } catch (deadLetterError) {
            logger?.warn?.('Inbound dispatch dead-letter update failed', {
              event: 'inbound_dispatch_dead_letter_failed',
              chat_id: chatId,
              batch_id: batchId ?? null,
              message_ids: exhaustedToDeadLetter.map((record) => record.message_id),
              error: redactError(deadLetterError),
            });
          }
        }
        if (retryable.length > 0 && !releaseFailed) {
          logger?.warn?.('Inbound dispatch attempted', {
            event: 'inbound_dispatch',
            outcome: 'failed_retry',
            chat_id: chatId,
            batch_id: batchId ?? null,
            attempt,
            message_count: ids.length,
            message_ids: ids,
            http_status: Number.isInteger(httpStatus) ? httpStatus : null,
            error: redactError(error),
          });
        }
        if (deadLettered.length > 0) {
          logger?.error?.('Inbound message batch dead-lettered', {
            event: 'inbound_dead_letter',
            reason: 'dispatch_failed',
            chat_id: chatId,
            batch_id: batchId ?? null,
            attempt,
            message_count: deadLettered.length,
            message_ids: deadLettered,
            max_retries: config.inboundMaxRetries ?? null,
            error: redactError(error),
          });
        }
        break;
      }
    }
  }

  function notify(chatId, { steerOnly = false, bypassCoalesce = false } = {}) {
    if (inboundDisabled) return Promise.resolve();
    const previous = inflight.get(chatId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => dispatchChat(chatId, { steerOnly, bypassCoalesce }))
      .finally(() => {
        if (inflight.get(chatId) === next) inflight.delete(chatId);
      });
    inflight.set(chatId, next);
    return next;
  }

  /**
   * Per-chat coalescing window. All records arriving inside the window share
   * ONE window; when the window closes the dispatcher waits for every
   * in-window enrichment to settle and then dispatches ONE batch.
   */
  function ensureCoalesceWindow(chatId) {
    const existing = coalesceWindows.get(chatId);
    if (existing) return existing;
    const enrichments = new Set();
    let cancelled = false;
    let timer = null;
    /** @type {(value?: any) => void} */
    let resolveClosed = () => {};
    const closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    const win = {
      enrichments,
      closed,
      cancel() {
        if (cancelled) return;
        cancelled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (coalesceWindows.get(chatId) === win) coalesceWindows.delete(chatId);
        resolveClosed();
      },
    };
    const onWindowClose = async () => {
      if (cancelled) return;
      if (coalesceWindows.get(chatId) === win) coalesceWindows.delete(chatId);
      await Promise.allSettled([...enrichments]);
      if (cancelled) return;
      return notify(chatId, { bypassCoalesce: true });
    };
    if (hasCustomSleep) {
      Promise.resolve(sleep(coalesceMs)).then(
        () => onWindowClose().finally(() => resolveClosed()),
        () => resolveClosed(),
      );
    } else {
      timer = setTimeout(() => {
        timer = null;
        onWindowClose().finally(() => resolveClosed());
      }, coalesceMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    coalesceWindows.set(chatId, win);
    return win;
  }

  function stop() {
    for (const win of [...coalesceWindows.values()]) {
      win.cancel();
    }
    coalesceWindows.clear();
  }

  function scheduleNow(record, { steerOnly = false } = {}) {
    const enrichPromise = startEnrichment(record);
    return track(enrichPromise.then(() => notify(record.chat_id, { steerOnly })));
  }

  function schedule(record) {
    const chatId = record.chat_id;
    const intent = normalizeContextHint(record.context_hint).delivery_intent;
    if (intent === 'steer' && earlyFlush) {
      return scheduleNow(record, { steerOnly: true });
    }
    const window = coalesceMs > 0 ? ensureCoalesceWindow(chatId) : null;
    const enrichPromise = startEnrichment(record);
    if (window) window.enrichments.add(enrichPromise);
    const task = (async () => {
      await enrichPromise;
      if (window) {
        window.enrichments.delete(enrichPromise);
        await window.closed;
      } else {
        await notify(chatId);
      }
    })();
    return track(task);
  }

  async function flush() {
    for (let i = 0; i < 50; i += 1) {
      const pending = [
        ...work,
        ...getActiveEnrichments(),
        ...inflight.values(),
        ...[...coalesceWindows.values()].map((win) => win.closed),
      ];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /**
   * @param {{ at?: number }} [options]
   */
  function tick({ at } = {}) {
    if (inboundDisabled) return [];
    if (!inbox) return [];
    const nowValue = at ?? nowMs();
    let records = typeof inbox.snapshot === 'function' ? inbox.snapshot() : null;
    const recoveredLeases = inbox.reclaimExpiredLease(records ? { at: nowValue, records } : { at: nowValue });
    records = mergeSnapshotRecords(records, recoveredLeases);
    const recoveredEnrichments = inbox.reclaimExpiredEnrichment(records ? { at: nowValue, records } : { at: nowValue });
    records = mergeSnapshotRecords(records, recoveredEnrichments);

    let byChat;
    if (records) {
      byChat = new Map();
      for (const record of records) {
        if (!record?.chat_id) continue;
        let list = byChat.get(record.chat_id);
        if (!list) {
          list = [];
          byChat.set(record.chat_id, list);
        }
        list.push(record);
      }
      for (const list of byChat.values()) {
        list.sort(
          (a, b) =>
            b.received_at - a.received_at ||
            b.state_version - a.state_version ||
            b.message_id.localeCompare(a.message_id),
        );
      }
    } else {
      byChat = new Map();
      for (const chatId of inbox.listChatIds()) {
        byChat.set(chatId, inbox.listByChat(chatId));
      }
    }

    for (const [chatId, chatRecords] of byChat) {
      const windowOpen = coalesceWindows.has(chatId);
      for (const record of chatRecords) {
        if (record.state !== 'received') continue;
        const hasBatchId = typeof record.batch_id === 'string' && record.batch_id !== '';
        const isEarlyFlushSteer = earlyFlush && normalizeContextHint(record.context_hint).delivery_intent === 'steer';
        const withinCoalesce =
          !hasBatchId &&
          !isEarlyFlushSteer &&
          (windowOpen || (coalesceMs > 0 && nowValue - (Number(record.received_at) || 0) < coalesceMs));
        if (withinCoalesce) continue;
        const dispatchOptions = isEarlyFlushSteer && windowOpen ? { steerOnly: true } : undefined;
        if (record.enrichment === 'pending') {
          scheduleNow(record, dispatchOptions);
        } else if (record.enrichment === 'done' || record.enrichment === 'failed') {
          track(notify(chatId, dispatchOptions));
          break;
        }
      }
    }
    if (ackTimeoutMs > 0) {
      const groups = new Map();
      const timeoutDeadLetters = new Map();
      for (const chatRecords of byChat.values()) {
        for (const record of chatRecords) {
          if (record.state !== 'dispatched') continue;
          const age = nowValue - (record.dispatched_at ?? 0);
          if (age < ackTimeoutMs * 2 ** Math.max(0, record.attempts - 1)) continue;
          if (record.attempts > record.max_retries) {
            const key = `${record.chat_id}:${record.batch_id ?? record.message_id}`;
            if (!timeoutDeadLetters.has(key)) timeoutDeadLetters.set(key, []);
            timeoutDeadLetters.get(key).push(record);
            continue;
          }
          const groupKey = record.batch_id ?? `${record.chat_id}:${record.message_id}`;
          if (!groups.has(groupKey)) groups.set(groupKey, { chatId: record.chat_id, ids: [] });
          groups.get(groupKey).ids.push(record.message_id);
        }
      }
      for (const deadRecords of timeoutDeadLetters.values()) {
        const deadIds = deadRecords.map((record) => record.message_id);
        const first = deadRecords[0];
        try {
          const marked = inbox.markDeadLetter(deadIds, {
            at: nowValue,
            error: 'ack timeout',
            skipTerminal: true,
          });
          const transitioned = Array.isArray(marked) ? marked : marked ? [marked] : [];
          if (transitioned.length > 0) {
            const transitionedIds = transitioned.map((record) => record.message_id);
            logger?.error?.('Inbound message batch dead-lettered', {
              event: 'inbound_dead_letter',
              reason: 'ack_timeout',
              chat_id: first.chat_id,
              batch_id: first.batch_id ?? null,
              attempt: Math.max(...transitioned.map((record) => Number(record.attempts) || 0), 1),
              message_count: transitionedIds.length,
              message_ids: transitionedIds,
              max_retries: first.max_retries ?? config?.inboundMaxRetries ?? null,
              error: null,
            });
          }
        } catch (error) {
          logger?.warn?.('Inbound ack-timeout dead-letter failed', {
            event: 'inbound_tick_dead_letter_failed',
            chat_id: first.chat_id,
            batch_id: first.batch_id ?? null,
            message_ids: deadIds,
            error: redactError(error),
          });
        }
      }
      for (const group of groups.values()) {
        try {
          const requeued = inbox.requeueUnacked(group.ids, { at: nowValue, skipTerminal: true });
          const transitioned = Array.isArray(requeued) ? requeued : requeued ? [requeued] : [];
          if (transitioned.length > 0) {
            track(notify(group.chatId));
          }
        } catch (error) {
          logger?.warn?.('Inbound ack-timeout requeue failed', {
            event: 'inbound_tick_requeue_failed',
            chat_id: group.chatId,
            message_ids: group.ids,
            error: redactError(error),
          });
        }
      }
    }
    return [];
  }

  async function handleRecallEvent(data) {
    if (inboundDisabled) return { status: 'skipped_inbound_disabled' };
    if (!inbox) return { status: 'skipped_no_inbox' };
    const parsed = parseRecallEvent(data, nowMs());
    if (!parsed.ok) {
      logger?.warn?.('Ignoring malformed inbound recall event', {
        event: 'inbound_recall_ignored',
        reason: parsed.reason,
      });
      return { status: 'ignored_malformed' };
    }
    const { messageId, recallType, at, chatId } = parsed;
    let current;
    try {
      current = inbox.recordFor(messageId);
    } catch (error) {
      if (error?.code === 'INBOX_RECORD_NOT_FOUND') {
        return { status: 'unknown_message', message_id: messageId };
      }
      logger?.warn?.('Inbound recall lookup failed', {
        event: 'inbound_recall_failed',
        message_id: messageId,
        error: redactError(error),
      });
      return { status: 'error', message_id: messageId };
    }
    if (chatId !== undefined && current.chat_id !== chatId) {
      logger?.info?.('Inbound recall event chat mismatch ignored', {
        event: 'inbound_recall_ignored',
        reason: 'chat_mismatch',
        message_id: messageId,
      });
      return { status: 'ignored_chat_mismatch', message_id: messageId };
    }
    try {
      const result = inbox.markRecalled(messageId, {
        at,
        recallType,
        source: 'inbound_event',
        ...(chatId !== undefined ? { chatId } : {}),
      });
      const outcome = result?.outcome;
      if (outcome === 'ignored_chat_mismatch') {
        logger?.info?.('Inbound recall event chat mismatch ignored', {
          event: 'inbound_recall_ignored',
          reason: 'chat_mismatch',
          message_id: messageId,
        });
        return { status: 'ignored_chat_mismatch', message_id: messageId };
      }
      if (outcome === 'conflict') {
        logger?.warn?.('Inbound recall transition conflicted', {
          event: 'inbound_recall_conflict',
          message_id: messageId,
        });
        return { status: 'conflict', message_id: messageId };
      }
      return {
        status: outcome ?? 'error',
        message_id: messageId,
        recalled_after_dispatch: result?.recalled_after_dispatch === true,
      };
    } catch (error) {
      logger?.warn?.('Inbound recall transition failed', {
        event: 'inbound_recall_failed',
        message_id: messageId,
        error: redactError(error),
      });
      return { status: 'error', message_id: messageId };
    }
  }

  return {
    track,
    dispatchChat,
    notify,
    schedule,
    scheduleNow,
    tick,
    flush,
    stop,
    handleRecallEvent,
  };
}
