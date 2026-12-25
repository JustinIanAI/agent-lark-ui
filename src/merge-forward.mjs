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
export const DEFAULT_MERGE_FORWARD_MAX_CONCURRENCY = 4;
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
 * the timer stays referenced until settlement so the deadline can always fire,
 * and is cleared on both settlement branches so settled calls never hold the
 * event loop open.
 */
function withDeadline(promise, ms, onTimeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      const error = new Error(`im.message.get timed out after ${ms}ms`);
      error.code = 'MERGE_FORWARD_TIMEOUT';
      reject(error);
    }, ms);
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
 * @param {number} [params.maxConcurrency] max concurrent nested container fetches per depth level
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
  maxConcurrency = DEFAULT_MERGE_FORWARD_MAX_CONCURRENCY,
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

  const rootItems = (extractItems(response) ?? [])
    .map(normalizeMessageItem)
    .filter(Boolean);
  if (rootItems.length === 0) {
    return { ok: false, text: fallbackText('no expandable children'), messageIds: [] };
  }

  // Build the upper_message_id tree FIRST on the UNSORTED array so a parent
  // that appears after its children in create_time still owns them; each
  // parent's children are sorted chronologically only at traversal time.
  // Pass 1 over the UNSORTED array: index every item. Parent-child edges are
  // read off upper_message_id, so a parent that appears AFTER its children
  // in create_time still owns them (the sort happens later, per parent).
  const byId = new Map();
  for (const item of rootItems) byId.set(item.message_id, item);

  // Pass 2: attach children to their parent. The root container's direct
  // children, self-parented items and items whose parent is absent from the
  // response hang off the root (depth 1) so nothing is silently dropped.
  const childrenOf = new Map();
  for (const item of rootItems) {
    if (item.message_id === rootId) continue; // root is never its own child
    const parentId =
      item.upper_message_id && byId.has(item.upper_message_id) && item.upper_message_id !== item.message_id
        ? item.upper_message_id
        : rootId;
    const siblings = childrenOf.get(parentId) ?? [];
    siblings.push(item);
    childrenOf.set(parentId, siblings);
  }

  const leaves = [];
  // Containers already fetched (claimed before starting each request) so a
  // cyclic or repeated API response can never trigger duplicate calls.
  const fetched = new Set([rootId]);
  // Leaf messages discovered (containers never count): drives the honest
  // "shown/total" header and truncation footer.
  let totalDiscovered = 0;

  const concurrencyLimit = Number.isFinite(maxConcurrency)
    ? Math.max(1, Math.floor(maxConcurrency))
    : DEFAULT_MERGE_FORWARD_MAX_CONCURRENCY;
  let budgetTimedOut = false;
  let budgetExpired = false;
  const isExpired = () => budgetTimedOut || budgetExpired || Date.now() - startedAt >= timeoutMs;

  const mergeChildResponse = (nodeId, childResponse) => {
    if (!isApiSuccess(childResponse)) return;
    for (const item of (extractItems(childResponse) ?? [])
      .map(normalizeMessageItem)
      .filter(Boolean)) {
      if (byId.has(item.message_id)) continue;
      byId.set(item.message_id, item);
      const parentId = item.upper_message_id || nodeId;
      const siblings = childrenOf.get(parentId) ?? [];
      siblings.push(item);
      childrenOf.set(parentId, siblings);
    }
  };

  // Phase 1: Breadth-first level-by-level prefetch for missing nested
  // merge_forward containers (depths 1 .. maxDepth - 1) using a bounded-
  // concurrency worker pool under the shared timeoutMs deadline.
  let currentLevel = [{ id: rootId, ancestors: new Set([rootId]) }];
  for (let depth = 1; depth < maxDepth; depth += 1) {
    if (currentLevel.length === 0 || isExpired()) break;

    const nextLevel = [];
    const toFetch = [];
    for (const parent of currentLevel) {
      const children = sortByCreateTime(childrenOf.get(parent.id) ?? []);
      for (const child of children) {
        if (parent.ancestors.has(child.message_id)) continue; // cycle guard
        if (child.message_type !== 'merge_forward') continue;

        const childAncestors = new Set(parent.ancestors);
        childAncestors.add(child.message_id);
        nextLevel.push({ id: child.message_id, ancestors: childAncestors });

        if (
          (childrenOf.get(child.message_id) ?? []).length === 0 &&
          !fetched.has(child.message_id)
        ) {
          fetched.add(child.message_id);
          toFetch.push(child.message_id);
        }
      }
    }

    if (toFetch.length > 0 && !isExpired()) {
      let nextIndex = 0;
      const workerCount = Math.min(concurrencyLimit, toFetch.length);
      const worker = async () => {
        while (nextIndex < toFetch.length) {
          if (isExpired()) break;
          const nodeId = toFetch[nextIndex];
          nextIndex += 1;
          let childResponse;
          try {
            childResponse = await withDeadline(
              Promise.resolve(getMessage(nodeId)),
              remainingMs(),
              () => {
                budgetTimedOut = true;
              },
            );
          } catch (error) {
            if (error?.code === 'MERGE_FORWARD_TIMEOUT') {
              budgetExpired = true;
              break;
            }
            continue; // a failing nested container is skipped, never fatal
          }
          mergeChildResponse(nodeId, childResponse);
        }
      };
      await Promise.all(Array.from({ length: workerCount }, worker));
    }

    currentLevel = nextLevel;
  }

  // Phase 2: Synchronous chronological pre-order DFS. Visiting a node emits
  // its children in time order; a container child is expanded (its whole
  // subtree emitted) IMMEDIATELY, before the next sibling — so visiting
  // [A, ContainerB, C] yields [A, B1, C], never [A, C, B1]. Depth is real,
  // maxDepth is enforced on every path, and totalDiscovered stays honest.
  const truncated = { value: false }; // set when a leaf is dropped by the cap
  const visit = (nodeId, depth, ancestors) => {
    const children = sortByCreateTime(childrenOf.get(nodeId) ?? []);
    for (const child of children) {
      if (ancestors.has(child.message_id)) continue; // cycle guard
      const childDepth = depth + 1;
      if (childDepth > maxDepth) {
        if (child.message_type !== 'merge_forward') {
          totalDiscovered += 1; // beyond the depth bound; leaf, counted not shown
        }
        continue; // never expand children beyond maxDepth, on any path
      }
      if (child.message_type === 'merge_forward') {
        // Containers never count toward maxMessages/counters; expand the
        // subtree immediately, before the next sibling. When the cap is
        // already full, still walk the subtree so its leaves are counted
        // and the truncation footer stays honest.
        const childAncestors = new Set(ancestors);
        childAncestors.add(child.message_id);
        visit(child.message_id, childDepth, childAncestors);
        continue;
      }
      totalDiscovered += 1;
      if (leaves.length < maxMessages) {
        leaves.push({ message: child, depth: childDepth });
      } else {
        truncated.value = true; // a leaf was dropped by the cap
      }
    }
  };

  visit(rootId, 0, new Set([rootId]));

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
      truncated: truncated.value,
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

function buildTranscript(leaves, { maxItemChars, maxTotalChars, maxMessages, total = leaves.length, truncated = false }) {
  const shown = Math.min(leaves.length, maxMessages);
  // The truncation footer is shown whenever leaves were actually dropped —
  // by the message cap (truncated) or by the total budget (shown < total).
  const footerShown = truncated || shown < total;
  const header = footerShown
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

  // Strict final bound: the delivered string never exceeds maxTotalChars,
  // on every branch, even when the budget cannot hold the footer itself
  // (budgets 1..5: no footer is appended, the safe prefix alone ships).
  let text = parts.join('\n');
  if (text.length > maxTotalChars) {
    const body = safeSlice(text, Math.max(0, maxTotalChars - TRUNCATION_FOOTER.length));
    text = body.length + TRUNCATION_FOOTER.length <= maxTotalChars
      ? `${body}${TRUNCATION_FOOTER}`
      : body;
  } else if (footerShown) {
    const footer = `\n…（已截断：共 ${total} 条，仅展示前 ${shown} 条）`;
    if (text.length + footer.length <= maxTotalChars) {
      text = `${text}${footer}`;
    } else {
      const body = safeSlice(text, Math.max(0, maxTotalChars - TRUNCATION_FOOTER.length));
      text = body.length + TRUNCATION_FOOTER.length <= maxTotalChars
        ? `${body}${TRUNCATION_FOOTER}`
        : body;
    }
  }
  return text;
}
