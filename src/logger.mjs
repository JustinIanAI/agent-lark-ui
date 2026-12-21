/**
 * Minimal structured logger with secret redaction.
 *
 * Log lines look like:
 *   [2026-01-01T00:00:00.000Z] [info] Forwarded message {"message_id":"om_x"}
 *
 * Every string written (message and serialized fields) is scrubbed for the
 * configured secret values. Error / Axios-like field values are serialized
 * ONLY through the closed whitelist sanitizer (`src/error-redact.mjs`), so
 * `config.headers.Authorization`, request/response bodies and stacks can
 * never reach a log line. Callers must still pass already-redacted URLs
 * (config.webhookDisplay) instead of the raw webhook URL.
 */

import { isErrorLike, sanitizeError } from './error-redact.mjs';

export const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

function prepareForJson(value, secrets, active) {
  if (value === null || value === undefined) return value;
  if (isErrorLike(value)) return sanitizeError(value, { secrets });
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (active.has(value)) return '[circular]';
  // JSON.stringify invokes toJSON before replacers; resolve error-like values
  // first so an AxiosError.toJSON() can never bypass the whitelist.
  active.add(value);
  try {
    if (typeof value.toJSON === 'function') {
      let jsonValue;
      try {
        jsonValue = value.toJSON();
      } catch {
        return '[unserializable]';
      }
      if (jsonValue !== value) return prepareForJson(jsonValue, secrets, active);
    }
    if (Array.isArray(value)) {
      return value.map((item) => prepareForJson(item, secrets, active));
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = prepareForJson(item, secrets, active);
    }
    return out;
  } finally {
    active.delete(value);
  }
}

/**
 * Serialize log fields to JSON with Error / Axios-like values replaced by the
 * whitelist-sanitized `{ name, message, status?, code?, feishu_code? }` shape.
 *
 * @param {unknown} value
 * @param {{ secrets?: string[] }} [options]
 * @returns {string}
 */
export function safeJson(value, { secrets = [] } = {}) {
  return JSON.stringify(prepareForJson(value, secrets, new WeakSet()));
}

/**
 * @param {object} [options]
 * @param {string} [options.level]
 * @param {string[]} [options.secrets] values replaced with `[REDACTED]`
 * @param {Console|object} [options.sink] object exposing debug/info/warn/error
 * @param {() => string} [options.now]
 */
export function createLogger({
  level = 'info',
  secrets = [],
  sink = console,
  now = () => new Date().toISOString(),
} = {}) {
  const threshold = LOG_LEVELS[level] ?? LOG_LEVELS.info;
  const secretList = secrets
    .filter((secret) => typeof secret === 'string' && secret.length > 0)
    .sort((a, b) => b.length - a.length);

  const redact = (value) => {
    let text = String(value);
    for (const secret of secretList) {
      text = text.split(secret).join('[REDACTED]');
    }
    return text;
  };

  const emit = (levelName, message, fields) => {
    if ((LOG_LEVELS[levelName] ?? LOG_LEVELS.info) < threshold) return;

    const parts = [redact(`[${now()}] [${levelName}] ${message}`)];
    if (fields && typeof fields === 'object' && Object.keys(fields).length > 0) {
      try {
        parts.push(redact(safeJson(fields, { secrets: secretList })));
      } catch {
        parts.push('[unserializable fields]');
      }
    }

    const line = parts.join(' ');
    const write =
      (typeof sink[levelName] === 'function' && sink[levelName].bind(sink)) ||
      (typeof sink.log === 'function' && sink.log.bind(sink)) ||
      console.log.bind(console);
    write(line);
  };

  return {
    level,
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}
