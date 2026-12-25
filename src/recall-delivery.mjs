/**
 * Pure outbound message recall delivery (`im.message.delete`).
 *
 * Separated from `src/recall.mjs` so channel adapters (`src/channels/feishu.mjs`)
 * can invoke `recallOutboundMessage` without importing CLI argument parsing,
 * config loading, or direct `src/sdk.mjs` client creation.
 */

import { sanitizeError } from './error-redact.mjs';
import { oneLine } from './internal/utils.mjs';
import { normalizeSecrets, scrubConfiguredSecrets } from './secret-scrub.mjs';

export const MAX_MESSAGE_ID_LENGTH = 256;
export const MAX_MESSAGE_LENGTH = 300;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const FEISHU_API_ERROR_CODE = 'FEISHU_API_ERROR';
export const INVALID_MESSAGE_ID_CODE = 'INVALID_MESSAGE_ID';
export const INVALID_MESSAGE_ID_MESSAGE =
  'message_id must be a non-empty string of at most 256 characters without control characters.';

/**
 * Validate an outbound message id: non-empty string (trimmed non-empty),
 * at most 256 characters, no C0/C1 control characters. No `om_` regex: docs
 * use `om_...` as a convention and non-Feishu fixtures are allowed.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function validateOutboundMessageId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MESSAGE_ID_LENGTH &&
    value.trim() !== '' &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * Sanitize an arbitrary recall error into a bounded single line with
 * configured secrets and auth headers scrubbed.
 *
 * @param {unknown} error
 * @param {string[]} secrets
 * @returns {string}
 */
export function sanitizedRecallErrorMessage(error, secrets) {
  let raw = '';
  if (error && typeof error === 'object') {
    try {
      raw = sanitizeError(error, { secrets }).message ?? '';
    } catch {
      raw = '';
    }
    if (!raw) {
      try {
        const errorObj = /** @type {{ message?: unknown }} */ (error);
        raw = typeof errorObj.message === 'string' ? errorObj.message : '';
      } catch {
        raw = '';
      }
    }
  } else if (error !== undefined && error !== null) {
    raw = String(error);
  }
  const scrubbed = scrubConfiguredSecrets(raw, secrets);
  return oneLine(scrubbed, MAX_MESSAGE_LENGTH, { collapseWhitespace: true }) || 'Unknown error';
}

function safeResponseCode(response) {
  if (!response || typeof response !== 'object') return undefined;
  const code = response.code;
  return typeof code === 'number' && Number.isFinite(code) ? code : undefined;
}

/**
 * Recall one outbound bot message via `client.im.message.delete`.
 *
 * Never throws: missing/invalid input, missing SDK API, Feishu rejections and
 * thrown errors all return a flat sanitized result without any nested `error`
 * object or secret echo.
 *
 * @param {object} [options]
 * @param {object} [options.client] Feishu SDK client (or compatible mock)
 * @param {string} [options.messageId] message id to recall
 * @param {string[]} [options.secrets] configured secret values to scrub
 * @returns {Promise<{ok: true, message_id: string} | {ok: false, code: string, message: string}>}
 */
export async function recallOutboundMessage({ client = undefined, messageId = undefined, secrets = [] } = {}) {
  if (!validateOutboundMessageId(messageId)) {
    return { ok: false, code: INVALID_MESSAGE_ID_CODE, message: INVALID_MESSAGE_ID_MESSAGE };
  }
  const secretList = normalizeSecrets(secrets);
  const api = client && client.im && client.im.message ? client.im.message : null;
  if (!api || typeof api.delete !== 'function') {
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: 'Feishu API rejected the recall: im.message.delete is unavailable.',
    };
  }

  let response;
  try {
    response = await api.delete({ path: { message_id: messageId } });
  } catch (error) {
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: oneLine(
        `Feishu recall request failed: ${sanitizedRecallErrorMessage(error, secretList)}`,
        MAX_MESSAGE_LENGTH,
        { collapseWhitespace: true },
      ),
    };
  }

  const code = safeResponseCode(response);
  if (code !== undefined && code !== 0) {
    const rawMessage = response && typeof response === 'object' && typeof response.msg === 'string' ? response.msg : '';
    // Scrub configured secrets and Authorization/Bearer before any
    // truncation so a credential crossing the length boundary cannot leak as
    // a prefix, matching the thrown-error path and repo redaction rules.
    const sanitized = sanitizeError({ name: 'Error', message: rawMessage }, { secrets: secretList }).message ?? '';
    const detail = oneLine(scrubConfiguredSecrets(sanitized, secretList), 200, { collapseWhitespace: true });
    return {
      ok: false,
      code: FEISHU_API_ERROR_CODE,
      message: oneLine(`Feishu API rejected the recall: code=${code} msg=${detail}`, MAX_MESSAGE_LENGTH, {
        collapseWhitespace: true,
      }),
    };
  }

  return { ok: true, message_id: messageId };
}
