import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileTemplate,
  createTemplateCatalog,
} from '../src/templates/index.mjs';
import {
  compilePrReviewInput,
  getPrReviewSchema,
  validateTemplateInput,
} from '../src/templates/pr-review.mjs';
import {
  assertMultilineClean,
  assertSingleLineClean,
  getSanitizeTelemetry,
  isTemplatePayloadSanitized,
  normalizeTemplateSecrets,
  sanitizeTemplateDiagnostic,
  sanitizeTemplatePayload,
  sanitizeTemplateSchemaLiteral,
  sanitizeTemplateText,
  sanitizeTemplateUrl,
} from '../src/templates/sanitize.mjs';
import { attachAuthorizationBadgeToCard } from '../src/hitl-card.mjs';
import { applyIntentToCard } from '../src/decision-pipeline.mjs';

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

test('sanitizeTemplatePayload hoists marker computation to at most once per invocation on 650+ leaf pr-review payload', () => {
  const base = getPrReviewSchema().minimal_example;
  const richInput = {
    ...base,
    checks: Array.from({ length: 8 }, (_, index) => ({
      name: `check-${index}`,
      status: 'passed',
      detail: `Passed suite ${index} with 0 warnings`,
    })),
    risks: Array.from(
      { length: 5 },
      (_, index) => `Risk ${index}: covered by regression suite`,
    ),
    change_highlights: Array.from({ length: 8 }, (_, index) => ({
      module: `src/mod-${index}.mjs`,
      summary: `Hoisted marker selection in module ${index}`,
    })),
    review_links: Array.from({ length: 4 }, (_, index) => ({
      label: `Artifact ${index}`,
      url: `https://github.com/acme/service/pull/42/files#diff-${index}`,
    })),
  };

  // Fresh unique secrets ensure cold marker computation is measured.
  const freshSecrets = [
    'hoist-marker-secret-alpha-001',
    'hoist-marker-secret-beta-002',
    'hoist-marker-secret-gamma-003',
  ];

  const beforeCompile = getSanitizeTelemetry();
  const compiled = compileTemplate('pr-review', richInput, {
    secrets: freshSecrets,
  });
  const afterCompile = getSanitizeTelemetry();

  assert.equal(compiled.ok, true);
  assert.equal(
    afterCompile.payloadSanitizePassCount - beforeCompile.payloadSanitizePassCount,
    1,
    'compileTemplate must run sanitizeTemplatePayload once (not twice across BaseDecisionTemplate and finalizeCompileResult)',
  );
  assert.ok(
    afterCompile.markerCandidatesComputeCount -
      beforeCompile.markerCandidatesComputeCount <=
      1,
    'compileTemplate must compute marker candidates at most once for a secret set',
  );

  // Verify non-aliasing clone semantics between elements and card.body.elements.
  assert.notEqual(compiled.elements, compiled.card.body.elements);
  assert.deepEqual(compiled.elements, compiled.card.body.elements);
  compiled.elements[0].content = 'mutated-local-copy';
  assert.notEqual(
    compiled.card.body.elements[0].content,
    'mutated-local-copy',
  );

  // Direct sanitizeTemplatePayload on a 650+ leaf payload with brand-new secrets
  // must compute marker candidates at most once across all string values and keys.
  const directSecrets = [
    'direct-payload-secret-1-xyz',
    'direct-payload-secret-2-xyz',
    'direct-payload-secret-3-xyz',
  ];
  const beforeDirect = getSanitizeTelemetry();
  const resanitized = sanitizeTemplatePayload(compiled, directSecrets);
  const afterDirect = getSanitizeTelemetry();
  assert.equal(
    afterDirect.markerCandidatesComputeCount -
      beforeDirect.markerCandidatesComputeCount,
    1,
    'sanitizeTemplatePayload must call markerCandidatesFor at most once per invocation',
  );
  assert.equal(isTemplatePayloadSanitized(resanitized, directSecrets), true);
});

test('sanitization stamps are invisible, cover subtrees, and invalidate on secret supersets, mutations, and external unstamped outputs', () => {
  const secrets = ['stamp-sec-alpha', 'stamp-sec-beta'];
  const compiled = compileTemplate(
    'pr-review',
    getPrReviewSchema().minimal_example,
    { secrets },
  );
  assert.equal(compiled.ok, true);

  // Stamps must never leak into Object.keys, Symbols, or JSON output.
  assert.equal(Object.getOwnPropertySymbols(compiled).length, 0);
  assert.equal(Object.getOwnPropertySymbols(compiled.card).length, 0);
  assert.equal(Object.getOwnPropertySymbols(compiled.request).length, 0);
  assert.equal(JSON.stringify(compiled).includes('stamp-sec-alpha'), false);

  // Exact and subset secret lists satisfy the stamp.
  assert.equal(isTemplatePayloadSanitized(compiled, secrets), true);
  assert.equal(isTemplatePayloadSanitized(compiled.request, ['stamp-sec-alpha']), true);
  assert.equal(isTemplatePayloadSanitized(compiled.card, []), true);
  assert.equal(isTemplatePayloadSanitized(compiled.blocks, secrets), true);

  // Superset secrets invalidate the stamp.
  assert.equal(
    isTemplatePayloadSanitized(compiled, [...secrets, 'stamp-sec-gamma']),
    false,
  );
  assert.equal(
    isTemplatePayloadSanitized(compiled.card, [...secrets, 'stamp-sec-gamma']),
    false,
  );

  // Object replacement/mutation invalidates the stamp.
  assert.equal(isTemplatePayloadSanitized({ ...compiled.request }, secrets), false);
  assert.equal(
    isTemplatePayloadSanitized(attachAuthorizationBadgeToCard(compiled.card), secrets),
    false,
  );
  assert.equal(
    isTemplatePayloadSanitized(applyIntentToCard(compiled.card, 'warning'), secrets),
    false,
  );

  // Unstamped object returned from an external template still gets full sanitization.
  const catalog = createTemplateCatalog({
    external: [
      {
        name: 'unstamped-ext-test',
        compile() {
          return {
            ok: true,
            request: {
              request_id: 'req_ext_unstamped_1',
              source_bot: 'ext-bot',
              kind: 'approval',
              title: 'External stamp-sec-alpha title',
              summary: 'External summary',
            },
            card: {
              schema: '2.0',
              header: {
                template: 'blue',
                title: { tag: 'plain_text', content: 'External card' },
              },
              body: {
                elements: [
                  { tag: 'markdown', content: 'Leaks stamp-sec-beta here' },
                ],
              },
            },
          };
        },
      },
    ],
  });
  const extResult = catalog.compileTemplate('unstamped-ext-test', {}, { secrets });
  assert.equal(extResult.ok, true);
  assert.equal(extResult.request.title.includes('stamp-sec-alpha'), false);
  assert.equal(JSON.stringify(extResult.card).includes('stamp-sec-beta'), false);
  assert.equal(isTemplatePayloadSanitized(extResult, secrets), true);

  // Marker collision fallback when a secret matches "[REDACTED]" or "RED".
  const colliding = sanitizeTemplatePayload(
    { text: 'value with [REDACTED] and RED secret' },
    ['[REDACTED]', 'RED'],
  );
  assert.equal(colliding.text.includes('[REDACTED]'), false);
  assert.equal(colliding.text.includes('RED'), false);
  assert.ok(colliding.text.includes('[REMOVED]'));
});
