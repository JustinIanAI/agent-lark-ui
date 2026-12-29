/**
 * Package-internal canonical identifier regexes and type-safe predicates.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). Stateless leaf module with zero relative imports.
 */

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{6,64}$/;
export const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{3,}$/;
export const MAX_OUTBOUND_MESSAGE_ID_LENGTH = 256;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Returns true if `value` is a string matching the canonical safe identifier
 * format (1-128 chars of `[A-Za-z0-9._:-]` starting with an alphanumeric char).
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

/**
 * Returns true if `value` is a valid channel-agnostic outbound message ID:
 * non-empty trimmed string, at most 256 characters, and no C0/C1 control characters.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidOutboundMessageId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_OUTBOUND_MESSAGE_ID_LENGTH &&
    value.trim() !== '' &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * Returns true if `value` is a string matching the Feishu `open_id` format
 * (`ou_` followed by 6-64 `[A-Za-z0-9_-]` characters).
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidFeishuOpenId(value) {
  return typeof value === 'string' && FEISHU_OPEN_ID_RE.test(value);
}

/**
 * Returns true if `value` is a string matching the Feishu `chat_id` format
 * (`oc_` followed by 3+ `[A-Za-z0-9_-]` characters).
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidFeishuChatId(value) {
  return typeof value === 'string' && FEISHU_CHAT_ID_RE.test(value);
}
