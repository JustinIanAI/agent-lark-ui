import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ERROR_WHITELIST_FIELDS,
  isErrorLike,
  sanitizeError,
  sanitizeLogFields,
} from '../src/error-redact.mjs';
import { createLogger, safeJson } from '../src/logger.mjs';

function axiosErrorLike(overrides = {}) {
  const error = new Error('upstream failed Bearer sk-secret');
  error.name = 'AxiosError';
  error.isAxiosError = true;
  error.code = 'ERR_BAD_REQUEST';
  error.status = 401;
  error.config = {
    headers: { Authorization: 'Bearer sk-secret', 'X-App-Secret': 'app-secret-value' },
    url: 'https://open.feishu.cn/open-apis/im/v1/messages',
  };
  error.request = { _header: 'Authorization: Bearer sk-secret' };
  error.response = {
    status: 401,
    headers: { authorization: 'Bearer sk-secret' },
    data: { code: 99991663, msg: 'token invalid', app_secret: 'app-secret-value' },
  };
  Object.assign(error, overrides);
  return error;
}

test('AC-01: whitelist fields only; Axios config/request/response/headers/stack never leak', () => {
  assert.deepEqual(ERROR_WHITELIST_FIELDS, [
    'name',
    'message',
    'status',
    'code',
    'feishu_code',
  ]);
  const error = axiosErrorLike({ feishu_code: 99991663 });
  const sanitized = sanitizeError(error, { secrets: ['app-secret-value'] });
  assert.deepEqual(Object.keys(sanitized).sort(), [
    'code',
    'feishu_code',
    'message',
    'name',
    'status',
  ]);
  assert.equal(sanitized.name, 'AxiosError');
  assert.equal(sanitized.status, 401);
  assert.equal(sanitized.code, 'ERR_BAD_REQUEST');
  assert.equal(sanitized.feishu_code, 99991663);
  assert.equal(sanitized.message.includes('sk-secret'), false);
  assert.match(sanitized.message, /Bearer \[REDACTED\]/);
  const json = JSON.stringify(sanitized);
  for (const forbidden of [
    'config',
    'response',
    'headers',
    'Authorization',
    'stack',
    'cause',
    'app-secret-value',
    'sk-secret',
  ]) {
    assert.equal(json.includes(forbidden), false, forbidden);
  }
});

test('AC-01: Authorization values of any scheme and short Bearer tokens are redacted', () => {
  const cases = [
    ['Authorization: Basic dXNlcjpwYXNz', /Basic|dXNlcjpwYXNz/],
    ['authorization=Digest abc123', /Digest|abc123/],
    ['Authorization: Bearer sk-secret', /Bearer|sk-secret/],
    ['header Authorization: Token abc', /abc/],
    ['request failed: Bearer abc', /abc/],
    ['request failed: Bearer abcdefghijklmnopqrstuvwxyz0123456789', /abcdefghijklmnop/],
  ];
  for (const [message, forbidden] of cases) {
    const sanitized = sanitizeError(new Error(message));
    assert.equal(forbidden.test(sanitized.message), false, sanitized.message);
    assert.match(sanitized.message, /\[REDACTED\]/, message);
  }
  const bearer = sanitizeError(new Error('Bearer abc failed'));
  assert.equal(bearer.message, 'Bearer [REDACTED] failed');
});

test('AC-01: credential assignments and configured secrets (plain + URL-encoded) are scrubbed', () => {
  const secret = 'super secret/value+1';
  const encoded = encodeURIComponent(secret);
  const message = [
    'app_secret=appsecret123',
    'access_token=at123456',
    'tenant_access_token=tat123456',
    'user_access_token=uat123456',
    'refresh_token=rt123456',
    'token=tok123456',
    'secret=sec123456',
    `leaked ${secret}`,
    `encoded ${encoded}`,
  ].join(' ');
  const sanitized = sanitizeError(new Error(message), { secrets: [secret] });
  for (const leaked of [
    'appsecret123',
    'at123456',
    'tat123456',
    'uat123456',
    'rt123456',
    'tok123456',
    'sec123456',
    secret,
    encoded,
  ]) {
    assert.equal(sanitized.message.includes(leaked), false, leaked);
  }
  assert.match(sanitized.message, /app_secret=\[REDACTED\]/);
  assert.match(sanitized.message, /token=\[REDACTED\]/);
});

test('AC-01: message is truncated to at most 500 characters and sanitize is idempotent', () => {
  const long = `${'a'.repeat(490)} Bearer sk-secret ${'b'.repeat(500)}`;
  const once = sanitizeError(new Error(long));
  assert.ok(once.message.length <= 500);
  assert.equal(once.message.includes('sk-secret'), false);
  const twice = sanitizeError(new Error(once.message), { maxMessageLength: 500 });
  assert.deepEqual(twice, once);
  assert.deepEqual(sanitizeError(once), once);
  assert.equal(sanitizeError(once, { maxMessageLength: 10 }).message.length, 10);
});

test('AC-02: malformed and primitive inputs are safe and never throw', () => {
  assert.deepEqual(sanitizeError(null), { name: 'Error', message: '' });
  assert.deepEqual(sanitizeError(undefined), { name: 'Error', message: '' });
  assert.deepEqual(sanitizeError('plain failure'), { name: 'Error', message: 'plain failure' });
  assert.deepEqual(sanitizeError(42), { name: 'Error', message: '42' });
  assert.deepEqual(sanitizeError(true), { name: 'Error', message: 'true' });
  const hostile = {};
  Object.defineProperty(hostile, 'message', {
    get() {
      throw new Error('boom');
    },
  });
  Object.defineProperty(hostile, 'config', {
    enumerable: true,
    get() {
      throw new Error('config boom');
    },
  });
  const sanitized = sanitizeError(hostile);
  assert.equal(sanitized.name, 'Error');
  assert.equal('config' in sanitized, false);
  const weird = { message: 'ok', code: 'short_code', status: 1.5, feishu_code: 'nope' };
  assert.deepEqual(sanitizeError(weird), { name: 'Error', message: 'ok', code: 'short_code' });
  assert.equal(sanitizeError({ message: 'x', statusCode: 503 }).status, 503);
  assert.equal(
    sanitizeError({ message: 'x', response: { data: { code: 12345 } } }).feishu_code,
    12345,
  );
  assert.equal(isErrorLike(hostile), false);
  assert.equal(isErrorLike({ config: {}, headers: {} }), true);
  assert.equal(isErrorLike({ plain: true }), false);
});

test('AC-01/AC-02: logger safeJson and createLogger delegate errors through the whitelist', () => {
  const secret = 'app-secret-value';
  const error = axiosErrorLike();
  const json = safeJson({ error, note: 'ok' }, { secrets: [secret] });
  for (const leaked of ['sk-secret', secret, 'Authorization', 'config', 'headers', 'stack']) {
    assert.equal(json.includes(leaked), false, leaked);
  }
  const parsed = JSON.parse(json);
  assert.deepEqual(Object.keys(parsed.error).sort(), [
    'code',
    'feishu_code',
    'message',
    'name',
    'status',
  ]);
  assert.equal(parsed.error.message.includes('sk-secret'), false);

  const lines = [];
  const sink = { debug: (l) => lines.push(l), info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const logger = createLogger({ level: 'debug', sink, now: () => 't', secrets: [secret] });
  logger.error('failed', { error, nested: { error: axiosErrorLike() } });
  const output = lines.join('\n');
  assert.equal(output.includes('sk-secret'), false);
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes('Authorization'), false);
  assert.equal(output.includes('stack'), false);
  assert.match(output, /\[REDACTED\]/);
});

test('AC-01: sanitizeLogFields maps plain fields and sanitizes nested errors/objects', () => {
  const error = axiosErrorLike();
  const fields = sanitizeLogFields(
    {
      message_id: 'om_1',
      error,
      count: 3,
      ok: true,
      nested: { token: 'plain', error },
    },
    { secrets: ['app-secret-value'] },
  );
  assert.equal(fields.message_id, 'om_1');
  assert.equal(fields.count, 3);
  assert.equal(fields.ok, true);
  assert.equal(fields.error.name, 'AxiosError');
  assert.equal('config' in fields.error, false);
  assert.equal('config' in fields.nested.error, false);
  assert.equal(JSON.stringify(fields).includes('sk-secret'), false);
  assert.equal(JSON.stringify(fields).includes('app-secret-value'), false);
});
