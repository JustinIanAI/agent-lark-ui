/**
 * Inbound media download and `merge_forward` expansion enrichment.
 */

import { downloadMessageImage } from '../media.mjs';
import {
  DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
  DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
  expandMergeForward,
} from '../merge-forward.mjs';
import { extractMessageText } from '../messages.mjs';
import { scrubConfiguredSecrets } from '../security/redact.mjs';
import { mergeForwardSecrets } from './gating.mjs';

export const DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY = 4;

const ENRICHMENT_FENCE_ERROR_CODES = new Set([
  'INBOX_LEASE_MISMATCH',
  'INBOX_LEASE_EXPIRED',
  'INBOX_CAS_CONFLICT',
  'INBOX_INVALID_TRANSITION',
]);

/**
 * Build inbound media and `merge_forward` enrichment helpers for both
 * direct-forward and durable-inbox paths.
 *
 * @param {{
 *   config: any,
 *   logger: any,
 *   client?: any,
 *   downloadImage?: any,
 *   getMessage?: any,
 *   inbox?: any,
 *   nowMs?: () => number,
 *   redactError: (error: unknown) => any,
 *   sanitizeFailureReason: (error: unknown) => string,
 * }} options
 */
export function createInboundEnricher({
  config,
  logger,
  client = null,
  downloadImage = null,
  getMessage = null,
  inbox = null,
  nowMs = () => Date.now(),
  redactError,
  sanitizeFailureReason,
}) {
  const activeEnrichments = new Map();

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

  async function expandMergeForwardMessage(rawMessage) {
    return expandMergeForward({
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
    let claimedRecord = null;
    try {
      claimedRecord = inbox.claimEnrichment(live.message_id, { at: nowMs() });
      live = claimedRecord;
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
        const expansion = await expandMergeForwardMessage(rawMessage);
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
      try {
        return inbox.completeEnrichment(live.message_id, {
          text,
          attachments,
          at: nowMs(),
          leaseId: claimedRecord.enrichment_lease_id,
        });
      } catch (completeError) {
        const code =
          completeError && typeof completeError === 'object' && 'code' in completeError ? completeError.code : null;
        if (typeof code === 'string' && ENRICHMENT_FENCE_ERROR_CODES.has(code)) {
          return null;
        }
        throw completeError;
      }
    } catch (error) {
      if (!claimedRecord) return null;
      try {
        return inbox.failEnrichment(record.message_id, {
          error: sanitizeFailureReason(error),
          at: nowMs(),
          leaseId: claimedRecord.enrichment_lease_id,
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

  return {
    resolveInboundImages,
    expandMergeForwardMessage,
    enrichRecord,
    enrichWithRetries,
    startEnrichment,
    getActiveEnrichments: () => [...activeEnrichments.values()],
  };
}
