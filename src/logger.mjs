/**
 * Minimal structured logger with secret redaction.
 *
 * Log lines look like:
 *   [2026-01-01T00:00:00.000Z] [info] Forwarded message {"message_id":"om_x"}
 *
 * Every string written (message and serialized fields) is scrubbed for the
 * configured secret values. Callers must still pass already-redacted URLs
 * (config.webhookDisplay) instead of the raw webhook URL.
 */

export const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

function safeJson(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (key, val) => {
    if (val instanceof Error) {
      return { name: val.name, message: val.message, code: val.code };
    }
    if (typeof val === 'bigint') return val.toString();
    if (typeof val === 'object' && val !== null) {
      if (seen.has(val)) return '[circular]';
      seen.add(val);
    }
    return val;
  });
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
        parts.push(redact(safeJson(fields)));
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
