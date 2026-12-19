/**
 * UX-003: inbound Feishu `merge_forward` auto-expansion.
 *
 * A merge_forward ("合并转发") message is a container. Feishu `im.message.get`
 * returns a FLAT items array containing the root container plus ALL of its
 * descendants; each descendant carries `upper_message_id` pointing at its
 * direct parent, and items use the message.get field contract:
 * `msg_type`, `body.content`, `sender.id` / `sender_type`, `create_time`.
 * This module normalizes that shape, rebuilds the tree via `upper_message_id`,
 * and renders a clean chronological transcript for downstream Agent
 * consumption.
 *
 * Safety posture:
 *   - expansion is driven ONLY by the caller after every inbound security
 *     gate (sender/chat allowlists, mention filter, dedup) has passed;
 *   - hard bounds: maxDepth (default 3), maxMessages (default 50),
 *     maxItemChars (default 2000), maxTotalChars (default 12000);
 *     the FINAL output string — footers included — never exceeds
 *     maxTotalChars (UTF-16-surrogate-safe);
 *   - an ancestor-path visited guard terminates cyclic references;
 *   - every im.message.get call (root and nested) shares one finite total
 *     deadline with proper timer cleanup, so a hung API call fails
 *     gracefully instead of blocking delivery forever;
 *   - non-zero Feishu API codes are errors; failure reasons are
 *     secret-redacted and surrogate-safely truncated;
 *   - raw NUL/C0/C1 control characters are scrubbed (\n and \t preserved);
 *   - any API failure, timeout or empty result fails gracefully: the
 *     bridge still forwards a clear fallback string instead of crashing.
 */

import { extractMessageText } from './messages.mjs';

export const DEFAULT_MERGE_FORWARD_MAX_DEPTH = 3;
export const DEFAULT_MERGE_FORWARD_MAX_MESSAGES = 50;
export const DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS = 2000;
export const DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS = 12_000;
export const DEFAULT_MERGE_FORWARD_TIMEOUT_MS = 10_000;
export const MERGE_FORWARD_HEADER_PREFIX = '[合并转发聊天记录';
export const MERGE_FORWARD_FALLBACK_PREFIX = '[merge_forward: 展开失败 — ';
const TRUNCATION_FOOTER = '…[已截断]';
const MAX_REASON_CHARS = 120;

/** Scrub raw NUL/C0/C1 control characters; keep \n and \t. */
export function sanitizeControlChars(value) {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
}

/** Truncate on a UTF-16 code-unit boundary without splitting surrogate pairs. */
export function safeSlice(value, maxChars) {
  if (typeof value !== 'string' || value.length <= maxChars) return value;
  let end = maxChars;
  while (end > 0 && /[\uD800-\uDBFF]$/.test(value.slice(end - 1, end))) end -= 1;
  return value.slice(0, end);
}

/**
 * Clean an API failure reason for the fallback string: redact configured
 * secrets first, scrub control characters, collapse whitespace, then
 * surrogate-safely truncate.
 *
 * @param {unknown} error
 * @param {(text: string) => string} [redact]
 */
export function safeReason(error, redact) {
  let raw = String(error?.message ?? error ?? 'unknown error');
  if (typeof redact === 'function') {
    try {
      raw = redact(raw);
    } catch {
      // A failing redactor must never block the fallback path.
    }
  }
  const cleaned = sanitizeControlChars(raw).replace(/\s+/g, ' ').trim();
  return safeSlice(cleaned, MAX_REASON_CHARS) || 'unknown error';
}

/**
 * Normalize one real `im.message.get` item (msg_type / body.content /
 * sender.id / upper_message_id) into the internal message shape. Legacy
 * event-shaped fields (message_type / content / sender.sender_id) are
 * still tolerated so older payloads keep working.
 *
 * @param {unknown} raw
 * @returns {object|null}
 */
export function normalizeMessageItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.message_id ?? '');
  if (!id) return null;
  const msgType = String(raw.msg_type ?? raw.message_type ?? '');
  const content =
    raw.body && typeof raw.body === 'object'
      ? raw.body.content
      : raw.content;
  const sender =
    raw.sender && typeof raw.sender === 'object'
      ? {
          open_id:
            senderIdOf(raw.sender) ??
            raw.sender.sender_id?.open_id ??
            raw.sender.sender_id?.user_id ??
            '',
          sender_type:
            raw.sender_type ?? raw.sender?.sender_type ?? '',
        }
      : raw.sender;
  return {
    message_id: id,
    message_type: msgType,
    content: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
    sender,
    upper_message_id:
      raw.upper_message_id === undefined || raw.upper_message_id === null || raw.upper_message_id === ''
        ? raw.parent_id ?? null
        : String(raw.upper_message_id),
    create_time: raw.create_time ?? 0,
  };
}

function senderIdOf(sender) {
  // Real im.message.get shape: sender.id; legacy event shape: sender.sender_id.
  return sender.id ?? sender.sender_id?.open_id ?? sender.sender_id?.user_id ?? '';
}

/** Feishu API success: code 0, or a shape without a code at all. */
export function isApiSuccess(response) {
  if (!response || typeof response !== 'object') return false;
  const code = response.code;
  if (code === undefined || code === null) return true;
  return code === 0;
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
 * Run a promise under a hard wall-clock deadline with proper timer cleanup.
 * A hung im.message.get rejects after `ms` instead of blocking forever;
 * the timer is unref'd so it can never keep the process alive.
 */
function withDeadline(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`im.message.get timed out after ${ms}ms`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Expand one merge_forward message into a chronological transcript.
 *
 * @param {object} params
 * @param {object} params.message Feishu event.message (message_type merge_forward)
 * @param {(messageId: string, options?: object) => Promise<unknown>} params.getMessage
 *   Feishu `im.message.get` wrapper; must reject/throw on API failure.
 * @param {number} [params.maxDepth]
 * @param {number} [params.maxMessages]
 * @param {number} [params.maxItemChars]
 * @param {number} [params.maxTotalChars]
 * @param {number} [params.timeoutMs] total deadline shared by all API calls
 * @param {(text: string) => string} [params.redact] secret scrubber for failure reasons
 * @returns {Promise<{ok: boolean, text: string, messageIds: string[]}>}
 */
export async function expandMergeForward({
  message,
  getMessage,
  maxDepth = DEFAULT_MERGE_FORWARD_MAX_DEPTH,
  maxMessages = DEFAULT_MERGE_FORWARD_MAX_MESSAGES,
  maxItemChars = DEFAULT_MERGE_FORWARD_MAX_ITEM_CHARS,
  maxTotalChars = DEFAULT_MERGE_FORWARD_MAX_TOTAL_CHARS,
  timeoutMs = DEFAULT_MERGE_FORWARD_TIMEOUT_MS,
  redact,
}) {
  const rootId = String(message?.message_id ?? '');
  if (typeof getMessage !== 'function') {
    return { ok: false, text: fallbackText('im.message.get is not configured'), messageIds: [] };
  }

  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));

  let response;
  try {
    response = await withDeadline(Promise.resolve(getMessage(rootId)), remainingMs());
  } catch (error) {
    return { ok: false, text: fallbackText(safeReason(error, redact)), messageIds: [] };
  }
  if (!isApiSuccess(response)) {
    const code = response?.code;
    return {
      ok: false,
      text: fallbackText(
        code === undefined || code === null ? 'unknown error' : `Feishu API error code ${code}`,
      ),
      messageIds: [],
    };
  }

  const rootItems = sortByCreateTime(
    (extractItems(response) ?? []).map(normalizeMessageItem).filter(Boolean),
  );
  if (rootItems.length === 0) {
    return { ok: false, text: fallbackText('no expandable children'), messageIds: [] };
  }

  // id -> normalized item; parent id -> child items (upper_message_id tree).
  const byId = new Map();
  const childrenOf = new Map();
  for (const item of rootItems) {
    byId.set(item.message_id, item);
    if (!item.upper_message_id || item.upper_message_id === rootId || item.upper_message_id === item.message_id) {
      const siblings = childrenOf.get(rootId) ?? [];
      siblings.push(item);
      childrenOf.set(rootId, siblings);
      continue;
    }
    if (!byId.has(item.upper_message_id) && !childrenOf.has(item.upper_message_id)) {
      // Parent not (yet) present: attach to root as a depth-1 fallback so
      // orphans are never silently dropped.
      const siblings = childrenOf.get(rootId) ?? [];
      siblings.push(item);
      childrenOf.set(rootId, siblings);
      continue;
    }
    const siblings = childrenOf.get(item.upper_message_id) ?? [];
    siblings.push(item);
    childrenOf.set(item.upper_message_id, siblings);
  }

  const leaves = [];
  // Containers whose subtree was NOT returned by the root call and still
  // needs one im.message.get hop. Claimed (visited) at expansion time.
  const fetchQueue = [];
  const enqueued = new Set();
  const fetched = new Set([rootId]);
  // Ancestor chain guard: terminates upper_message_id cycles.
  let totalDiscovered = 0;

  // Iterative DFS from the root carrying the real depth (root = 0).
  const stack = [{ id: rootId, depth: 0, ancestors: new Set([rootId]) }];
  while (stack.length > 0) {
    const node = stack.pop();
    const children = sortByCreateTime(childrenOf.get(node.id) ?? []);
    for (const child of children) {
      if (node.ancestors.has(child.message_id)) continue; // cycle guard
      const depth = node.depth + 1;
      if (depth > maxDepth) {
        totalDiscovered += 1; // beyond the depth bound; counted, not shown
        continue;
      }
      totalDiscovered += 1;
      if (child.message_type === 'merge_forward') {
        const grandchildren = childrenOf.get(child.message_id) ?? [];
        if (grandchildren.length > 0) {
          // The flat response already carries this subtree: descend without
          // any extra API call.
          const ancestors = new Set(node.ancestors);
          ancestors.add(child.message_id);
          stack.push({ id: child.message_id, depth, ancestors });
          continue;
        }
        // Subtree missing from the response: fetch it, but only while the
        // children would still be within the depth bound.
        if (depth < maxDepth && !enqueued.has(child.message_id)) {
          enqueued.add(child.message_id);
          fetchQueue.push({ id: child.message_id, depth });
        }
        continue;
      }
      if (leaves.length < maxMessages) {
        leaves.push({ message: child, depth });
      }
    }
    if (leaves.length >= maxMessages && fetchQueue.length === 0) break;
  }

  // Expand containers whose subtree the API did not return. Mark visited at
  // expansion time (never at enqueue time) so depth 2+ keeps expanding.
  while (fetchQueue.length > 0 && leaves.length < maxMessages) {
    const task = fetchQueue.shift();
    if (fetched.has(task.id)) continue;
    fetched.add(task.id);
    let childResponse;
    try {
      childResponse = await withDeadline(
        Promise.resolve(getMessage(task.id)),
        remainingMs(),
      );
    } catch {
      continue; // a failing nested container is skipped, never fatal
    }
    if (!isApiSuccess(childResponse)) continue;
    const childItems = sortByCreateTime(
      (extractItems(childResponse) ?? []).map(normalizeMessageItem).filter(Boolean),
    );
    for (const item of childItems) {
      if (byId.has(item.message_id)) continue;
      byId.set(item.message_id, item);
      const parentId = item.upper_message_id || task.id;
      const siblings = childrenOf.get(parentId) ?? [];
      siblings.push(item);
      childrenOf.set(parentId, siblings);
      totalDiscovered += 1;
      if (item.message_type !== 'merge_forward' && leaves.length < maxMessages) {
        leaves.push({ message: item, depth: task.depth + 1 });
      }
    }
  }

  if (leaves.length === 0) {
    return { ok: false, text: fallbackText('no expandable children'), messageIds: [] };
  }

  return {
    ok: true,
    text: buildTranscript(leaves, {
      maxItemChars,
      maxTotalChars,
      maxMessages,
      total: totalDiscovered,
    }),
    messageIds: leaves.map((l) => l.message.message_id),
  };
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
  const openId =
    sender?.open_id ?? sender?.id ?? sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? '';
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
    parts.push(`${label}: ${body}`);
  }

  let text = parts.join('\n');
  if (shown < total) {
    text = `${text}\n…（已截断：共 ${total} 条，仅展示前 ${shown} 条）`;
  }
  // Strict final bound: the truncation footer itself counts against the
  // budget, on every branch, so the delivered string never exceeds it.
  if (text.length > maxTotalChars) {
    text = `${safeSlice(text, maxTotalChars - TRUNCATION_FOOTER.length)}${TRUNCATION_FOOTER}`;
  }
  return text;
}
