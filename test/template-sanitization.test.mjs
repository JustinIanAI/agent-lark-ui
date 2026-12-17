import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compilePrReviewInput,
  getPrReviewSchema,
  validateTemplateInput,
} from '../src/templates/pr-review.mjs';
import {
  assertMultilineClean,
  assertSingleLineClean,
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateSchemaLiteral,
  sanitizeTemplateText,
  sanitizeTemplateUrl,
} from '../src/templates/sanitize.mjs';

test('sanitizeTemplateText: configured-first overlap, built-ins, URL scanning', () => {
  const whole = 'prefixSecret token=abc suffixSecret';
  assert.equal(sanitizeTemplateText(whole, [whole]), '[REDACTED]');
  const secrets = ['prefixSecret', 'suffixSecret'];
  const snapshot = [...secrets];
  const fragmented = sanitizeTemplateText(whole, secrets);
  assert.equal(fragmented.includes('prefixSecret'), false);
  assert.equal(fragmented.includes('suffixSecret'), false);
  assert.match(fragmented, /\[REDACTED\]/);
  assert.deepEqual(secrets, snapshot);

  const encoded = sanitizeTemplateText(
    'prefix%53ecret token=abc suffix%53ecret',
    secrets,
  );
  assert.equal(encoded.includes('prefixSecret'), false);
  assert.equal(encoded.includes('suffixSecret'), false);
  assert.equal(/%53ecret/i.test(encoded), false);
  assert.match(encoded, /\[REDACTED\]/);

  assert.equal(sanitizeTemplateText('Bearer abc.def.ghi', []), '[REDACTED]');
  assert.equal(
    sanitizeTemplateText('password: hunter2 and api_key=xyz', []),
    '[REDACTED] and [REDACTED]',
  );
  assert.equal(sanitizeTemplateText('', ['secret']), '');
  assert.equal(sanitizeTemplateText('plain', undefined), 'plain');
  assert.equal(sanitizeTemplateText('secret', 'secret'), 'secret');
  assert.equal(
    sanitizeTemplateText('https://x.test/a?q=token=abc', []),
    'https://x.test/a?q=[REDACTED]',
  );

  const clean = 'see https://example.test/path?a=1#section-2 ok';
  assert.equal(sanitizeTemplateText(clean, []), clean);
  assert.equal(
    sanitizeTemplateText(clean, ['unrelated-secret-value']),
    clean,
  );
  for (const unsafe of [
    'https://user:pass@x.test/a',
    'https://x.test/a?token=abc',
    'https://x.test/a#access_token=abc',
    'https://x.test/a#id_token=abc',
    'https://x.test/a#signature=abc',
    `https://x.test/r?next=${encodeURIComponent('https://y.test/a?secret=1')}`,
    'https://[unparseable',
  ]) {
    assert.equal(
      sanitizeTemplateText(`prefix ${unsafe} suffix`, []),
      'prefix [REDACTED] suffix',
      unsafe,
    );
  }
});

test('sanitizeTemplateUrl: structured URL domain and free-text fallback', () => {
  const clean = 'https://github.com/acme/service/pull/7';
  assert.equal(sanitizeTemplateUrl(clean, []), clean);
  assert.equal(
    sanitizeTemplateUrl('https://example.test/p?a=1#section-2', [
      'unrelated-secret',
    ]),
    'https://example.test/p?a=1#section-2',
  );
  assert.equal(
    sanitizeTemplateUrl(
      'https://user:pass@x.test/a?keep=1&token=t&api_key=k#access_token=a&section',
      [],
    ),
    'https://x.test/a?keep=1#section',
  );
  assert.equal(
    sanitizeTemplateUrl(
      'https://u:p@x.test/a#id_token=a&signature=s',
      [],
    ),
    'https://x.test/a',
  );

  const nested = sanitizeTemplateUrl(
    `https://x.test/r?keep=1&next=${encodeURIComponent(
      'https://u:p@y.test/a?secret=1&ok=2',
    )}`,
    [],
  );
  assert.equal(nested.includes('u:p'), false);
  assert.equal(nested.includes('secret=1'), false);
  assert.equal(nested.includes('keep=1'), true);

  assert.equal(
    sanitizeTemplateUrl('https://x.test/a?q=my%20secret', ['my secret']),
    'https://x.test/a?q=REDACTED',
  );
  assert.equal(
    sanitizeTemplateUrl('https://user:my%20secret@x.test/a', ['my secret']),
    'https://x.test/a',
  );
  assert.equal(
    sanitizeTemplateUrl('token=literal-secret', []),
    '[REDACTED]',
  );
  assert.equal(
    sanitizeTemplateUrl('ftp://example.test/?token=abc', []),
    'ftp://example.test/?[REDACTED]',
  );
});

test('sanitizeTemplateSchemaLiteral: configured-secret scrub only', () => {
  const schemaUrl = 'https://json-schema.org/draft/2020-12/schema';
  assert.equal(sanitizeTemplateSchemaLiteral(schemaUrl, []), schemaUrl);
  assert.equal(
    sanitizeTemplateSchemaLiteral(schemaUrl, ['unrelated secret']),
    schemaUrl,
  );
  assert.equal(
    sanitizeTemplateSchemaLiteral(schemaUrl, ['draft/2020-12']),
    'https://json-schema.org/[REDACTED]/schema',
  );
  assert.equal(
    sanitizeTemplateSchemaLiteral('https://x.test/?token=abc', []),
    'https://x.test/?token=abc',
  );
});

test('sanitizeTemplatePayload: domain-aware bounded deep copy and normalization', () => {
  const source = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    url: 'https://user:p@x.test/a?token=1&ok=2#section',
    redirect_url: 'https://x.test/a?keep=1&next=https%3A%2F%2Fy.test%2F%3Fsecret%3D1',
    bad_url: 'token=literal-secret',
    text: 'clean https://example.test/a#section and\nline\r\nnext\u0000end\tkeep',
    passwordKey: 'top-secret-value',
  };
  const copy = sanitizeTemplatePayload(source, ['top-secret-value']);
  assert.notEqual(copy, source);
  assert.notEqual(copy.text, source.text);
  assert.equal(copy.$schema, source.$schema);
  assert.equal(copy.url, 'https://x.test/a?ok=2#section');
  assert.equal(copy.redirect_url, 'https://x.test/a?keep=1&next=https%3A%2F%2Fy.test%2F');
  assert.equal(copy.bad_url, '[REDACTED]');
  assert.equal(
    copy.text,
    'clean https://example.test/a#section and\nline\nnext end\tkeep',
  );
  assert.equal(copy.passwordKey, '[REDACTED]');
  assert.equal(copy['passwordKey'], source.passwordKey && '[REDACTED]');
  assert.equal(source.url, 'https://user:p@x.test/a?token=1&ok=2#section');
  assert.equal(source.text.includes('\r'), true);

  const clean = { a: 1, b: true, c: null, d: [1, 'x'] };
  assert.deepEqual(sanitizeTemplatePayload(clean, []), clean);
  assert.notEqual(sanitizeTemplatePayload(clean, []), clean);

  let cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => sanitizeTemplatePayload(cyclic, []));
  const sparse = [];
  sparse[1] = 'x';
  assert.throws(() => sanitizeTemplatePayload(sparse, []));
  assert.throws(() => sanitizeTemplatePayload(undefined, []));
  assert.throws(() => sanitizeTemplatePayload(() => {}, []));
  assert.throws(() => sanitizeTemplatePayload(new Date(), []));

  let depth16 = 'leaf';
  for (let i = 0; i < 16; i += 1) depth16 = { next: depth16 };
  assert.doesNotThrow(() => sanitizeTemplatePayload(depth16, []));
  let depth17 = { next: depth16 };
  assert.throws(() => sanitizeTemplatePayload(depth17, []));

  const keyScrubbed = sanitizeTemplatePayload(
    { mysecret_url: 'https://x.test/a?token=1', mysecret: 'x' },
    ['mysecret'],
  );
  assert.deepEqual(keyScrubbed, {
    '[REDACTED]_url': 'https://x.test/a',
    '[REDACTED]': 'x',
  });

  const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
  const sanitizedPolluted = sanitizeTemplatePayload(polluted, []);
  assert.equal({}.polluted, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(sanitizedPolluted, '__proto__'),
    true,
  );
});

test('sanitizeTemplateDiagnostic: single-line scrub, controls, safe truncation', () => {
  const secret = 'diag secret value';
  const input = `token=abc\nhttps://x.test/a?token=1\t${secret}\u0000 end`;
  const out = sanitizeTemplateDiagnostic(input, [secret]);
  assert.equal(out.includes(secret), false);
  assert.equal(out.includes('token=abc'), false);
  assert.equal(out.includes('https://'), false);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(out), false);
  assert.equal(out.trim(), out);
  assert.ok(out.length <= 300);

  const long = sanitizeTemplateDiagnostic('x'.repeat(500), [], 300);
  assert.equal(long.length, 300);
  const emoji = sanitizeTemplateDiagnostic(`a${'😀'.repeat(20)}`, [], 10);
  assert.ok(emoji.length <= 10);
  assert.equal(/[\ud800-\udbff]$/.test(emoji), false);
  assert.equal(sanitizeTemplateDiagnostic(null, []), '');
});

test('assertSingleLineClean / assertMultilineClean enforce the control matrix', () => {
  assert.equal(assertSingleLineClean('plain'), true);
  for (const ch of ['\u0000', '\t', '\n', '\r', '\u001f', '\u007f', '\u0085', '\u009f']) {
    assert.throws(() => assertSingleLineClean(`a${ch}b`));
  }
  assert.equal(assertMultilineClean('line1\nline2\tcell'), true);
  assert.throws(() => assertMultilineClean('line1\r\nline2'));
  assert.throws(() => assertMultilineClean('a\u0000b'));
  assert.throws(() => assertMultilineClean('a\u000bk'));
  assert.throws(() => assertMultilineClean('a\u009fb'));
  assert.throws(() => assertSingleLineClean(null));
  assert.throws(() => assertMultilineClean(null));
});
