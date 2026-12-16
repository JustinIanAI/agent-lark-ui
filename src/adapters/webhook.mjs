/**
 * Pluggable outbound webhook forwarding.
 *
 * The default `generic` adapter posts the clean structured `agent_hitl_v1`
 * JSON payload as-is. The optional `orca-inbound` adapter augments it with
 * Feishu Inbound pick fields (`sender_open_id`, `chat_id`, `message_id`,
 * `root_id`, `text`).
 *
 * Secrets: the full webhook URL is never logged or included in error messages;
 * token-like path segments and query values are scrubbed from echoed bodies.
 */

import { formatOrcaInboundPayload } from './orca-inbound.mjs';

export const WEBHOOK_TIMEOUT_MS = 15_000;
export const WEBHOOK_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_WEBHOOK_MAX_RETRIES = 2;
export const MAX_WEBHOOK_MAX_RETRIES = 5;
export const WEBHOOK_FORMATS = Object.freeze(['generic', 'orca-inbound']);
const MAX_ERROR_BODY = 300;
const MAX_RETRY_DELAY_MS = 8_000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeMaxRetries(value) {
  if (value === undefined || value === null) return DEFAULT_WEBHOOK_MAX_RETRIES;
  if (!Number.isInteger(value) || value < 0 || value > MAX_WEBHOOK_MAX_RETRIES) {
    throw new WebhookError(
      `maxRetries must be an integer between 0 and ${MAX_WEBHOOK_MAX_RETRIES}.`,
    );
  }
  return value;
}

function normalizeRetryDelayMs(value) {
  if (value === undefined || value === null) return WEBHOOK_RETRY_BASE_DELAY_MS;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new WebhookError('retryDelayMs must be a non-negative finite number.');
  }
  return value;
}

function retryDelayMsFor(baseDelayMs, attempt) {
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
}

/** Transient webhook responses: HTTP 429 and any 5xx. Other 4xx never retry. */
function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

export class WebhookError extends Error {
  constructor(message, { status, cause } = {}) {
    super(message);
    this.name = 'WebhookError';
    this.status = status;
    if (cause) this.cause = cause;
  }
}

/**
 * Clean structured payload for an inbound Feishu/Lark message event.
 *
 * @param {object} params
 * @param {object} params.message Feishu event.message
 * @param {string} params.senderOpenId
 * @param {string} params.text clean extracted text
 * @param {string} params.receivedAt ISO timestamp
 */
export function buildIncomingMessagePayload({
  message,
  senderOpenId,
  text,
  receivedAt = new Date().toISOString(),
  attachments = [],
}) {
  const payload = {
    event_type: 'im.message.receive_v1',
    sender_open_id: senderOpenId ?? '',
    chat_id: message?.chat_id ?? '',
    chat_type: message?.chat_type ?? '',
    message_id: message?.message_id ?? '',
    root_id: message?.root_id ?? '',
    parent_id: message?.parent_id ?? '',
    message_type: message?.message_type ?? '',
    text: text ?? '',
    received_at: receivedAt,
  };
  if (Array.isArray(attachments) && attachments.length > 0) {
    payload.attachments = attachments;
  }
  return payload;
}

const ADAPTERS = new Map([
  [
    'generic',
    Object.freeze({
      name: 'generic',
      format: (payload) => payload,
    }),
  ],
  ['orca-inbound', Object.freeze({ name: 'orca-inbound', format: formatOrcaInboundPayload })],
]);

/**
 * Resolve a registered webhook adapter by format name.
 *
 * @param {string} [format]
 * @returns {{name: string, format: (payload: object, context?: object) => object}}
 */
export function resolveWebhookAdapter(format = 'generic') {
  const adapter = ADAPTERS.get(format ?? 'generic');
  if (!adapter) {
    throw new WebhookError(
      `Unknown webhook format "${format}". Expected one of: ${WEBHOOK_FORMATS.join(', ')}.`,
    );
  }
  return adapter;
}

/**
 * Format a generic payload using the selected adapter.
 *
 * @param {object} payload
 * @param {string} [format]
 * @param {object} [context]
 */
export function formatWebhookPayload(payload, format = 'generic', context = {}) {
  return resolveWebhookAdapter(format).format(payload, context);
}

function scrub(text, secrets) {
  let value = String(text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      value = value.split(secret).join('[redacted]');
    }
  }
  return value;
}

function addSecretForms(secrets, value) {
  if (typeof value !== 'string' || value === '') return;
  secrets.push(value);
  try {
    const decoded = decodeURIComponent(value);
    if (decoded && decoded !== value) secrets.push(decoded);
  } catch {
    // Malformed percent-encoding: the raw form is still scrubbed.
  }
}

function addQuerySecret(secrets, rawValue) {
  if (typeof rawValue !== 'string' || rawValue === '') return;
  secrets.push(rawValue);
  try {
    const decoded = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    if (decoded && decoded !== rawValue) secrets.push(decoded);
  } catch {
    // Malformed percent-encoding: the raw form is still scrubbed.
  }
}

/**
 * Values that must never be echoed:
 *   - the full URL and its raw percent-encoded forms;
 *   - every non-empty path fragment (raw and decoded);
 *   - every query parameter value, including short tokens (<6 chars), in
 *     raw, percent-encoded and decoded forms;
 *   - URL userinfo username / password (raw and decoded).
 */
function redactionSecrets(url) {
  const rawUrl = String(url);
  const secrets = [];
  if (rawUrl !== '') secrets.push(rawUrl);
  try {
    const parsed = new URL(rawUrl);
    addSecretForms(secrets, parsed.username);
    addSecretForms(secrets, parsed.password);

    // Raw userinfo from the original URL so percent-encoded forms are covered.
    const authorityMatch = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(rawUrl);
    if (authorityMatch) {
      const authority = authorityMatch[1];
      const at = authority.lastIndexOf('@');
      if (at !== -1) {
        const userinfo = authority.slice(0, at);
        const colon = userinfo.indexOf(':');
        if (colon === -1) {
          addSecretForms(secrets, userinfo);
        } else {
          addSecretForms(secrets, userinfo.slice(0, colon));
          addSecretForms(secrets, userinfo.slice(colon + 1));
        }
      }
    }

    // Path fragments: both the URL parser's pathname and the raw path slice.
    for (const segment of parsed.pathname.split('/')) {
      addSecretForms(secrets, segment);
    }
    const rawPathMatch =
      /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/.exec(rawUrl);
    if (rawPathMatch && rawPathMatch[1]) {
      for (const segment of rawPathMatch[1].split('/')) {
        addSecretForms(secrets, segment);
      }
    }

    // Query parameter values: raw pair values (with % and + forms) + parsed.
    const queryStart = rawUrl.indexOf('?');
    if (queryStart !== -1) {
      const hashIndex = rawUrl.indexOf('#', queryStart);
      const rawQuery = rawUrl.slice(
        queryStart + 1,
        hashIndex === -1 ? undefined : hashIndex,
      );
      for (const pair of rawQuery.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        addQuerySecret(secrets, pair.slice(eq + 1));
      }
    }
    for (const value of parsed.searchParams.values()) {
      if (value !== '') secrets.push(value);
    }
  } catch {
    // Non-URL strings are still scrubbed as a whole.
  }

  return Array.from(new Set(secrets))
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length);
}

function describeFetchError(error, secrets) {
  const name = error?.name || 'Error';
  let message = error?.message || String(error);
  message = scrub(message, secrets);

  if (name === 'TimeoutError' || name === 'AbortError') {
    return `Webhook request timed out or was aborted (${name}).`;
  }
  if (/fetch failed/i.test(message)) {
    return 'Webhook request failed: network error (fetch failed).';
  }
  return `Webhook request failed: ${message}`;
}

/**
 * POST a formatted payload to the configured webhook URL.
 *
 * @param {object} params
 * @param {string} params.url full webhook URL (never logged)
 * @param {object} params.payload generic event payload
 * @param {string} [params.format] webhook adapter format (default: generic)
 * @param {object} [params.context] adapter-specific context
 * @param {number} [params.timeoutMs]
 * @param {number} [params.maxRetries] bounded retries for transient failures (0..5, default 2)
 * @param {number} [params.retryDelayMs] base backoff delay (default 500ms, exponential)
 * @param {(ms: number) => Promise<void> | void} [params.sleep] injectable delay for tests
 * @param {string} [params.idempotencyKey] stable key sent as Idempotency-Key on every attempt
 * @param {typeof fetch} [params.fetchImpl]
 * @param {object} [params.logger]
 * @returns {Promise<{status: number, body: string}>}
 */
export async function forwardWebhook({
  url,
  payload,
  format = 'generic',
  context = {},
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  maxRetries,
  retryDelayMs,
  sleep = defaultSleep,
  idempotencyKey,
  fetchImpl = globalThis.fetch,
  logger,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new WebhookError(
      'No fetch implementation is available (Node.js 22+ required).',
    );
  }
  if (typeof sleep !== 'function') {
    throw new WebhookError('sleep must be a function.');
  }
  const retries = normalizeMaxRetries(maxRetries);
  const baseDelayMs = normalizeRetryDelayMs(retryDelayMs);

  const body = formatWebhookPayload(payload, format, context);
  const serializedBody = JSON.stringify(body);
  const secrets = redactionSecrets(url);
  const headers = {
    'content-type': 'application/json',
    'user-agent': 'agent-lark-ui/0.2.0',
  };
  const normalizedIdempotencyKey =
    typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (normalizedIdempotencyKey !== '') {
    headers['Idempotency-Key'] = normalizedIdempotencyKey;
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const isLastAttempt = attempt === retries;
    const startedAt = Date.now();
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const failure = new WebhookError(describeFetchError(error, secrets), {
        cause: error,
      });
      if (isLastAttempt) throw failure;
      const delayMs = retryDelayMsFor(baseDelayMs, attempt);
      logger?.warn?.('Webhook request failed with a transient error; retrying', {
        attempt: attempt + 1,
        max_retries: retries,
        delay_ms: delayMs,
        elapsed_ms: Date.now() - startedAt,
        error: failure.message,
      });
      await sleep(delayMs);
      continue;
    }

    const status = Number(response?.status ?? 0);
    if (response?.ok === false || status < 200 || status >= 300) {
      let rawBody = '';
      try {
        rawBody = typeof response?.text === 'function' ? await response.text() : '';
      } catch {
        rawBody = '';
      }
      // Scrub the complete body BEFORE truncating so a secret crossing the
      // 300-char boundary cannot leak a prefix.
      const snippet = scrub(String(rawBody), secrets)
        .replace(/\s+/g, ' ')
        .slice(0, MAX_ERROR_BODY);
      const suffix = snippet ? `: ${snippet}` : '';
      const failure = new WebhookError(
        `Webhook returned HTTP ${status || 'unknown'}${suffix}`,
        { status },
      );
      if (!isLastAttempt && isRetryableStatus(status)) {
        const delayMs = retryDelayMsFor(baseDelayMs, attempt);
        logger?.warn?.(
          'Webhook returned a retryable response; retrying',
          {
            attempt: attempt + 1,
            max_retries: retries,
            delay_ms: delayMs,
            http_status: status,
            elapsed_ms: Date.now() - startedAt,
          },
        );
        await sleep(delayMs);
        continue;
      }
      logger?.warn?.('Webhook returned a non-2xx response', {
        http_status: status,
        elapsed_ms: Date.now() - startedAt,
      });
      throw failure;
    }

    return { status: status || 200, body: '' };
  }

  throw new WebhookError('Webhook delivery failed after retries.');
}
