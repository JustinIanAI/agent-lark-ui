/**
 * Shared inbound-inbox consumer logic used by the unified CLI
 * (`agent-lark-ui inbox pull|ack`) and the MCP inbox tools
 * (Wave 3 Slice 1, design §2.2.2).
 *
 * Peek is pure read-only; claim uses the inbox all-or-nothing shared-lease
 * `claimBatch`; ack funnels through `ackInboundMessages` with lease-fenced
 * `in_flight -> acked` completion.
 */

import { createInboundInbox, ackInboundMessages } from './inbound-inbox.mjs';

export const INBOX_CONSUMER_JSON_LIMIT_DEFAULT = 50;
export const INBOX_CONSUMER_PEER_LIMIT_MAX = 500;
export const INBOX_CONSUMER_CLAIM_LIMIT_MAX = 50;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

function argumentError(message, ErrorCtor = TypeError) {
  /** @type {Error & { code?: string }} */
  const error = new ErrorCtor(message);
  error.code = 'INBOX_INVALID_ARGUMENT';
  return error;
}

function assertLimit(value, { name = 'limit', min, max, fallback }) {
  const effective = value === undefined ? fallback : value;
  if (!Number.isInteger(effective) || effective < min || effective > max) {
    throw argumentError(`${name} must be an integer between ${min} and ${max}.`, RangeError);
  }
  return effective;
}

function assertOptionalChatId(chatId) {
  if (chatId === undefined || chatId === null) return undefined;
  if (typeof chatId !== 'string' || chatId.length < 1 || chatId.length > 128 || CONTROL_CHARS_RE.test(chatId)) {
    throw argumentError('chatId must be a string of 1..128 characters with no control characters.');
  }
  return chatId;
}

function assertOptionalLeaseId(leaseId) {
  if (leaseId === undefined || leaseId === null) return undefined;
  if (typeof leaseId !== 'string' || leaseId.length < 1 || leaseId.length > 128 || CONTROL_CHARS_RE.test(leaseId)) {
    throw argumentError('leaseId must be a string of 1..128 characters with no control characters.');
  }
  return leaseId;
}

function assertMessageIds(messageIds) {
  if (!Array.isArray(messageIds) || messageIds.length < 1 || messageIds.length > 500) {
    throw argumentError('messageIds must be an array of 1..500 message ids.');
  }
  const seen = new Set();
  const normalized = [];
  for (const id of messageIds) {
    if (typeof id !== 'string' || id.length < 1 || id.length > 256 || CONTROL_CHARS_RE.test(id)) {
      throw argumentError('Each message id must be a string of 1..256 characters with no control characters.');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

/**
 * Build the durable inbox from a resolved config.
 * Missing inbox dir throws a typed `INBOX_NOT_CONFIGURED` error.
 * @param {any} config
 * @param {{ now?: () => number, scrubber?: (text: string) => string, ensure?: boolean }} [options]
 */
export function createConfiguredInbox(config, { now, scrubber, ensure = true } = {}) {
  if (!config || typeof config.inboundInboxDir !== 'string' || config.inboundInboxDir.trim() === '') {
    /** @type {Error & { code?: string }} */
    const error = new Error('INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.');
    error.code = 'INBOX_NOT_CONFIGURED';
    throw error;
  }
  return createInboundInbox({
    dir: config.inboundInboxDir,
    now,
    scrubber,
    maxRetries: config.inboundMaxRetries ?? 5,
    ackTimeoutMs: config.inboundAckTimeoutMs ?? 60_000,
    coalesceMs: config.inboundCoalesceMs ?? 1_500,
    retentionMs: config.inboundRetentionMs ?? 86_400_000,
    maxRevisionsPerRecord: config.inboundMaxRevisions ?? 2,
    batchByRoot: config.inboundBatchByRoot === true,
    appendMerge: config.inboundAppendMerge !== false,
    ensureDir: ensure,
  });
}

/**
 * Pure read-only queue preview (`peekUnacked`); no writes, no clock.
 * @param {{ inbox?: any, chatId?: string, limit?: number }} [options]
 */
export function peekInboundQueue({ inbox, chatId, limit } = {}) {
  const effectiveLimit = assertLimit(limit, {
    min: 1,
    max: INBOX_CONSUMER_PEER_LIMIT_MAX,
    fallback: INBOX_CONSUMER_JSON_LIMIT_DEFAULT,
  });
  const effectiveChatId = assertOptionalChatId(chatId);
  const preview = inbox.peekUnacked({ chatId: effectiveChatId, limit: effectiveLimit });
  return { ok: true, mode: 'peek', ...preview };
}

const DISPATCHABLE_ENRICHMENT = new Set(['done', 'failed']);

function isDispatchableRecord(entry) {
  return (
    entry?.state === 'received' &&
    DISPATCHABLE_ENRICHMENT.has(entry.enrichment) &&
    entry?.state !== 'recalled' &&
    (entry?.recalled_at === undefined || entry?.recalled_at === null)
  );
}

function mergeSnapshotRecords(records, updates) {
  if (!Array.isArray(records) || !Array.isArray(updates) || updates.length === 0) {
    return records;
  }
  const byId = new Map(updates.map((record) => [record.message_id, record]));
  return records.map((record) => byId.get(record.message_id) ?? record);
}

/**
 * Reclaim expired delivery/enrichment leases, then claim up to `limit`
 * whole dispatchable groups (each sharing one lease_id/expiry).
 * @param {{ inbox?: any, chatId?: string, limit?: number, at?: number }} [options]
 */
export function claimInboundQueue({ inbox, chatId, limit = 1, at } = {}) {
  const effectiveLimit = assertLimit(limit, {
    min: 1,
    max: INBOX_CONSUMER_CLAIM_LIMIT_MAX,
    fallback: 1,
  });
  const effectiveChatId = assertOptionalChatId(chatId);
  const atMs = at ?? Date.now();
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
    throw argumentError('at must be a finite epoch-millisecond number.');
  }
  let recordsByChat = null;
  let chats;
  if (typeof inbox.snapshot === 'function') {
    let records = inbox.snapshot();
    const recoveredLeases = inbox.reclaimExpiredLease({ at: atMs, records });
    records = mergeSnapshotRecords(records, recoveredLeases);
    const recoveredEnrichments = inbox.reclaimExpiredEnrichment({ at: atMs, records });
    records = mergeSnapshotRecords(records, recoveredEnrichments);
    recordsByChat = new Map();
    const dispatchableChats = new Set();
    if (Array.isArray(records)) {
      for (const record of records) {
        const cid = record?.chat_id;
        if (!cid) continue;
        let list = recordsByChat.get(cid);
        if (!list) {
          list = [];
          recordsByChat.set(cid, list);
        }
        list.push(record);
        if (isDispatchableRecord(record)) {
          dispatchableChats.add(cid);
        }
      }
    }
    chats = effectiveChatId ? [effectiveChatId] : [...dispatchableChats].sort();
  } else {
    inbox.reclaimExpiredLease({ at: atMs });
    inbox.reclaimExpiredEnrichment({ at: atMs });
    chats = effectiveChatId ? [effectiveChatId] : [...inbox.listChatIds()].sort();
  }
  const batches = [];
  if (chats.length === 0) {
    return { ok: true, mode: 'claim', batches, claimed_count: batches.length };
  }
  const maxIterations = effectiveLimit * chats.length + 1;
  let iterations = 0;
  outer: while (batches.length < effectiveLimit) {
    let progressed = false;
    for (const chat of chats) {
      while (batches.length < effectiveLimit) {
        if (iterations >= maxIterations) break outer;
        iterations += 1;
        const claimed = recordsByChat
          ? inbox.claimBatch(chat, { at: atMs, records: recordsByChat.get(chat) ?? [] })
          : inbox.claimBatch(chat, { at: atMs });
        if (!Array.isArray(claimed) || claimed.length === 0) break;
        if (recordsByChat) {
          recordsByChat.set(chat, mergeSnapshotRecords(recordsByChat.get(chat) ?? [], claimed));
        }
        const first = claimed[0];
        batches.push({
          chat_id: first.chat_id,
          batch_id: first.batch_id,
          append_of: first.append_of ?? null,
          lease_id: first.lease_id,
          lease_expires_at: first.lease_expires_at,
          records: claimed,
        });
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return { ok: true, mode: 'claim', batches, claimed_count: batches.length };
}

/**
 * ACK ids through the locked envelope; returns the envelope plus
 * `mode: 'ack'`.
 * @param {{ inbox?: any, messageIds?: string[], leaseId?: string, at?: number }} [options]
 */
export function ackInboundQueue({ inbox, messageIds, leaseId, at } = {}) {
  const normalizedIds = assertMessageIds(messageIds);
  const effectiveLeaseId = assertOptionalLeaseId(leaseId);
  const atMs = at ?? Date.now();
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
    throw argumentError('at must be a finite epoch-millisecond number.');
  }
  const envelope = ackInboundMessages({
    inbox,
    messageIds: normalizedIds,
    now: atMs,
    leaseId: effectiveLeaseId,
  });
  return { ...envelope, mode: 'ack' };
}
