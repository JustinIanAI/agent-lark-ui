/**
 * `orca-inbound` webhook adapter.
 *
 * Optional compatibility formatter for agents/automations whose inbound
 * webhook expects Feishu pick fields (`sender_open_id`, `chat_id`,
 * `message_id`, `root_id`, `text`) while also receiving the structured
 * `agent_hitl_v1` fields.
 */

import { normalizeContextHint } from '../context-hint.mjs';

export const WEBHOOK_FORMAT = 'orca-inbound';

/**
 * Human-readable summary line used by inbound pick summaries.
 *
 * @param {object} payload card-action payload
 * @returns {string}
 */
export function buildCardActionText(payload) {
  const protocol = payload?.protocol ?? 'agent_hitl_v1';
  const item = payload?.item_id ?? '-';
  const note = payload?.input_text ? ` | note: ${payload.input_text}` : '';
  return `[${protocol}] request_id=${payload?.request_id} item=${item} choice=${payload?.choice_id} (${payload?.choice_label})${note}`;
}

/**
 * Format a generic agent-lark-ui event payload for an Orca-style inbound
 * webhook.
 *
 * @param {object} payload
 * @param {{messageId?: string, chatId?: string, text?: string}} [context]
 * @returns {object}
 */
export function formatOrcaInboundPayload(payload, context = {}) {
  if (payload?.event_type === 'im.message.receive_v1') {
    const formatted = {
      chat_id: payload.chat_id ?? '',
      chat_type: payload.chat_type ?? '',
      message_id: payload.message_id ?? '',
      root_id: payload.root_id ?? '',
      parent_id: payload.parent_id ?? '',
      sender_open_id: payload.sender_open_id ?? '',
      message_type: payload.message_type ?? '',
      text: payload.text ?? '',
      received_at: payload.received_at ?? '',
    };
    if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
      formatted.attachments = payload.attachments;
    }
    if (Array.isArray(payload.messages)) {
      formatted.messages = payload.messages;
    }
    // Additive v1.1 fields: forward only when present so payloads lacking
    // them keep the exact v1.0 output shape.
    if (payload.append_of !== undefined) {
      formatted.append_of = payload.append_of;
    }
    if (payload.context_hint !== undefined && payload.context_hint !== null) {
      formatted.context_hint = normalizeContextHint(payload.context_hint);
    }
    return formatted;
  }

  const messageId = context.messageId ?? payload?.message_id ?? '';
  const chatId = context.chatId ?? payload?.chat_id ?? '';
  const operatorOpenId = payload?.operator_open_id ?? payload?.sender_open_id ?? '';

  return {
    ...payload,
    sender_open_id: operatorOpenId,
    chat_id: chatId,
    message_id: messageId,
    root_id: messageId,
    text: context.text ?? buildCardActionText(payload),
  };
}

export const orcaInboundAdapter = Object.freeze({
  name: WEBHOOK_FORMAT,
  format: formatOrcaInboundPayload,
});

export default orcaInboundAdapter;
