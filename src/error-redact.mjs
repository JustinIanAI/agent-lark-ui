/**
 * Whitelist error redaction (Wave 3 Slice 1, ADR-W3-002 / REQ-W3-001).
 *
 * The ONLY error shape allowed in logs. Serializes a closed scalar whitelist
 * (`name`, `message`, `status`, `code`, `feishu_code`) and scrubs configured
 * secrets plus credential-shaped substrings from the message. Never reads or
 * serializes `config`, `request`, `response`, `headers`, `stack`, `cause`, or
 * arbitrary enumerable properties — an AxiosError carrying
 * `config.headers.Authorization: Bearer ...` therefore cannot leak.
 */

export const ERROR_WHITELIST_FIELDS = Object.freeze([
  'name',
  'message',
  'status',
  'code',
  'feishu_code',
]);

const MAX_DEFAULT_MESSAGE_LENGTH = 500;
const MAX_SAFE_NAME_LENGTH = 64;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

const AUTHORIZATION_RE =
  /((?:"authorization"|'authorization'|authorization)[ \t]*[:=][ \t]*)(?:"((?:\\.|[^"\\\r\n])*)"?|'((?:\\.|[^'\\\r\n])*)'?|([^\r\n]+))/gi;
const BEARER_RE = /Bearer\s+[^\s,;}"']+/gi;
const SECRET_ASSIGN_RE =
  /((?:"(?:app_secret|access_token|tenant_access_token|user_access_token|refresh_token|token|secret)"|'(?:app_secret|access_token|tenant_access_token|user_access_token|refresh_token|token|secret)'|(?:app_secret|access_token|tenant_access_token|user_access_token|refresh_token|token|secret))[ \t]*[:=][ \t]*)(?:"((?:\\.|[^"\\\r\n])*)"?|'((?:\\.|[^'\\\r\n])*)'?|([^\s,;}"']+))/gi;

function safeString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const stripped = value.replace(CONTROL_CHARS_RE, '').trim();
  if (stripped === '') return null;
  return stripped.slice(0, maxLength);
}

function safeSecretForms(secrets) {
  const forms = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0) forms.add(value);
  };
  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      add(secret);
      if (typeof secret === 'string' && secret.length > 0) {
        try {
          const encoded = encodeURIComponent(secret);
          add(encoded);
          add(encoded.replace(/%20/g, '+'));
        } catch {
          // Malformed surrogates cannot be percent-encoded; raw form is kept.
        }
      }
    }
  }
  // Longest first so a full secret is redacted before any shorter prefix.
  return [...forms].sort((a, b) => b.length - a.length);
}

function scrubText(text, secretForms) {
  let value = String(text);
  for (const secret of secretForms) {
    if (secret.length === 0) continue;
    value = value.split(secret).join('[REDACTED]');
  }
  value = value.replace(
    AUTHORIZATION_RE,
    (match, prefix, doubleQuoted, singleQuoted) => {
      if (doubleQuoted !== undefined) return `${prefix}"[REDACTED]"`;
      if (singleQuoted !== undefined) return `${prefix}'[REDACTED]'`;
      return `${prefix}[REDACTED]`;
    },
  );
  value = value.replace(BEARER_RE, 'Bearer [REDACTED]');
  value = value.replace(
    SECRET_ASSIGN_RE,
    (match, prefix, doubleQuoted, singleQuoted) => {
      if (doubleQuoted !== undefined) return `${prefix}"[REDACTED]"`;
      if (singleQuoted !== undefined) return `${prefix}'[REDACTED]'`;
      return `${prefix}[REDACTED]`;
    },
  );
  return value;
}

function readProp(error, key) {
  try {
    return error?.[key];
  } catch {
    return undefined;
  }
}

function readResponseCode(error) {
  try {
    return error?.response?.data?.code;
  } catch {
    return undefined;
  }
}

function readResponseErrorCode(error) {
  try {
    return error?.response?.data?.error?.code;
  } catch {
    return undefined;
  }
}

function safeStatusCode(value) {
  return Number.isInteger(value) && Number.isFinite(value) ? value : undefined;
}

function safeCodeValue(value) {
  if (Number.isInteger(value) && Number.isFinite(value)) return value;
  if (typeof value === 'string' && SAFE_TOKEN_RE.test(value)) return value;
  return undefined;
}

/**
 * Sanitize any thrown value into a plain object containing only defined
 * whitelist fields. Deterministic, never throws, idempotent.
 *
 * @param {unknown} error
 * @param {{ secrets?: string[], maxMessageLength?: number }} [options]
 * @returns {{ name: string, message: string, status?: number, code?: number|string, feishu_code?: number }}
 */
export function sanitizeError(error, { secrets = [], maxMessageLength } = {}) {
  const limit =
    Number.isInteger(maxMessageLength) &&
    maxMessageLength > 0 &&
    maxMessageLength <= MAX_DEFAULT_MESSAGE_LENGTH
      ? maxMessageLength
      : MAX_DEFAULT_MESSAGE_LENGTH;
  const secretForms = safeSecretForms(secrets);

  if (error === null || error === undefined) {
    return { name: 'Error', message: '' };
  }

  if (typeof error !== 'object') {
    const raw = safeString(String(error), Number.MAX_SAFE_INTEGER) ?? '';
    const scrubbed = scrubText(raw, secretForms).slice(0, limit);
    return { name: 'Error', message: scrubbed };
  }

  const rawName = readProp(error, 'name');
  const name = safeString(typeof rawName === 'string' ? rawName : '', MAX_SAFE_NAME_LENGTH) ?? 'Error';

  const rawMessage = readProp(error, 'message');
  let messageSource;
  if (typeof rawMessage === 'string') {
    messageSource = rawMessage;
  } else {
    try {
      messageSource = String(error);
    } catch {
      messageSource = '';
    }
  }
  // Scrub BEFORE truncating so a credential crossing the boundary cannot
  // survive as a prefix, then cap at the limit.
  const message = scrubText(messageSource, secretForms).slice(0, limit);

  const result = { name, message };

  let status = safeStatusCode(readProp(error, 'status'));
  if (status === undefined) status = safeStatusCode(readProp(error, 'statusCode'));
  if (status !== undefined) result.status = status;

  let code = safeCodeValue(readProp(error, 'code'));
  if (code === undefined) code = safeCodeValue(readResponseCode(error));
  if (code !== undefined) result.code = code;

  let feishuCode = safeStatusCode(readProp(error, 'feishu_code'));
  if (feishuCode === undefined) feishuCode = safeStatusCode(readResponseCode(error));
  if (feishuCode === undefined) feishuCode = safeStatusCode(readResponseErrorCode(error));
  if (feishuCode !== undefined) result.feishu_code = feishuCode;

  return result;
}

/**
 * True when a value looks like an Error or Axios-like error carrying a
 * `config`/`headers` (or request/response) shape that must never be
 * serialized raw.
 */
export function isErrorLike(value) {
  if (value === null || typeof value !== 'object') return false;
  if (value instanceof Error) return true;
  try {
    if (value.isAxiosError === true) return true;
    const hasConfig = Object.prototype.hasOwnProperty.call(value, 'config');
    if (!hasConfig) return false;
    return (
      Object.prototype.hasOwnProperty.call(value, 'headers') ||
      Object.prototype.hasOwnProperty.call(value, 'request') ||
      Object.prototype.hasOwnProperty.call(value, 'response')
    );
  } catch {
    return true;
  }
}

function sanitizeScalarOrObject(value, secrets, depth, seen) {
  if (value === null || value === undefined) return value;
  const valueType = typeof value;
  if (valueType === 'number' || valueType === 'boolean') return value;
  if (valueType === 'string') return scrubText(value, safeSecretForms(secrets));
  if (valueType === 'bigint') return value.toString();
  if (valueType !== 'object') return String(value);
  if (isErrorLike(value)) return sanitizeError(value, { secrets });
  if (seen.has(value)) return '[circular]';
  if (depth <= 0) return '[object]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeScalarOrObject(item, secrets, depth - 1, seen));
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[scrubText(key, safeSecretForms(secrets))] = sanitizeScalarOrObject(
        item,
        secrets,
        depth - 1,
        seen,
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Map each own property of a plain fields object to a safe log value:
 * Error/Axios-like values go through `sanitizeError`, primitives pass through
 * (strings scrubbed), nested plain objects/arrays are bounded and scrubbed.
 *
 * @param {unknown} fields
 * @param {{ secrets?: string[] }} [options]
 * @returns {object}
 */
export function sanitizeLogFields(fields, { secrets = [] } = {}) {
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    if (isErrorLike(fields)) return sanitizeError(fields, { secrets });
    return {};
  }
  const seen = new WeakSet();
  seen.add(fields);
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    out[scrubText(key, safeSecretForms(secrets))] = sanitizeScalarOrObject(
      value,
      secrets,
      4,
      seen,
    );
  }
  return out;
}
