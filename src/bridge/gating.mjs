/**
 * Inbound bridge event parsing, fail-closed allowlist/mention gating,
 * recall event parsing, sweep item normalization, and secret redaction.
 *
 * Leaf module within `src/bridge/` with no runtime, transport, or inbox
 * orchestration dependencies.
 */

import { sanitizeError } from '../error-redact.mjs';
import { hasBotMention } from '../messages.mjs';
import { redactSensitiveText } from '../security/redact.mjs';

const RECALL_EVENT_TYPES = new Set(['message_owner', 'group_owner', 'group_manager', 'enterprise_manager']);

/**
 * Service secrets that must never appear in an expansion failure reason or
 * bridge log output.
 *
 * @param {any} config
 * @returns {string[]}
 */
export function mergeForwardSecrets(config) {
  return [config?.webhookUrl, config?.appSecret, config?.appId].filter(
    (value) => typeof value === 'string' && value.length > 0,
  );
}

/**
 * Build consistent error-redaction and failure-reason sanitization helpers
 * bound to a bridge configuration.
 *
 * @param {any} config
 */
export function createBridgeRedactors(config) {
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
  return { logSecrets, redactError, sanitizeFailureReason };
}

/**
 * Derive deduplication keys for an inbound Feishu event.
 *
 * @param {any} data
 * @returns {string[]}
 */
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
 * @param {unknown} value
 * @returns {string}
 */
export function isoFromEpoch(value) {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return '';
}

/**
 * @param {any} record
 * @returns {string}
 */
export function recordTextForPayload(record) {
  const base = typeof record.text === 'string' ? record.text : '';
  if (record.enrichment !== 'failed') return base;
  const reason =
    typeof record.enrichment_error === 'string' && record.enrichment_error !== ''
      ? record.enrichment_error
      : 'unknown error';
  const note = `[enrichment failed: ${reason}]`;
  return base ? `${base}\n${note}` : note;
}

/**
 * @param {any} value
 */
export function normalizeBatchAppendOf(value) {
  if (!value || typeof value !== 'object') return null;
  const batchId = typeof value.batch_id === 'string' && value.batch_id !== '' ? value.batch_id : null;
  if (!batchId) return null;
  return {
    batch_id: batchId,
    message_ids: Array.isArray(value.message_ids) ? value.message_ids.map(String) : [],
    root_id: typeof value.root_id === 'string' ? value.root_id : '',
  };
}

/**
 * Normalize an `im.message.list` item to the WS-event shape the shared
 * inbound gates consume (including real `mentions`).
 *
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
 * Evaluate all fail-closed inbound security gates (sender type, message_id,
 * user allowlist, chat allowlist, group mention requirement, and local-hitl
 * inbound disablement) before deduplication, enrichment, or forwarding.
 *
 * @param {{
 *   data: any,
 *   config: any,
 *   logger: any,
 *   inboundDisabled?: boolean,
 * }} params
 * @returns {{ ok: boolean, message?: any, senderOpenId?: string, result?: Record<string, any> }}
 */
export function evaluateInboundGate({ data, config, logger, inboundDisabled = false }) {
  const message = data?.message;
  const sender = data?.sender;
  const senderType = sender?.sender_type ?? '';
  const senderOpenId = sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? '';

  if (senderType !== 'user') {
    logger?.debug?.('Ignoring non-user Feishu sender', {
      sender_type: senderType,
      message_id: message?.message_id,
    });
    return { ok: false, result: { status: 'ignored_non_user' } };
  }

  if (!message || !message.message_id) {
    logger?.warn?.('Ignoring Feishu event without a message_id');
    return { ok: false, result: { status: 'ignored_missing_message' } };
  }

  if (config.allowedOpenIds.length === 0) {
    logger?.warn?.(
      `Feishu message rejected: ALLOWED_USER_IDS is empty (fail-closed). Add this sender to .env to enable forwarding: ALLOWED_USER_IDS=${senderOpenId || '<open_id>'} (sender_open_id=${senderOpenId || '(unknown)'})`,
      {
        sender_open_id: senderOpenId,
        chat_id: message.chat_id ?? '',
        chat_type: message.chat_type ?? '',
        message_id: message.message_id,
        hint: `ALLOWED_USER_IDS=${senderOpenId}`,
      },
    );
    return { ok: false, result: { status: 'rejected_no_allowlist', senderOpenId } };
  }

  if (!senderOpenId || !config.allowedOpenIds.includes(senderOpenId)) {
    logger?.warn?.('Feishu sender is not in ALLOWED_USER_IDS; message dropped', {
      sender_open_id: senderOpenId || '(unknown)',
      chat_id: message.chat_id ?? '',
      message_id: message.message_id,
    });
    return { ok: false, result: { status: 'rejected_not_allowlisted', senderOpenId } };
  }

  if (
    Array.isArray(config.allowedChatIds) &&
    config.allowedChatIds.length > 0 &&
    !config.allowedChatIds.includes(message.chat_id ?? '')
  ) {
    logger?.warn?.('Feishu chat is not in ALLOWED_CHAT_IDS; message dropped', {
      chat_id: message.chat_id ?? '',
      message_id: message.message_id,
    });
    return { ok: false, result: { status: 'rejected_chat_not_allowlisted' } };
  }

  const chatType = message.chat_type ?? '';
  if (chatType !== 'p2p' && config.groupRequireMention && !hasBotMention(message)) {
    logger?.info?.('Group message without a bot mention ignored', {
      chat_id: message.chat_id ?? '',
      message_id: message.message_id,
    });
    return { ok: false, result: { status: 'ignored_no_mention' } };
  }

  if (inboundDisabled) {
    logger?.warn?.('Inbound message forwarding skipped: AGENT_WEBHOOK_URL is not configured in local-hitl mode', {
      message_id: message.message_id,
      chat_id: message.chat_id ?? '',
      local_hitl: true,
    });
    return { ok: false, result: { status: 'skipped_inbound_disabled', messageId: message.message_id } };
  }

  return { ok: true, message, senderOpenId };
}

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

/**
 * Parse and validate an inbound `im.message.recalled_v1` event payload.
 *
 * @param {any} data
 * @param {number} fallbackNowMs
 * @returns {{ ok: boolean, messageId?: string, recallType?: string | null, at?: number, chatId?: string | undefined, reason?: 'invalid_message_id' }}
 */
export function parseRecallEvent(data, fallbackNowMs) {
  const messageId = validRecallMessageId(data?.message_id);
  if (!messageId) {
    return { ok: false, reason: 'invalid_message_id' };
  }
  const recallType = normalizeRecallEventType(data?.recall_type);
  const at = parseRecallEventTime(data?.recall_time, fallbackNowMs);
  const chatId = typeof data?.chat_id === 'string' && data.chat_id.trim() !== '' ? data.chat_id : undefined;
  return { ok: true, messageId, recallType, at, chatId };
}
