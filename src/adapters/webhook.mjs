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
import { DEFAULT_WEBHOOK_MAX_RETRIES, WEBHOOK_FORMATS } from '../internal/defaults.mjs';
import { readPackageVersion } from '../pkg-meta.mjs';
import { sanitizeError } from '../error-redact.mjs';
import { normalizeContextHint } from '../context-hint.mjs';
import { escapeRegExp, sleep as defaultSleep } from '../internal/utils.mjs';

export { DEFAULT_WEBHOOK_MAX_RETRIES, WEBHOOK_FORMATS };
export const WEBHOOK_TIMEOUT_MS = 15_000;
export const WEBHOOK_RETRY_BASE_DELAY_MS = 500;
export const MAX_WEBHOOK_MAX_RETRIES = 5;
const MAX_ERROR_BODY = 300;
const MAX_RETRY_DELAY_MS = 8_000;

function normalizeMaxRetries(value) {
  if (value === undefined || value === null) return DEFAULT_WEBHOOK_MAX_RETRIES;
  if (!Number.isInteger(value) || value < 0 || value > MAX_WEBHOOK_MAX_RETRIES) {
    throw new WebhookError(`maxRetries must be an integer between 0 and ${MAX_WEBHOOK_MAX_RETRIES}.`);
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
  constructor(message, { status = undefined, cause = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'WebhookError';
    this.status = status;
  }
}

/**
 * Clean structured payload for an inbound Feishu/Lark message event.
 *
 * @param {object} params
 * @param {any} params.message Feishu event.message
 * @param {string} params.senderOpenId
 * @param {string} params.text clean extracted text
 * @param {string} [params.receivedAt] ISO timestamp
 * @param {any[]} [params.attachments]
 * @param {any} [params.contextHint]
 */
export function buildIncomingMessagePayload({
  message,
  senderOpenId,
  text,
  receivedAt = new Date().toISOString(),
  attachments = [],
  contextHint = undefined,
}) {
  /** @type {Record<string, any>} */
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
  if (contextHint !== undefined) {
    payload.context_hint = normalizeContextHint(contextHint);
  }
  return payload;
}

/** @type {Map<string, { name: string, format: (payload: any, context?: any) => any }>} */
const ADAPTERS = new Map(
  /** @type {[string, { name: string, format: (payload: any, context?: any) => any }][]} */ ([
    [
      'generic',
      Object.freeze({
        name: 'generic',
        format: (payload) => payload,
      }),
    ],
    ['orca-inbound', Object.freeze({ name: 'orca-inbound', format: formatOrcaInboundPayload })],
  ]),
);

/**
 * Resolve a registered webhook adapter by format name.
 *
 * @param {string} [format]
 * @returns {{name: string, format: (payload: object, context?: object) => object}}
 */
export function resolveWebhookAdapter(format = 'generic') {
  const adapter = ADAPTERS.get(format ?? 'generic');
  if (!adapter) {
    throw new WebhookError(`Unknown webhook format "${format}". Expected one of: ${WEBHOOK_FORMATS.join(', ')}.`);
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

/**
 * Build an exact literal matcher for a secret. Non-escape characters are
 * regex-escaped; each `%XX` escape becomes a two-character pattern whose hex
 * letters match either case (e.g. `%2f` -> `%2[fF]`). This covers arbitrary
 * mixed-case percent encodings of any count in O(N) without enumerating 2^N
 * case combinations. No `i` flag is used, so only hex escape case varies.
 */
function secretMatcher(secret) {
  let pattern = '';
  let lastIndex = 0;
  const escapeRe = /%[0-9a-fA-F]{2}/g;
  let match = escapeRe.exec(secret);
  while (match !== null) {
    pattern += escapeRegExp(secret.slice(lastIndex, match.index));
    for (const ch of match[0]) {
      const lower = ch.toLowerCase();
      const upper = ch.toUpperCase();
      pattern += lower === upper ? escapeRegExp(ch) : `[${lower}${upper}]`;
    }
    lastIndex = match.index + match[0].length;
    match = escapeRe.exec(secret);
  }
  pattern += escapeRegExp(secret.slice(lastIndex));
  return new RegExp(pattern, 'g');
}

function scrub(text, matchers) {
  let value = String(text);
  for (const matcher of matchers) {
    value = value.replace(matcher, '[redacted]');
  }
  return value;
}

/**
 * Generate equivalent encoding forms of a secret: raw, decoded (URI and
 * form `+`-as-space), `encodeURIComponent(decoded)`, URLSearchParams form
 * encoding, and `+` / `%20` / `%2B` / space interchange variants.
 * Percent hex-case variants are not enumerated here; `secretMatcher` handles
 * them for any escape count in linear time.
 */
function generateEncodingForms(seed) {
  const forms = new Set();
  const queue = [];
  const MAX_FORMS = 512;
  const add = (value) => {
    if (
      typeof value !== 'string' ||
      value === '' ||
      value.length > 4096 ||
      forms.size >= MAX_FORMS ||
      forms.has(value)
    ) {
      return;
    }
    forms.add(value);
    queue.push(value);
  };

  add(seed);
  while (queue.length > 0) {
    const current = queue.shift();

    const decodedCandidates = [];
    try {
      decodedCandidates.push(decodeURIComponent(current));
    } catch {
      // Malformed percent-encoding; keep raw/case forms only.
    }
    try {
      const formDecoded = decodeURIComponent(current.replace(/\+/g, ' '));
      if (!decodedCandidates.includes(formDecoded)) {
        decodedCandidates.push(formDecoded);
      }
    } catch {
      // Malformed percent-encoding; keep raw/case forms only.
    }
    for (const decoded of decodedCandidates) {
      add(decoded);
      let encoded = null;
      try {
        encoded = encodeURIComponent(decoded);
      } catch {
        encoded = null;
      }
      if (encoded) {
        add(encoded);
        add(encoded.replace(/%20/g, '+'));
        try {
          add(new URLSearchParams({ k: decoded }).toString().slice(2));
        } catch {
          // Ignore exotic strings URLSearchParams cannot encode.
        }
      }
    }

    if (current.includes('+')) {
      add(current.replace(/\+/g, '%20'));
      add(current.replace(/\+/g, ' '));
      add(current.replace(/\+/g, '%2B'));
    }
    if (/%20/i.test(current)) {
      add(current.replace(/%20/gi, '+'));
      add(current.replace(/%20/gi, ' '));
    }
    if (/%2b/i.test(current)) {
      add(current.replace(/%2b/gi, '+'));
    }
    if (current.includes(' ')) {
      add(current.replace(/ /g, '+'));
      add(current.replace(/ /g, '%20'));
    }
  }
  return forms;
}

/**
 * Values that must never be echoed:
 *   - the full URL and its raw percent-encoded forms;
 *   - every non-empty path fragment (raw and decoded);
 *   - every query parameter value, including short tokens (<6 chars), in
 *     raw, percent-encoded and decoded forms;
 *   - URL userinfo username / password (raw and decoded);
 *   - equivalent encoding variants (hex case via linear regex classes,
 *     encodeURIComponent, +/%20).
 */
function redactionSecrets(url) {
  const rawUrl = String(url);
  const seeds = new Set();
  const addSeed = (value) => {
    if (typeof value === 'string' && value !== '') seeds.add(value);
  };
  addSeed(rawUrl);
  try {
    const parsed = new URL(rawUrl);
    addSeed(parsed.username);
    addSeed(parsed.password);

    // Raw userinfo from the original URL so percent-encoded forms are covered.
    const authorityMatch = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(rawUrl);
    if (authorityMatch) {
      const authority = authorityMatch[1];
      const at = authority.lastIndexOf('@');
      if (at !== -1) {
        const userinfo = authority.slice(0, at);
        const colon = userinfo.indexOf(':');
        if (colon === -1) {
          addSeed(userinfo);
        } else {
          addSeed(userinfo.slice(0, colon));
          addSeed(userinfo.slice(colon + 1));
        }
      }
    }

    // Path fragments: both the URL parser's pathname and the raw path slice.
    for (const segment of parsed.pathname.split('/')) {
      addSeed(segment);
    }
    const rawPathMatch = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/.exec(rawUrl);
    if (rawPathMatch && rawPathMatch[1]) {
      for (const segment of rawPathMatch[1].split('/')) {
        addSeed(segment);
      }
    }

    // Query parameter values: raw pair values + parsed (decoded) values.
    const queryStart = rawUrl.indexOf('?');
    if (queryStart !== -1) {
      const hashIndex = rawUrl.indexOf('#', queryStart);
      const rawQuery = rawUrl.slice(queryStart + 1, hashIndex === -1 ? undefined : hashIndex);
      for (const pair of rawQuery.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        addSeed(pair.slice(eq + 1));
      }
    }
    for (const value of parsed.searchParams.values()) {
      addSeed(value);
    }
  } catch {
    // Non-URL strings are still scrubbed as a whole.
  }

  const forms = new Set();
  for (const seed of seeds) {
    for (const form of generateEncodingForms(seed)) forms.add(form);
  }
  // Longest forms first so full URLs/tokens are redacted before fragments.
  // Mixed-case `%XX` variants are matched by `secretMatcher` in linear time.
  const items = [];
  const seenPatterns = new Set();
  for (const form of forms) {
    if (form.length === 0) continue;
    const matcher = secretMatcher(form);
    if (seenPatterns.has(matcher.source)) continue;
    seenPatterns.add(matcher.source);
    items.push({ length: form.length, matcher });
  }
  items.sort((a, b) => b.length - a.length);
  return items.map((item) => item.matcher);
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

function abortErrorForSignal(signal, secrets) {
  const reason = signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
  return new WebhookError(describeFetchError(reason, secrets));
}

/**
 * Sleep for `ms` milliseconds, aborting immediately when `signal` fires.
 *
 * @param {number} ms
 * @param {(ms: number) => Promise<any> | any} sleepFn
 * @param {AbortSignal | undefined} signal
 * @param {RegExp[]} secrets
 * @returns {Promise<void>}
 */
function abortableSleep(ms, sleepFn, signal, secrets) {
  if (!signal) return Promise.resolve(sleepFn(ms));
  if (signal.aborted) {
    return Promise.reject(abortErrorForSignal(signal, secrets));
  }
  if (sleepFn === defaultSleep) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortErrorForSignal(signal, secrets));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(undefined);
      }, ms);
      if (timer && typeof timer.unref === 'function') timer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(abortErrorForSignal(signal, secrets));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(sleepFn(ms)).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(undefined);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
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
 * @param {(ms: number) => Promise<any> | any} [params.sleep] injectable delay for tests
 * @param {string} [params.idempotencyKey] stable key sent as Idempotency-Key on every attempt
 * @param {AbortSignal} [params.signal] optional caller cancellation signal
 * @param {Function} [params.fetchImpl]
 * @param {object} [params.logger]
 * @param {string} [params.packageRoot] package root for the dynamic User-Agent version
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
  signal,
  fetchImpl = globalThis.fetch,
  logger,
  packageRoot,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new WebhookError('No fetch implementation is available (Node.js 22+ required).');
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
    'user-agent': `agent-lark-ui/${readPackageVersion({ packageRoot })}`,
  };
  const normalizedIdempotencyKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (normalizedIdempotencyKey !== '') {
    headers['Idempotency-Key'] = normalizedIdempotencyKey;
  }

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw abortErrorForSignal(signal, secrets);
    }
    const isLastAttempt = attempt === retries;
    const startedAt = Date.now();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal: requestSignal,
      });
    } catch (error) {
      // Never attach the raw fetch error as `cause`: its message/stack/cause
      // can contain the unredacted webhook URL or credentials.
      const failure = new WebhookError(describeFetchError(error, secrets));
      if (isLastAttempt || signal?.aborted) throw failure;
      const delayMs = retryDelayMsFor(baseDelayMs, attempt);
      logger?.warn?.('Webhook request failed with a transient error; retrying', {
        attempt: attempt + 1,
        max_retries: retries,
        delay_ms: delayMs,
        elapsed_ms: Date.now() - startedAt,
        error: sanitizeError(failure, { secrets: /** @type {any} */ (secrets) }),
      });
      await abortableSleep(delayMs, sleep, signal, secrets);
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
      const snippet = scrub(String(rawBody), secrets).replace(/\s+/g, ' ').slice(0, MAX_ERROR_BODY);
      const suffix = snippet ? `: ${snippet}` : '';
      const failure = new WebhookError(`Webhook returned HTTP ${status || 'unknown'}${suffix}`, { status });
      if (!isLastAttempt && isRetryableStatus(status) && !signal?.aborted) {
        const delayMs = retryDelayMsFor(baseDelayMs, attempt);
        logger?.warn?.('Webhook returned a retryable response; retrying', {
          attempt: attempt + 1,
          max_retries: retries,
          delay_ms: delayMs,
          http_status: status,
          elapsed_ms: Date.now() - startedAt,
        });
        await abortableSleep(delayMs, sleep, signal, secrets);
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
