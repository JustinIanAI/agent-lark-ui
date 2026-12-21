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

test('AC-01: Digest and multi-parameter Authorization headers redact scheme, parameters, and JSON values idempotently', () => {
  const digest =
    'Digest username="Mufasa", realm="testrealm@host.com", nonce="n-123", uri="/dir/index.html", response="r-456", qop=auth, nc=00000001, cnonce="0a4f113b"';
  const cases = [
    {
      label: 'Digest',
      text: `Authorization: ${digest}`,
      expected: 'Authorization: [REDACTED]',
      forbidden: [
        'Digest',
        'Mufasa',
        'realm',
        'testrealm@host.com',
        'nonce',
        'n-123',
        'uri',
        '/dir/index.html',
        'response',
        'r-456',
        'qop',
        'cnonce',
      ],
    },
    {
      label: 'Negotiate',
      text: 'Authorization: Negotiate YIIF...==',
      expected: 'Authorization: [REDACTED]',
      forbidden: ['Negotiate', 'YIIF'],
    },
    {
      label: 'AWS4',
      text: 'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261221/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=deadbeef',
      expected: 'Authorization: [REDACTED]',
      forbidden: [
        'AWS4-HMAC-SHA256',
        'Credential',
        'AKIAIOSFODNN7EXAMPLE',
        'SignedHeaders',
        'Signature',
        'deadbeef',
      ],
    },
    {
      label: 'Basic',
      text: 'Authorization: Basic dXNlcjpwYXNz',
      expected: 'Authorization: [REDACTED]',
      forbidden: ['Basic', 'dXNlcjpwYXNz'],
    },
    {
      label: 'Bearer',
      text: 'Authorization: Bearer sk-secret',
      expected: 'Authorization: [REDACTED]',
      forbidden: ['Bearer', 'sk-secret'],
    },
    {
      label: 'lowercase',
      text: 'authorization=Digest abc123',
      expected: 'authorization=[REDACTED]',
      forbidden: ['Digest', 'abc123'],
    },
  ];
  for (const { label, text, expected, forbidden } of cases) {
    const once = sanitizeError(new Error(text));
    assert.equal(once.message, expected, label);
    for (const token of forbidden) {
      assert.equal(once.message.includes(token), false, `${label}: ${token}`);
    }
    assert.match(once.message, /\[REDACTED\]/);
    assert.deepEqual(sanitizeError(new Error(once.message)), once, `${label}: idempotent`);
  }
  assert.equal(
    sanitizeError(new Error(`Authorization: ${digest}`)).message,
    'Authorization: [REDACTED]',
  );

  const multiLine = sanitizeError(
    new Error(`Authorization: ${digest}\nX-Next: keep`),
  );
  assert.equal(multiLine.message, 'Authorization: [REDACTED]\nX-Next: keep');

  const jsonText = JSON.stringify({ Authorization: digest, note: 'keep' });
  const jsonOnce = sanitizeError(new Error(jsonText));
  assert.deepEqual(JSON.parse(jsonOnce.message), {
    Authorization: '[REDACTED]',
    note: 'keep',
  });
  for (const token of ['Digest', 'Mufasa', 'realm', 'nonce', 'response', 'r-456']) {
    assert.equal(jsonOnce.message.includes(token), false, `json: ${token}`);
  }
  assert.deepEqual(sanitizeError(new Error(jsonOnce.message)), jsonOnce);
});

test('AC-01: quoted credential assignments keep clean JSON and quote style idempotently', () => {
  const jsonMessage = JSON.stringify({
    access_token: 'at-123',
    tenant_access_token: 'tat-456',
    user_access_token: 'uat-789',
    refresh_token: 'rt-000',
    app_secret: 'sec-111',
    token: 'tok-222',
    secret: 's3cr3t',
    note: 'keep me',
  });
  const once = sanitizeError(new Error(jsonMessage));
  const parsed = JSON.parse(once.message);
  assert.equal(parsed.note, 'keep me');
  for (const key of [
    'access_token',
    'tenant_access_token',
    'user_access_token',
    'refresh_token',
    'app_secret',
    'token',
    'secret',
  ]) {
    assert.equal(parsed[key], '[REDACTED]', key);
  }
  for (const leaked of [
    'at-123',
    'tat-456',
    'uat-789',
    'rt-000',
    'sec-111',
    'tok-222',
    's3cr3t',
  ]) {
    assert.equal(once.message.includes(leaked), false, leaked);
  }
  assert.deepEqual(sanitizeError(new Error(once.message)), once);
  assert.deepEqual(sanitizeError(once), once);
  assert.equal(
    sanitizeError(new Error('{"tenant_access_token":"tat-123"}')).message,
    '{"tenant_access_token":"[REDACTED]"}',
  );

  const quoted = "'app_secret': 'app secret value', \"access_token\": \"at with spaces\"";
  const quotedOnce = sanitizeError(new Error(quoted));
  assert.equal(
    quotedOnce.message,
    "'app_secret': '[REDACTED]', \"access_token\": \"[REDACTED]\"",
  );
  assert.deepEqual(sanitizeError(new Error(quotedOnce.message)), quotedOnce);
  assert.equal(
    sanitizeError(new Error('tenant_access_token=tat-999')).message,
    'tenant_access_token=[REDACTED]',
  );
});

test('AC-01: logger safeJson and createLogger redact Digest and JSON-quoted credentials idempotently', () => {
  const digest =
    'Digest username="Mufasa", realm="testrealm@host.com", nonce="n-123", uri="/dir/index.html", response="r-456"';
  const quotedJson = JSON.stringify({
    tenant_access_token: 'tat-123',
    access_token: 'at-456',
    app_secret: 'app-789',
    refresh_token: 'rt-000',
    note: 'keep',
  });
  const forbidden = [
    'Digest',
    'Mufasa',
    'testrealm@host.com',
    'n-123',
    'r-456',
    'tat-123',
    'at-456',
    'app-789',
    'rt-000',
  ];
  for (const [label, message] of [
    ['digest', `Authorization: ${digest}`],
    ['quoted-json', quotedJson],
  ]) {
    const error = new Error(message);
    const sanitized = sanitizeError(error);
    for (const token of forbidden) {
      assert.equal(sanitized.message.includes(token), false, `${label}: ${token}`);
    }
    assert.equal(sanitized.message.includes('[REDACTED]'), true, label);

    const json = safeJson({ error, note: 'keep' });
    for (const token of forbidden) {
      assert.equal(json.includes(token), false, `${label} safeJson: ${token}`);
    }
    const parsed = JSON.parse(json);
    assert.equal(parsed.note, 'keep');
    assert.deepEqual(parsed.error, sanitized);
    assert.deepEqual(sanitizeError(parsed.error), parsed.error, `${label}: logger idempotent`);

    const lines = [];
    const sink = {
      debug: (line) => lines.push(line),
      info: (line) => lines.push(line),
      warn: (line) => lines.push(line),
      error: (line) => lines.push(line),
    };
    const logger = createLogger({ level: 'debug', sink, now: () => 't' });
    logger.error('failed', { error, nested: { error } });
    const output = lines[0];
    for (const token of forbidden) {
      assert.equal(output.includes(token), false, `${label} createLogger: ${token}`);
    }
    assert.match(output, /\[REDACTED\]/);
    const fieldsJson = output.slice(output.indexOf('failed ') + 'failed '.length);
    const fields = JSON.parse(fieldsJson);
    assert.deepEqual(fields.error, sanitized);
    assert.deepEqual(fields.nested.error, sanitized);
    assert.deepEqual(sanitizeError(fields.error), fields.error);
    logger.error('failed', { error, nested: { error } });
    assert.equal(lines[1], lines[0], `${label}: createLogger repeat identical`);
  }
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

test('AC-01: unquoted Authorization values stop at diagnostics, JSON siblings and outer quotes', () => {
  const diagnostic = sanitizeError(
    new Error('Error: authorization: denied; request_id=req_123; status=401'),
  );
  assert.equal(
    diagnostic.message,
    'Error: authorization: [REDACTED]; request_id=req_123; status=401',
  );
  assert.equal(diagnostic.message.includes('denied'), false);
  assert.deepEqual(sanitizeError(new Error(diagnostic.message)), diagnostic);

  const quotedJson = sanitizeError(
    new Error('{"note":"authorization: see docs","keep":"yes"}'),
  );
  assert.equal(
    quotedJson.message,
    '{"note":"authorization: [REDACTED]","keep":"yes"}',
  );
  assert.deepEqual(JSON.parse(quotedJson.message), {
    note: 'authorization: [REDACTED]',
    keep: 'yes',
  });
  assert.equal(quotedJson.message.includes('see docs'), false);
  assert.deepEqual(sanitizeError(new Error(quotedJson.message)), quotedJson);

  const nullJson = sanitizeError(
    new Error('{"authorization": null, "keep": "yes"}'),
  );
  assert.equal(
    nullJson.message,
    '{"authorization": [REDACTED], "keep": "yes"}',
  );
  assert.equal(nullJson.message.includes(', "keep": "yes"}'), true);
  assert.equal(nullJson.message.includes('null'), false);
  assert.deepEqual(sanitizeError(new Error(nullJson.message)), nullJson);
});

test('AC-01: AWS4-HMAC-SHA256 SignedHeaders first-param and long semicolon lists redact through Signature', () => {
  const longSignedHeaders = [
    'accept',
    'accept-encoding',
    'content-length',
    'content-type',
    'host',
    'x-amz-content-sha256',
    'x-amz-date',
  ].join(';');
  const cases = [
    `Authorization: AWS4-HMAC-SHA256 Credential=AKIA/20261221/us-east-1/s3/aws4_request, SignedHeaders=${longSignedHeaders}, Signature=deadbeef1234`,
    'Authorization: AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date, Signature=deadbeef1234',
  ];
  for (const text of cases) {
    const once = sanitizeError(new Error(text));
    assert.equal(once.message, 'Authorization: [REDACTED]', text);
    for (const token of [
      'AWS4-HMAC-SHA256',
      'Credential',
      'AKIA/20261221',
      'SignedHeaders',
      'accept',
      'x-amz-content-sha256',
      'host',
      'x-amz-date',
      'Signature',
      'deadbeef1234',
    ]) {
      assert.equal(once.message.includes(token), false, `${token}: ${once.message}`);
    }
    assert.deepEqual(sanitizeError(new Error(once.message)), once);
  }

  const manyHeaders = Array.from(
    { length: 4000 },
    (_, index) => `x-signed-header-${index}`,
  ).join(';');
  const performanceInput = `Authorization: AWS4-HMAC-SHA256 SignedHeaders=${manyHeaders}, Signature=deadbeef5678`;
  const started = Date.now();
  const timed = sanitizeError(new Error(performanceInput));
  const elapsed = Date.now() - started;
  assert.equal(timed.message, 'Authorization: [REDACTED]');
  assert.equal(timed.message.includes('deadbeef5678'), false);
  assert.equal(timed.message.includes('x-signed-header'), false);
  assert.ok(elapsed < 2000, `redaction took ${elapsed}ms`);
  assert.deepEqual(sanitizeError(new Error(timed.message)), timed);
});

test('AC-01: quoted credentials immediately after a scheme are fully redacted without breaking N2 boundaries', () => {
  const cases = [
    ['Authorization: Bearer "secret-token"', 'Authorization: [REDACTED]', ['Bearer', 'secret-token']],
    ['Authorization: Basic "dXNlcjpwYXNz"', 'Authorization: [REDACTED]', ['Basic', 'dXNlcjpwYXNz']],
    ['Authorization: CustomScheme "secret-token"', 'Authorization: [REDACTED]', ['CustomScheme', 'secret-token']],
    ["Authorization: Bearer 'secret-token'", 'Authorization: [REDACTED]', ['Bearer', 'secret-token']],
    ["Authorization: Basic 'dXNlcjpwYXNz'", 'Authorization: [REDACTED]', ['Basic', 'dXNlcjpwYXNz']],
    ["Authorization: CustomScheme 'secret-token'", 'Authorization: [REDACTED]', ['CustomScheme', 'secret-token']],
  ];
  for (const [text, expected, forbidden] of cases) {
    const once = sanitizeError(new Error(text));
    assert.equal(once.message, expected, text);
    for (const token of forbidden) {
      assert.equal(once.message.includes(token), false, `${text}: ${token}`);
    }
    assert.deepEqual(sanitizeError(new Error(once.message)), once, `${text}: idempotent`);
  }

  // Quoted credential followed by unrelated diagnostics keeps the suffix.
  const withSuffix = sanitizeError(
    new Error('Authorization: Bearer "secret-token"; request_id=req_123; status=401'),
  );
  assert.equal(
    withSuffix.message,
    'Authorization: [REDACTED]; request_id=req_123; status=401',
  );
  assert.deepEqual(sanitizeError(new Error(withSuffix.message)), withSuffix);
});
