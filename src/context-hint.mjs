/**
 * Deterministic inbound `context_hint` derivation (Wave 3 Slice 2, ADR-W3-012).
 *
 * Pure and deterministic: no network, clock, random, model, or file I/O.
 * Never throws on malformed messages or failing stores — every failure falls
 * back to the exact default hint shape.
 */

import { hasBotMention } from './messages.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function defaultHint() {
  return {
    has_explicit_mention: false,
    thread_root_id: '',
    related_request_id: null,
  };
}

function normalizeThreadId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

/**
 * Normalize any supplied hint to the exact three-field contract shape.
 *
 * @param {unknown} hint
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: string|null}}
 */
export function normalizeContextHint(hint) {
  return {
    has_explicit_mention: hint?.has_explicit_mention === true,
    thread_root_id: typeof hint?.thread_root_id === 'string' ? hint.thread_root_id : '',
    related_request_id:
      typeof hint?.related_request_id === 'string' && hint.related_request_id !== ''
        ? hint.related_request_id
        : null,
  };
}

/**
 * Derive the additive inbound context hint for one Feishu message event.
 *
 * @param {{message?: unknown, store?: unknown}} [params]
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: string|null}}
 */
export function deriveContextHint({ message, store } = {}) {
  if (!isPlainObject(message)) return defaultHint();

  const has_explicit_mention = hasBotMention(message);
  const thread_root_id = normalizeThreadId(message.root_id);
  const parentId = normalizeThreadId(message.parent_id);
  const candidates = [];
  if (thread_root_id !== '') candidates.push(thread_root_id);
  if (parentId !== '' && !candidates.includes(parentId)) candidates.push(parentId);

  let related_request_id = null;
  if (
    candidates.length > 0 &&
    store &&
    typeof store.list === 'function'
  ) {
    try {
      const records = store.list();
      if (Array.isArray(records)) {
        for (const candidate of candidates) {
          const matches = [];
          for (const record of records) {
            if (!record || typeof record !== 'object') continue;
            if (typeof record.message_id !== 'string') continue;
            if (typeof record.request_id !== 'string' || record.request_id.length === 0) {
              continue;
            }
            if (record.message_id.trim() !== candidate) continue;
            matches.push(record.request_id);
          }
          if (matches.length > 0) {
            matches.sort();
            related_request_id = matches[0];
            break;
          }
        }
      }
    } catch {
      related_request_id = null;
    }
  }

  return {
    has_explicit_mention,
    thread_root_id,
    related_request_id,
  };
}

/**
 * Derive the hint from persisted inbox record fields (no store lookup):
 * stored `raw_content`/`mentions`/`root_id`/`parent_id` with
 * `related_request_id` always null.
 *
 * @param {object} record
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: null}}
 */
export function deriveContextHintFromRecord(record) {
  if (!isPlainObject(record)) return defaultHint();
  return deriveContextHint({
    message: {
      content: typeof record.raw_content === 'string' ? record.raw_content : '',
      mentions: Array.isArray(record.mentions) ? record.mentions : [],
      root_id: record.root_id,
      parent_id: record.parent_id,
    },
    store: null,
  });
}
