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
import {
  DEFAULT_INBOUND_GC_MS,
  DEFAULT_INBOUND_SWEEP_CONCURRENCY,
  PACKAGE_ROOT,
  resolveHitlStorePath,
} from './config.mjs';
import { createAuditLog } from './audit-metrics.mjs';
import { createOutboxStore } from './outbox-store.mjs';
import { createOutboxDeliverer, createOutboxScheduler } from './outbox-runtime.mjs';
import { redactSensitiveText, scrubConfiguredSecrets } from './security/redact.mjs';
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
import { buildIncomingMessagePayload, forwardWebhook } from './adapters/webhook.mjs';
import { createFeishuClient, resolveSdkDomain, toSdkLoggerLevel } from './sdk.mjs';
import { createInboundInbox, DEFAULT_MAX_REVISIONS_PER_RECORD } from './inbound-inbox.mjs';
import { sanitizeError } from './error-redact.mjs';
import { deriveContextHint, deriveContextHintFromRecord, normalizeContextHint } from './context-hint.mjs';

export { DEFAULT_INBOUND_GC_MS };

export const DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY = 4;
export const DEFAULT_HITL_MAINTAIN_MS = 300_000;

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
function isoFromEpoch(value) {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return '';
}

function recordTextForPayload(record) {
  const base = typeof record.text === 'string' ? record.text : '';
  if (record.enrichment !== 'failed') return base;
  const reason =
    typeof record.enrichment_error === 'string' && record.enrichment_error !== ''
      ? record.enrichment_error
      : 'unknown error';
  const note = `[enrichment failed: ${reason}]`;
  return base ? `${base}\n${note}` : note;
}

const RECALL_EVENT_TYPES = new Set(['message_owner', 'group_owner', 'group_manager', 'enterprise_manager']);

function validRecallMessageId(value) {
  if (typeof value !== 'string') return null;
  if (value.length > 256) return null;
  if (value.trim() === '') return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  return value;
}

function normalizeRecallEventType(value) {
  return typeof value === 'string' && RECALL_EVENT_TYPES.has(value) ? value : null;
}

function parseRecallEventTime(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
    }
  }
  return fallback;
}

function normalizeBatchAppendOf(value) {
  if (!value || typeof value !== 'object') return null;
  const batchId = typeof value.batch_id === 'string' && value.batch_id !== '' ? value.batch_id : null;
  if (!batchId) return null;
  return {
    batch_id: batchId,
    message_ids: Array.isArray(value.message_ids) ? value.message_ids.map(String) : [],
    root_id: typeof value.root_id === 'string' ? value.root_id : '',
  };
}

function buildBatchPayload(records) {
  const ordered = [...records].sort(
    (a, b) => a.received_at - b.received_at || String(a.message_id).localeCompare(String(b.message_id)),
  );
  const first = ordered[0];
  const earliest = ordered.reduce(
    (min, record) => (record.received_at < min ? record.received_at : min),
    first.received_at,
  );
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

/**
 * Normalize an `im.message.list` item to the WS-event shape the shared
 * inbound gates consume (including real `mentions`).
 * @param {any} item
 * @param {{ chatId?: string, chatType?: string }} [options]
 */
export function normalizeSweepListItem(item, { chatId, chatType } = {}) {
  const content =
    typeof item?.body?.content === 'string' ? item.body.content : typeof item?.content === 'string' ? item.content : '';
  const senderId = item?.sender?.id ?? item?.sender?.sender_id?.open_id ?? '';
  return {
    event_id: `sweep:${item?.message_id ?? ''}`,
    sender: {
      sender_type: item?.sender?.sender_type ?? '',
      sender_id: { open_id: senderId },
    },
    message: {
      message_id: item?.message_id ?? '',
      chat_id: item?.chat_id ?? chatId ?? '',
      chat_type: item?.chat_type ?? chatType ?? '',
      message_type: item?.msg_type ?? item?.message_type ?? '',
      content,
      mentions: Array.isArray(item?.mentions) ? item.mentions : [],
      create_time: item?.create_time,
      root_id: item?.root_id ?? '',
      parent_id: item?.parent_id ?? '',
    },
  };
}

/**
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
  const work = new Set();
  const inflight = new Map();
  const coalesceWindows = new Map();
  const activeEnrichments = new Map();
  const coalesceMs = Number(config?.inboundCoalesceMs ?? 0);
  const ackTimeoutMs = Number(config?.inboundAckTimeoutMs ?? 60_000);
  const earlyFlush = config?.inboundEarlyFlush !== false;
  const hasCustomSleep = typeof sleep === 'function';
  const sleepFn = hasCustomSleep ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const logSecrets = () => mergeForwardSecrets(config);
  const redactError = (error) => sanitizeError(error, { secrets: logSecrets() });
  const sanitizeFailureReason = (error) => {
    const redacted = redactError(error);
    const rawMessage = typeof redacted?.message === 'string' ? redacted.message : '';
    const cleaned = redactSensitiveText(rawMessage).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!cleaned) return 'unknown error';
    if (cleaned === '[object Object]' && error !== null && typeof error === 'object') {
      try {
        if (typeof error.message !== 'string') return 'unknown error';
      } catch {
        return 'unknown error';
      }
    }
    return cleaned;
  };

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
    return track(
      task.catch((error) => {
        // Reactions are cosmetic; never block the actual forward or persist path.
        logger?.warn?.('Feishu acknowledgement reaction failed (non-fatal)', {
          error: redactError(error),
          message_id: messageId,
        });
      }),
    );
  }

  async function resolveInboundImages({
    messageId,
    images,
    failFast = false,
    concurrency = DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY,
  }) {
    if (config.mediaEnabled === false || !Array.isArray(images) || images.length === 0) {
      return { attachments: [], notes: [] };
    }
    const slots = new Array(images.length);
    const parsedLimit = Number(concurrency);
    const limit = Math.max(
      1,
      Math.min(
        images.length,
        Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.trunc(parsedLimit) : DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY,
      ),
    );
    let nextIndex = 0;
    let firstError = null;

    async function downloadOne(image) {
      if (typeof downloadImage === 'function') {
        return downloadImage({
          messageId,
          imageKey: image.imageKey,
        });
      }
      if (client) {
        return downloadMessageImage({
          client,
          messageId,
          imageKey: image.imageKey,
          mediaDir: config.mediaDir,
          maxBytes: config.mediaMaxBytes,
          ttlMs: config.mediaTtlMs,
          maxFiles: config.mediaMaxFiles,
          streamTimeoutMs: config.mediaStreamTimeoutMs,
          logger,
        });
      }
      throw new Error('image downloader is not configured');
    }

    async function runWorker() {
      while (true) {
        if (failFast && firstError) return;
        const index = nextIndex;
        if (index >= images.length) return;
        nextIndex += 1;
        const image = images[index];
        try {
          const downloaded = await downloadOne(image);
          slots[index] = {
            attachment: downloaded,
            note: `[image: ${downloaded.path}]`,
          };
        } catch (error) {
          if (failFast) {
            if (!firstError) firstError = error;
            return;
          }
          const reason = sanitizeFailureReason(error);
          slots[index] = {
            attachment: null,
            note: `[image download failed: ${image.imageKey} — ${reason}]`,
          };
          logger?.warn?.('Feishu image download failed (non-fatal)', {
            message_id: messageId,
            image_key: image.imageKey,
            error: redactError(error),
          });
        }
      }
    }

    await Promise.all(Array.from({ length: limit }, () => runWorker()));

    if (failFast && firstError) {
      throw firstError;
    }

    const attachments = [];
    const notes = [];
    for (const slot of slots) {
      if (!slot) continue;
      if (slot.attachment) attachments.push(slot.attachment);
      if (slot.note) notes.push(slot.note);
    }
    return { attachments, notes };
  }

  async function enrichRecord(record) {
    if (!inbox) return null;
    let live;
    try {
      live = inbox.recordFor(record.message_id);
    } catch {
      return null;
    }
    if (live.enrichment === 'done' || live.enrichment === 'failed') return live;
    let claimed = false;
    try {
      inbox.claimEnrichment(live.message_id, { at: nowMs() });
      claimed = true;
      live = inbox.recordFor(live.message_id);
      const rawMessage = {
        message_id: live.message_id,
        chat_id: live.chat_id,
        chat_type: live.chat_type,
        message_type: live.message_type,
        content: live.raw_content,
        mentions: live.mentions,
        root_id: live.root_id,
        parent_id: live.parent_id,
      };
      const extracted = extractMessageText(rawMessage);
      let text = extracted.text || live.text || '';
      const attachments = [];
      if (extracted.messageType === 'merge_forward') {
        const expansion = await expandMergeForward({
          message: rawMessage,
          getMessage:
            typeof getMessage === 'function'
              ? getMessage
              : (messageId) => client.im.message.get({ path: { message_id: messageId } }),
          maxDepth: config.mergeForwardMaxDepth ?? DEFAULT_MERGE_FORWARD_MAX_DEPTH,
          maxMessages: config.mergeForwardMaxMessages ?? DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
          maxItemChars: config.mergeForwardMaxItemChars ?? DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
          maxTotalChars: config.mergeForwardMaxTotalChars ?? DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
          timeoutMs: config.mergeForwardTimeoutMs ?? DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
          redact: (value) => scrubConfiguredSecrets(value, mergeForwardSecrets(config)),
        });
        text = expansion.text;
        if (!expansion.ok) {
          logger?.warn?.('merge_forward expansion failed; using fallback transcript', {
            message_id: live.message_id,
            reason: expansion.text,
          });
        }
      }
      const resolvedImages = await resolveInboundImages({
        messageId: live.message_id,
        images: extracted.images,
        failFast: true,
        concurrency: config.mediaDownloadConcurrency,
      });
      attachments.push(...resolvedImages.attachments);
      if (resolvedImages.notes.length > 0) {
        text = text ? `${text}\n${resolvedImages.notes.join('\n')}` : resolvedImages.notes.join('\n');
      }
      return inbox.completeEnrichment(live.message_id, {
        text,
        attachments,
        at: nowMs(),
      });
    } catch (error) {
      if (!claimed) return null;
      try {
        return inbox.failEnrichment(record.message_id, {
          error: sanitizeFailureReason(error),
          at: nowMs(),
        });
      } catch {
        return null;
      }
    }
  }

  async function enrichWithRetries(record) {
    for (let guard = 0; guard < 100; guard += 1) {
      let current;
      try {
        current = inbox.recordFor(record.message_id);
      } catch {
        return null;
      }
      if (current.enrichment === 'done' || current.enrichment === 'failed') return current;
      const result = await enrichRecord(record);
      if (!result) return current;
      if (result.enrichment === 'done' || result.enrichment === 'failed') return result;
      if (result.enrichment !== 'pending') return result;
    }
    try {
      return inbox.recordFor(record.message_id);
    } catch {
      return null;
    }
  }

  function startEnrichment(record) {
    const existing = activeEnrichments.get(record.message_id);
    if (existing) return existing;
    const promise = new Promise((resolve) => setImmediate(resolve))
      .then(() => enrichWithRetries(record))
      .catch((error) => {
        logger?.warn?.('Inbound enrichment failed (non-fatal)', {
          message_id: record.message_id,
          error: redactError(error),
        });
        return null;
      })
      .finally(() => {
        if (activeEnrichments.get(record.message_id) === promise) {
          activeEnrichments.delete(record.message_id);
        }
      });
    activeEnrichments.set(record.message_id, promise);
    return promise;
  }

  function mergeSnapshotRecords(records, updates) {
    if (!Array.isArray(records) || !Array.isArray(updates) || updates.length === 0) {
      return records;
    }
    const byId = new Map(updates.map((record) => [record.message_id, record]));
    return records.map((record) => byId.get(record.message_id) ?? record);
  }

  async function dispatchChat(chatId, { steerOnly = false, bypassCoalesce = false } = {}) {
    if (inboundDisabled) return;
    if (!inbox) return;
    let records = typeof inbox.snapshot === 'function' ? inbox.snapshot() : null;
    const recoveredLeases = inbox.reclaimExpiredLease(records ? { at: nowMs(), records } : { at: nowMs() });
    records = mergeSnapshotRecords(records, recoveredLeases);
    const recoveredEnrichments = inbox.reclaimExpiredEnrichment(records ? { at: nowMs(), records } : { at: nowMs() });
    records = mergeSnapshotRecords(records, recoveredEnrichments);
    // Bounded drain: claim one group at a time; on success keep draining,
    // on failure release/dead-letter and stop so the remaining groups stay
    // unclaimed for the next tick/notify.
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
      // Observability counter only — never part of any gateway Idempotency-Key.
      const attempt = Math.max(...claimed.map((record) => Number(record.attempts) || 0), 1);
      const payload = buildBatchPayload(claimed);
      let httpStatus = null;
      let forwardAttempted = false;
      try {
        // Read-only recheck immediately before the webhook POST: a recall
        // observed after claim aborts with zero webhook call.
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
          // A 2xx response is final: never route it through releaseClaim.
          // Finalize outside the failure try/catch so a finalize error is
          // logged sanitized and can never release or re-key the delivered
          // batch.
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
          // Pre-forward abort (recall/lease precheck failure): no webhook POST
          // was attempted, so no peer may be dead-lettered for attempts. Release
          // every claimed in_flight member with the claim lease: recalled
          // annotations -> recalled, peers -> received. A stale/expired lease
          // leaves all records untouched.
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
            // The lease-fenced release failed (stale/expired/raced): leave all
            // claimed records untouched instead of dead-lettering peers.
            exhaustedToDeadLetter = [];
          } else {
            try {
              // Confirm the claim lease still owns every exhausted peer before
              // dead-lettering; a stale claimant must not mutate a newer lease.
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

  function schedule(record) {
    const chatId = record.chat_id;
    const intent = normalizeContextHint(record.context_hint).delivery_intent;
    if (intent === 'steer' && earlyFlush) {
      // Early Flush: steer bypasses the coalesce timer and drains only
      // steer-containing candidates; queue-only groups stay queued/windowed.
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

  function scheduleNow(record, { steerOnly = false } = {}) {
    const enrichPromise = startEnrichment(record);
    return track(enrichPromise.then(() => notify(record.chat_id, { steerOnly })));
  }

  async function flush() {
    for (let i = 0; i < 50; i += 1) {
      const pending = [
        ...work,
        ...activeEnrichments.values(),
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
      for (const records of timeoutDeadLetters.values()) {
        const deadIds = records.map((record) => record.message_id);
        inbox.markDeadLetter(deadIds, { at: nowValue, error: 'ack timeout' });
        const first = records[0];
        logger?.error?.('Inbound message batch dead-lettered', {
          event: 'inbound_dead_letter',
          reason: 'ack_timeout',
          chat_id: first.chat_id,
          batch_id: first.batch_id ?? null,
          attempt: Math.max(...records.map((record) => Number(record.attempts) || 0), 1),
          message_count: deadIds.length,
          message_ids: deadIds,
          max_retries: first.max_retries ?? config?.inboundMaxRetries ?? null,
          error: null,
        });
      }
      for (const group of groups.values()) {
        inbox.requeueUnacked(group.ids, { at: nowValue });
        track(notify(group.chatId));
      }
    }
    return [];
  }

  async function handleFeishuEvent(data) {
    const message = data?.message;
    const sender = data?.sender;
    const senderType = sender?.sender_type ?? '';
    const senderOpenId = sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? '';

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
    if (chatType !== 'p2p' && config.groupRequireMention && !hasBotMention(message)) {
      logger.info('Group message without a bot mention ignored', {
        chat_id: message.chat_id ?? '',
        message_id: message.message_id,
      });
      return { status: 'ignored_no_mention' };
    }

    if (inboundDisabled) {
      logger.warn('Inbound message forwarding skipped: AGENT_WEBHOOK_URL is not configured in local-hitl mode', {
        message_id: message.message_id,
        chat_id: message.chat_id ?? '',
        local_hitl: true,
      });
      return { status: 'skipped_inbound_disabled', messageId: message.message_id };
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

    if (inbox) {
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
      scheduleAckReaction(message.message_id, { defer: true });
      schedule(record);
      return { status: 'persisted', record };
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
        redact: (text) => scrubConfiguredSecrets(text, mergeForwardSecrets(config)),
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
    const resolvedImages = await resolveInboundImages({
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
      // Every retry was exhausted without acknowledgement. Release this
      // delivery's dedupe keys so Feishu's legitimate redelivery can recover
      // the message instead of silently dropping it forever.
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

  async function handleRecallEvent(data) {
    if (inboundDisabled) return { status: 'skipped_inbound_disabled' };
    if (!inbox) return { status: 'skipped_no_inbox' };
    const messageId = validRecallMessageId(data?.message_id);
    if (!messageId) {
      logger?.warn?.('Ignoring malformed inbound recall event', {
        event: 'inbound_recall_ignored',
        reason: 'invalid_message_id',
      });
      return { status: 'ignored_malformed' };
    }
    const recallType = normalizeRecallEventType(data?.recall_type);
    const at = parseRecallEventTime(data?.recall_time, nowMs());
    const chatId = typeof data?.chat_id === 'string' && data.chat_id.trim() !== '' ? data.chat_id : undefined;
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

  handleFeishuEvent.flush = flush;
  handleFeishuEvent.tick = tick;
  handleFeishuEvent.stop = stop;
  handleFeishuEvent.handleRecallEvent = handleRecallEvent;
  return handleFeishuEvent;
}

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
        // Deleted items (including recalled messages absent from visible
        // history) are skipped: never normalized or handed to the handler,
        // while still advancing the watermark past them.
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
}) {
  const domain = resolveSdkDomain(sdk, config);
  const localHitl = config.localHitl === true;
  const inboundDisabled = localHitl && !config.webhookUrl;
  const client = createFeishuClient(sdk, config);

  const ackReaction = async ({ messageId, emoji }) => {
    await addMessageReaction(client, messageId, emoji);
  };

  const configuredSecrets = [config.webhookUrl, config.appSecret, config.appId].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
  // Durable `agent_hitl_v1` state. An explicit null path keeps tests fully
  // in memory; a hand-built config without hitlStorePath resolves through the
  // canonical resolver rather than silently falling back to memory.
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

  // v0.8.0: optional outbox + audit log. Strictly opt-in via config keys.
  // Unset means null — zero new disk files are created.
  // B3: configured service secrets are scrubbed from every persisted
  // payload/error/audit event (webhook URL + app credentials).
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
    hitlMaintainTimer = setInterval(() => {
      if (hitlMaintainRunning) return;
      hitlMaintainRunning = true;
      try {
        hitlStore.maintain();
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
  };
}
