/**
 * Package-internal shared inbound ID and recall validation helpers.
 *
 * Not part of the public API surface (do not re-export from `src/index.mjs`
 * or `package.json`). Stateless leaf module with zero relative imports.
 */

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const MAX_MESSAGE_ID_LENGTH = 256;
export const MAX_LEASE_ID_LENGTH = 128;

/**
 * Returns true if `value` is a non-blank message ID of 1..256 characters
 * without C0/C1 control characters.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function validateMessageId(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_MESSAGE_ID_LENGTH &&
    value.trim() !== '' &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * Returns true if `value` is a non-blank lease ID of 1..128 characters
 * without C0/C1 control characters.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function validateLeaseId(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_LEASE_ID_LENGTH &&
    value.trim() !== '' &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * Returns true if an inbox record has been recalled (either via `state` or a
 * non-nullish `recalled_at` timestamp).
 *
 * @param {any} entry
 * @returns {boolean}
 */
export function isRecalledRecord(entry) {
  return entry?.state === 'recalled' || (entry?.recalled_at !== undefined && entry?.recalled_at !== null);
}
