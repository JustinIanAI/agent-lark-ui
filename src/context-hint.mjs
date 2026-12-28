/**
 * Deterministic inbound `context_hint` derivation (Wave 3 Slice 2, ADR-W3-012;
 * v1.1.0 S2 additive `delivery_intent`, REQ-V11-006 / ADR-V11-006).
 *
 * Pure and deterministic: no network, clock, random, model, or file I/O.
 * Never throws on malformed messages or failing stores — every failure falls
 * back to the exact default hint shape.
 */

import { isPlainObject } from './internal/utils.mjs';
import { extractMessageText, hasBotMention } from './messages.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LEADING_WHITESPACE_RE = /^\s+/;

export const DELIVERY_INTENTS = Object.freeze(['steer', 'queue']);
export const DEFAULT_DELIVERY_INTENT = 'queue';
export const STEER_TEXT_PREFIXES = Object.freeze(['/steer', '!steer', '/stop']);
const STEER_TEXT_PREFIX_RE = new RegExp(
  `^(?:${STEER_TEXT_PREFIXES.map((prefix) => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:$|\\s)`,
);

/**
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: null, delivery_intent: 'steer'|'queue'}}
 */
function defaultHint() {
  return {
    has_explicit_mention: false,
    thread_root_id: '',
    related_request_id: null,
    delivery_intent: DEFAULT_DELIVERY_INTENT,
  };
}

/**
 * Normalize any supplied delivery intent to the closed two-value contract:
 * only the exact string `'steer'` opts in; everything else is `'queue'`.
 *
 * @param {unknown} value
 * @returns {'steer'|'queue'}
 */
export function normalizeDeliveryIntent(value) {
  return value === 'steer' ? 'steer' : 'queue';
}

function normalizeThreadId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

/**
 * Normalize any supplied hint to the exact four-field contract shape.
 *
 * @param {any} hint
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: string|null, delivery_intent: 'steer'|'queue'}}
 */
export function normalizeContextHint(hint) {
  return {
    has_explicit_mention: hint?.has_explicit_mention === true,
    thread_root_id: typeof hint?.thread_root_id === 'string' ? hint.thread_root_id : '',
    related_request_id:
      typeof hint?.related_request_id === 'string' && hint.related_request_id !== '' ? hint.related_request_id : null,
    delivery_intent: normalizeDeliveryIntent(hint?.delivery_intent),
  };
}

function resolveMessageText(message, text) {
  if (typeof text === 'string') return text;
  try {
    const extracted = extractMessageText(message);
    return typeof extracted?.text === 'string' ? extracted.text : '';
  } catch {
    return '';
  }
}

function classifyDeliveryIntent({ has_explicit_mention, related_request_id, text }) {
  if (has_explicit_mention === true) return 'steer';
  if (related_request_id !== null) return 'steer';
  if (typeof text === 'string' && text !== '') {
    const leadingTrimmed = text.replace(LEADING_WHITESPACE_RE, '');
    if (!CONTROL_CHAR_RE.test(leadingTrimmed) && STEER_TEXT_PREFIX_RE.test(leadingTrimmed)) {
      return 'steer';
    }
  }
  return DEFAULT_DELIVERY_INTENT;
}

/**
 * Derive the additive inbound context hint for one Feishu message event.
 *
 * `delivery_intent` (first match wins, case-sensitive):
 *   1. explicit bot mention → `'steer'`;
 *   2. non-null `related_request_id` → `'steer'`;
 *   3. message text (after removing leading whitespace, rejected when it
 *      contains any C0/C1 control character) starts with `/steer`,
 *      `!steer`, or `/stop` followed by end-of-string or whitespace → `'steer'`;
 *   4. otherwise `'queue'`.
 *
 * @param {{message?: unknown, text?: string, store?: any}} [params]
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: string|null, delivery_intent: 'steer'|'queue'}}
 */
export function deriveContextHint({ message = undefined, text = undefined, store = undefined } = {}) {
  if (!isPlainObject(message, { allowNullPrototype: true })) return defaultHint();

  const has_explicit_mention = hasBotMention(message);
  const thread_root_id = normalizeThreadId(message.root_id);
  const parentId = normalizeThreadId(message.parent_id);
  const candidates = [];
  if (thread_root_id !== '') candidates.push(thread_root_id);
  if (parentId !== '' && !candidates.includes(parentId)) candidates.push(parentId);

  let related_request_id = null;
  if (candidates.length > 0 && store) {
    if (typeof store.findRequestIdByMessageId === 'function') {
      try {
        for (const candidate of candidates) {
          const found = store.findRequestIdByMessageId(candidate);
          if (typeof found === 'string' && found.length > 0) {
            related_request_id = found;
            break;
          }
        }
      } catch {
        related_request_id = null;
      }
    } else if (typeof store.list === 'function') {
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
  }

  const delivery_intent = classifyDeliveryIntent({
    has_explicit_mention,
    related_request_id,
    text: resolveMessageText(message, text),
  });

  return {
    has_explicit_mention,
    thread_root_id,
    related_request_id,
    delivery_intent,
  };
}

/**
 * Derive the hint from persisted inbox record fields (no store lookup):
 * stored `raw_content`/`mentions`/`text`/`root_id`/`parent_id` with
 * `related_request_id` always null. Legacy records without the new fields
 * normalize deterministically to `delivery_intent: 'queue'` unless a stored
 * rule applies.
 *
 * @param {object} record
 * @returns {{has_explicit_mention: boolean, thread_root_id: string, related_request_id: string|null, delivery_intent: 'steer'|'queue'}}
 */
export function deriveContextHintFromRecord(record) {
  if (!isPlainObject(record, { allowNullPrototype: true })) return defaultHint();
  return deriveContextHint({
    message: {
      content: typeof record.raw_content === 'string' ? record.raw_content : '',
      mentions: Array.isArray(record.mentions) ? record.mentions : [],
      message_type: typeof record.message_type === 'string' ? record.message_type : undefined,
      root_id: record.root_id,
      parent_id: record.parent_id,
    },
    text: typeof record.text === 'string' ? record.text : undefined,
    store: null,
  });
}
