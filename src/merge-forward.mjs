/**
 * UX-003: inbound Feishu `merge_forward` auto-expansion.
 *
 * A merge_forward ("合并转发") message is a container: Feishu delivers the
 * root message plus its child messages through `im.message.get` as a flat
 * `data.items` array (parent first, then children, ordered by create_time).
 * This module walks that tree into a clean chronological transcript for
 * downstream Agent consumption.
 *
 * Safety posture:
 *   - expansion is driven ONLY by the caller after every inbound security
 *     gate (sender/chat allowlists, mention filter, dedup) has passed;
 *   - hard bounds: maxDepth (default 3), maxMessages (default 50),
 *     maxItemChars (default 2000), maxTotalChars (default 12000);
 *   - a visited set of message_ids guards cyclic references;
 *   - raw NUL/C0/C1 control characters are scrubbed (\n and \t preserved);
 *   - truncation is UTF-16-surrogate-safe and always carries an explicit
 *     footer;
 *   - any API failure, timeout or empty result fails gracefully: the
 *     bridge still forwards a clear fallback string instead of crashing.
 */

import { extractMessageText } from './messages.mjs';

export const DEFAULT_MERGE_FORWARD_MAX_DEPTH = 3;
export const DEFAULT_MERGE_FORWARD_MAX_MESSAGES = 50;
export const DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS = 2000;
export const DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS = 12_000;
export const MERGE_FORWARD_HEADER_PREFIX = '[合并转发聊天记录';
export const MERGE_FORWARD_FALLBACK_PREFIX = '[merge_forward: 展开失败 — ';

/** Scrub raw NUL/C0/C1 control characters; keep \n and \t. */
export function sanitizeControlChars(value) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
}

/** Truncate on a UTF-16 code-unit boundary without splitting surrogate pairs. */
function safeSlice(value, maxChars) {
  if (typeof value !== 'string' || value.length <= maxChars) return value;
  let end = maxChars;
  while (end > 0 && /[\uD800-\uDBFF]$/.test(value.slice(end - 1, end))) end -= 1;
  return value.slice(0, end);
}

function safeReason(error) {
  const raw = String(error?.message ?? error ?? 'unknown error');
  return sanitizeControlChars(raw)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'unknown error';
}

function childTypeLabel(messageType) {
  switch (messageType) {
    case 'image':
      return '[image]';
    case 'file':
      return '[file]';
    case 'interactive':
    case 'share_card':
      return '[card]';
    case 'audio':
      return '[audio]';
    case 'media':
      return '[media]';
    case 'sticker':
      return '[sticker]';
    default:
      return null;
  }
}

function senderLabel(sender) {
  const openId = sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? '';
  return openId || '(unknown sender)';
}

function entryLabel({ message, index, depth }) {
  const sender = senderLabel(message?.sender);
  if (depth > 0) {
    return `[${index}] (depth ${depth}) ${sender} (${message?.message_type ?? 'unknown'})`;
  }
  return `[${index}] ${sender} (${message?.message_type ?? 'unknown'})`;
}

/**
 * Expand one merge_forward message into a chronological transcript.
 *
 * @param {object} params
 * @param {object} params.message Feishu event.message (message_type merge_forward)
 * @param {(messageId: string) => Promise<unknown>} params.getMessage
 *   Feishu `im.message.get` wrapper; must reject/throw on API failure.
 * @param {number} [params.maxDepth]
 * @param {number} [params.maxMessages]
 * @param {number} [params.maxItemChars]
 * @param {number} [params.maxTotalChars]
 * @returns {Promise<{ok: boolean, text: string, messageIds: string[]}>}
 */
export async function expandMergeForward({
  message,
  getMessage,
  maxDepth = DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  maxMessages = DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  maxItemChars = DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  maxTotalChars = DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
}) {
  const rootId = message?.message_id ?? '';
  if (typeof getMessage !== 'function') {
    return { ok: false, text: fallbackText('im.message.get is not configured'), messageIds: [] };
  }

  let response;
  try {
    response = await getMessage(rootId);
  } catch (error) {
    return { ok: false, text: fallbackText(safeReason(error)), messageIds: [] };
  }

  const items = extractItems(response);
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, text: fallbackText('no expandable children'), messageIds: [] };
  }

  const visited = new Set([rootId]);
  const leaves = [];
  // Queue of merge_forward containers awaiting expansion; depth counts how
  // many im.message.get hops already happened below the root message.
  const queue = [];
  // Total leaf messages discovered before maxMessages capping, so the
  // header can honestly report "shown/total".
  let totalDiscovered = 0;

  // Walk children chronologically; a child that is itself a merge_forward
  // container gets expanded one level deeper (bounded by maxDepth).
  for (const item of sortByCreateTime(items)) {
    if (item?.message_id === rootId || visited.has(item?.message_id)) continue;
    if (item?.message_type === 'merge_forward') {
      // Containers are queued and claimed (marked visited) by the expansion
      // loop below; marking them here would make that loop skip them as
      // "cycles" and nesting would never expand.
      queue.push({ messageId: item.message_id, depth: 1 });
      continue; // containers contribute their leaves, not a placeholder line
    }
    visited.add(item?.message_id ?? '');
    totalDiscovered += 1;
    if (leaves.length < maxMessages) {
      leaves.push({ message: item, depth: 0 });
    }
  }

  while (queue.length > 0 && leaves.length < maxMessages) {
    const task = queue.shift();
    if (visited.has(task.messageId)) continue; // cycle guard
    visited.add(task.messageId);
    if (task.depth > maxDepth) continue; // depth bound reached
    let childResponse;
    try {
      childResponse = await getMessage(task.messageId);
    } catch {
      continue; // a failing nested container is skipped, never fatal
    }
    const children = extractItems(childResponse);
    if (!Array.isArray(children)) continue;
    for (const child of sortByCreateTime(children)) {
      if (!child?.message_id || visited.has(child.message_id)) continue;
      visited.add(child.message_id);
      if (child.message_type === 'merge_forward') {
        queue.push({ messageId: child.message_id, depth: task.depth + 1 });
        continue;
      }
      if (leaves.length >= maxMessages) {
        totalDiscovered += 1;
        continue; // cap reached; keep counting for an honest header
      }
      leaves.push({ message: child, depth: task.depth });
      totalDiscovered += 1;
    }
  }

  if (leaves.length === 0) {
    return { ok: false, text: fallbackText('no expandable children'), messageIds: [] };
  }

  return {
    ok: true,
    text: buildTranscript(leaves, { maxItemChars, maxTotalChars, maxMessages, total: totalDiscovered }),
    messageIds: leaves.map((l) => l.message.message_id),
  };
}

/** Clean Feishu im.message.get response: data.items, data.messages, or items. */
function extractItems(response) {
  if (!response || typeof response !== 'object') return null;
  const data = response.data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.messages)) return data.messages;
  }
  if (Array.isArray(response.items)) return response.items;
  return null;
}

function sortByCreateTime(items) {
  return [...items].sort((a, b) => {
    const ta = Number(a?.create_time ?? 0);
    const tb = Number(b?.create_time ?? 0);
    if (ta !== tb) return ta - tb;
    return String(a?.message_id ?? '').localeCompare(String(b?.message_id ?? ''));
  });
}

function fallbackText(reason) {
  return `${MERGE_FORWARD_FALLBACK_PREFIX}${reason || 'unknown error'}]`;
}

/**
 * Render the expanded transcript: header + chronological quoted entries.
 *
 * @param {Array<{message: object, depth: number}>} leaves
 * @param {object} [options]
 */
export function formatMergeForwardTranscript(leaves, options = {}) {
  const {
    maxItemChars = DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
    maxTotalChars = DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
    maxMessages = DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  } = options;
  return buildTranscript(leaves, { maxItemChars, maxTotalChars, maxMessages });
}

function buildTranscript(leaves, { maxItemChars, maxTotalChars, maxMessages, total = leaves.length }) {
  const shown = Math.min(leaves.length, maxMessages);
  const header = shown < total
    ? `${MERGE_FORWARD_HEADER_PREFIX} · ${shown}/${total} 条]`
    : `${MERGE_FORWARD_HEADER_PREFIX} · ${shown} 条]`;

  const parts = [header];
  let used = header.length;
  for (let index = 0; index < shown; index += 1) {
    const { message, depth } = leaves[index];
    const label = entryLabel({ message, index: index + 1, depth });
    let body;
    const placeholder = childTypeLabel(message?.message_type);
    if (placeholder) {
      body = placeholder;
    } else {
      const extracted = extractMessageText(message);
      body = sanitizeControlChars(extracted.text || '') || `[${message?.message_type ?? 'unknown'} message]`;
    }
    if (body.length > maxItemChars) {
      body = `${safeSlice(body, maxItemChars)}…[已截断]`;
    }
    const entry = `${label}: ${body}`;
    parts.push(entry);
    used += entry.length + 1;
  }

  let text = parts.join('\n');
  if (shown < total) {
    text = `${text}\n…（已截断：共 ${total} 条，仅展示前 ${shown} 条）`;
  } else if (used > maxTotalChars) {
    text = safeSlice(text, maxTotalChars);
    if (!text.endsWith('…[已截断]')) text = `${text}…[已截断]`;
  }
  return text;
}
