import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIN_CHUNK_LIMIT,
  appendTrailingBlocks,
  buildCard,
  buildComparisonTable,
  checkSparseArray,
  chunkMarkdown,
  compileError,
  contextSecrets,
  deepFreeze,
  ensureTechOptionalText,
  ensureTechText,
  errorEntry,
  isHttpUrl,
  isPlainObject,
  missingEntry,
  normalizeMultiline,
  optionalStringList,
  optionalText,
  protocolHint,
  readOwnData,
  repairTechStringList,
  requiredStringList,
  requiredText,
  safeTechIdentifier,
  safeUniqueOptionName,
  sanitizeDiagnostics,
  sanitizeInputValue,
  scanForbiddenKeys,
  truncateText,
  validateDecision,
  validateSourceBot,
} from '../src/templates/shared.mjs';

test('isPlainObject distinguishes plain objects from arrays, primitives and instances', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(undefined), false);
  assert.equal(isPlainObject('str'), false);
  assert.equal(isPlainObject(42), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject(new Map()), false);
});

test('missingEntry and errorEntry produce exact diagnostic shapes', () => {
  assert.deepEqual(missingEntry('title', 'is required', 'Provide title.'), {
    field: 'title',
    why: 'is required',
    hint: 'Provide title.',
  });
  assert.deepEqual(errorEntry('title', 'INVALID_TYPE', 'must be a string', 'Provide title.'), {
    field: 'title',
    code: 'INVALID_TYPE',
    why: 'must be a string',
    hint: 'Provide title.',
  });
});

test('readOwnData distinguishes own data, missing, inherited, and accessor properties without invoking getters', () => {
  assert.deepEqual(readOwnData({ a: 1 }, 'a'), { present: true, accessor: false, value: 1 });
  assert.deepEqual(readOwnData({ a: undefined }, 'a'), { present: true, accessor: false, value: undefined });
  assert.deepEqual(readOwnData({}, 'missing'), { present: false, value: undefined });

  const inherited = Object.create({ a: 'from-proto' });
  assert.deepEqual(readOwnData(inherited, 'a'), { present: false, value: undefined });

  let getterCalled = false;
  const withGetter = Object.defineProperty({}, 'secret', {
    get() {
      getterCalled = true;
      return 'boom';
    },
    enumerable: true,
  });
  assert.deepEqual(readOwnData(withGetter, 'secret'), { present: true, accessor: true, value: undefined });
  assert.equal(getterCalled, false);
});

test('contextSecrets reads own data secrets without invoking getters or prototype properties', () => {
  assert.deepEqual(contextSecrets(null), []);
  assert.deepEqual(contextSecrets(undefined), []);
  assert.deepEqual(contextSecrets('nope'), []);
  assert.deepEqual(contextSecrets({}), []);
  assert.deepEqual(contextSecrets({ secrets: ['s1', 's1', '', 's2'] }), ['s1', 's2']);

  let getterCalled = false;
  const withGetter = Object.defineProperty({}, 'secrets', {
    get() {
      getterCalled = true;
      return ['should-not-read'];
    },
    enumerable: true,
  });
  assert.deepEqual(contextSecrets(withGetter), []);
  assert.equal(getterCalled, false);

  const inherited = Object.create({ secrets: ['proto-secret'] });
  assert.deepEqual(contextSecrets(inherited), []);
});

test('truncateText preserves short text and truncates over max with ellipsis', () => {
  assert.equal(truncateText('hello', 5), 'hello');
  assert.equal(truncateText('hello', 10), 'hello');
  assert.equal(truncateText('hello world', 6), 'hello…');
});

test('deepFreeze recursively freezes nested structures, handles cycles, and skips getters', () => {
  assert.equal(deepFreeze(null), null);
  assert.equal(deepFreeze('abc'), 'abc');

  let getterCalled = false;
  const obj = { nested: { list: [1, { a: 'b' }] } };
  obj.self = obj;
  Object.defineProperty(obj, 'lazy', {
    get() {
      getterCalled = true;
      return { x: 1 };
    },
    enumerable: true,
  });

  const frozen = deepFreeze(obj);
  assert.equal(frozen, obj);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(Object.isFrozen(frozen.nested.list), true);
  assert.equal(Object.isFrozen(frozen.nested.list[1]), true);
  assert.equal(getterCalled, false);
});

test('normalizeMultiline normalizes CRLF and CR to LF and passes non-strings through', () => {
  assert.equal(normalizeMultiline('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(normalizeMultiline(123), 123);
  assert.equal(normalizeMultiline(null), null);
});

test('chunkMarkdown respects limit, prefers newline boundaries, and avoids splitting surrogates', () => {
  assert.deepEqual(chunkMarkdown('short', 10), ['short']);

  const multiline = 'line1\nline2\nline3\nline4';
  const chunks = chunkMarkdown(multiline, 12);
  assert.equal(chunks.join(''), multiline);
  assert.ok(chunks.every((c) => c.length <= 12));
  assert.ok(chunks[0].endsWith('\n'));

  // Emoji surrogate pair at boundary (index 3-4)
  const withEmoji = 'abc😀def';
  const emojiChunks = chunkMarkdown(withEmoji, 4);
  assert.equal(emojiChunks.join(''), withEmoji);
  assert.equal(emojiChunks[0], 'abc');
  assert.equal(emojiChunks[1], '😀de');
  assert.equal(emojiChunks[2], 'f');

  // Optional minLimit guard (used by pr-review composer with MIN_CHUNK_LIMIT = 16)
  assert.equal(MIN_CHUNK_LIMIT, 16);
  const longText = 'A'.repeat(40);
  assert.deepEqual(chunkMarkdown(longText, MIN_CHUNK_LIMIT - 1, { minLimit: MIN_CHUNK_LIMIT }), [longText]);
  const splitAtMin = chunkMarkdown(longText, MIN_CHUNK_LIMIT, {
    minLimit: MIN_CHUNK_LIMIT,
  });
  assert.equal(splitAtMin.join(''), longText);
  assert.ok(splitAtMin.length > 1);
  assert.ok(splitAtMin.every((c) => c.length > 0 && c.length <= MIN_CHUNK_LIMIT));
});

test('isHttpUrl validates http(s) URLs, rejects unsafe/control characters, and honors max option', () => {
  assert.equal(isHttpUrl('https://example.com/a/b?c=1'), true);
  assert.equal(isHttpUrl('http://localhost:3000/path'), true);
  assert.equal(isHttpUrl(123), false);
  assert.equal(isHttpUrl(''), false);
  assert.equal(isHttpUrl(' https://example.com '), false);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('ftp://example.com/file'), false);
  assert.equal(isHttpUrl('https://example.com/a(b)'), false);
  assert.equal(isHttpUrl('https://example.com/a\nb'), false);
  assert.equal(isHttpUrl('https://example.com/a\x00b'), false);
  assert.equal(isHttpUrl('https://example.com/long', { max: 10 }), false);
});

test('sanitizeInputValue supports sanitizeKeys flag while preserving default raw keys', () => {
  const secrets = ['TOPSECRET'];
  const input = {
    key_TOPSECRET: 'val_TOPSECRET',
    nested: [{ inner_TOPSECRET: 'ok_TOPSECRET' }],
    num: 42,
  };

  const defaultResult = sanitizeInputValue(input, secrets);
  assert.ok(Object.prototype.hasOwnProperty.call(defaultResult, 'key_TOPSECRET'));
  assert.equal(defaultResult['key_TOPSECRET'], 'val_[REDACTED]');
  assert.ok(Object.prototype.hasOwnProperty.call(defaultResult.nested[0], 'inner_TOPSECRET'));
  assert.equal(defaultResult.nested[0]['inner_TOPSECRET'], 'ok_[REDACTED]');
  assert.equal(defaultResult.num, 42);

  const sanitizedKeysResult = sanitizeInputValue(input, secrets, {
    sanitizeKeys: true,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(sanitizedKeysResult, 'key_TOPSECRET'), false);
  assert.equal(sanitizedKeysResult['key_[REDACTED]'], 'val_[REDACTED]');
  assert.equal(sanitizedKeysResult.nested[0]['inner_[REDACTED]'], 'ok_[REDACTED]');

  // Sparse array holes are preserved without throwing
  const sparse = [];
  sparse[2] = 'TOPSECRET';
  const sparseOut = sanitizeInputValue(sparse, secrets);
  assert.equal(0 in sparseOut, false);
  assert.equal(sparseOut[2], '[REDACTED]');
});

test('scanForbiddenKeys detects forbidden keys recursively across objects and arrays', () => {
  const obj = Object.create(null);
  obj.constructor = 'bad';
  obj.nested = [JSON.parse('{"__proto__":{"polluted":true}}')];
  obj.self = obj;
  const errors = [];
  scanForbiddenKeys(obj, '$', errors);
  assert.equal(errors.length, 2);
  assert.equal(errors[0].code, 'FORBIDDEN_KEY');
  assert.equal(errors[0].field, '$');
  assert.equal(errors[1].code, 'FORBIDDEN_KEY');
  assert.equal(errors[1].field, 'nested[0]');
});

test('checkSparseArray flags holes and ignores dense arrays and non-arrays', () => {
  const errors = [];
  checkSparseArray(errors, 'not-array', 'items');
  checkSparseArray(errors, ['a', 'b'], 'items');
  assert.equal(errors.length, 0);

  const sparse = ['a'];
  sparse[2] = 'c';
  checkSparseArray(errors, sparse, 'items');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].field, 'items[1]');
  assert.equal(errors[0].code, 'SPARSE_ARRAY');
});

test('protocolHint returns field-specific hints and supports custom allowInputHint', () => {
  assert.match(protocolHint('options'), /2-4 approval options/);
  assert.match(protocolHint('images'), /at most 5 images/);
  assert.match(protocolHint('tables'), /at most 3 valid TableSpec/);
  assert.match(protocolHint('expires_at'), /ISO-8601/);
  assert.match(protocolHint('urgency'), /normal, warning, critical/);
  assert.match(protocolHint('goal_id'), /non-empty string or null/);
  assert.match(protocolHint('item_id'), /string, number or null/);
  assert.equal(protocolHint('allow_input'), 'Use a boolean; true opts into the remark form on desktop.');
  assert.equal(
    protocolHint('allow_input', {
      allowInputHint: 'Custom allow_input hint.',
    }),
    'Custom allow_input hint.',
  );
  assert.match(protocolHint('unknown_field'), /agent_hitl_v1/);
});

test('requiredText validates presence, type, blank, length, control chars, pattern, and trim', () => {
  const missing = [];
  assert.equal(requiredText(missing, undefined, 'f', { max: 10, hint: 'h' }), null);
  assert.equal(requiredText(missing, 123, 'f', { max: 10, hint: 'h' }), null);
  assert.equal(requiredText(missing, '   ', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(requiredText(missing, '12345678901', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(requiredText(missing, 'a\nb', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(
    requiredText(missing, 'a\x00b', 'f', {
      max: 10,
      hint: 'h',
      singleLine: false,
      multiline: true,
    }),
    null,
  );
  assert.equal(
    requiredText(missing, 'bad!', 'f', {
      max: 10,
      hint: 'h',
      pattern: /^[a-z]+$/,
      patternWhy: 'letters only',
    }),
    null,
  );
  assert.equal(missing.length, 7);
  assert.equal(missing[6].why, 'letters only');

  assert.equal(requiredText(missing, '  ok  ', 'f', { max: 10, hint: 'h' }), 'ok');
  assert.equal(requiredText(missing, '  ok  ', 'f', { max: 10, hint: 'h', trim: false }), '  ok  ');
  assert.equal(
    requiredText(missing, 'line1\nline2', 'f', {
      max: 20,
      hint: 'h',
      singleLine: false,
      multiline: true,
    }),
    'line1\nline2',
  );
});

test('optionalText supports undefined passthrough, minLength, pattern, and patternWhy', () => {
  const errors = [];
  assert.equal(optionalText(errors, undefined, 'f', { max: 10, hint: 'h' }), undefined);
  assert.equal(errors.length, 0);

  assert.equal(optionalText(errors, 42, 'f', { max: 10, hint: 'h' }), null);
  assert.equal(optionalText(errors, '   ', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(optionalText(errors, '   ', 'f', { max: 10, hint: 'h', minLength: 0 }), '');
  assert.equal(optionalText(errors, '12345678901', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(optionalText(errors, 'a\nb', 'f', { max: 10, hint: 'h' }), null);
  assert.equal(
    optionalText(errors, 'bad!', 'f', {
      max: 10,
      hint: 'h',
      pattern: /^[a-z]+$/,
      patternWhy: 'must be lowercase',
    }),
    null,
  );
  assert.equal(errors[errors.length - 1].code, 'INVALID_CONTENT');
  assert.equal(errors[errors.length - 1].why, 'must be lowercase');

  assert.equal(
    optionalText(errors, ' valid ', 'f', {
      max: 10,
      hint: 'h',
      pattern: /^\s*[a-z]+\s*$/,
    }),
    'valid',
  );
});

test('optionalStringList and requiredStringList validate arrays, holes, limits, and items', () => {
  const optErrors = [];
  assert.deepEqual(
    optionalStringList(optErrors, 'not-array', 'risks', {
      maxItems: 2,
      maxItem: 5,
      hint: 'h',
    }),
    [],
  );
  assert.equal(optErrors[0].code, 'INVALID_TYPE');

  const optErrors2 = [];
  const mixed = [' ok ', '', 123, '123456', 'a\nb'];
  const out = optionalStringList(optErrors2, mixed, 'risks', {
    maxItems: 2,
    maxItem: 5,
    hint: 'h',
  });
  assert.deepEqual(out, ['ok']);
  assert.ok(optErrors2.some((e) => e.code === 'INVALID_LENGTH' && e.field === 'risks'));
  assert.ok(optErrors2.some((e) => e.field === 'risks[1]'));
  assert.ok(optErrors2.some((e) => e.field === 'risks[2]'));
  assert.ok(optErrors2.some((e) => e.field === 'risks[3]'));
  assert.ok(optErrors2.some((e) => e.field === 'risks[4]'));

  const reqMissing = [];
  const reqErrors = [];
  assert.deepEqual(
    requiredStringList(reqMissing, reqErrors, null, 'steps', {
      maxItems: 2,
      maxItem: 5,
      hint: 'h',
    }),
    [],
  );
  assert.equal(reqMissing[0].why, 'must be an array');

  const reqMissing2 = [];
  const reqErrors2 = [];
  const sparseReq = [' ok '];
  sparseReq[2] = '123456';
  assert.deepEqual(
    requiredStringList(reqMissing2, reqErrors2, sparseReq, 'steps', {
      maxItems: 5,
      maxItem: 5,
      hint: 'h',
    }),
    ['ok'],
  );
  assert.equal(reqErrors2[0].code, 'SPARSE_ARRAY');
  assert.equal(reqMissing2[0].field, 'steps[2]');
});

test('validateSourceBot handles alias, exampleBot hint, and checkOwnProperty option', () => {
  const missing = [];
  assert.equal(validateSourceBot({}, missing), null);
  assert.equal(missing[0].field, 'source_bot');

  const missingLong = [];
  assert.equal(
    validateSourceBot({ source_bot: 'a'.repeat(65) }, missingLong, {
      exampleBot: 'deploy-bot',
    }),
    null,
  );
  assert.match(missingLong[0].hint, /"deploy-bot"/);

  assert.equal(validateSourceBot({ source_agent: ' bot-1 ' }, []), 'bot-1');

  // checkOwnProperty: true treats explicit source_bot: undefined as missing source_bot
  const ownMissing = [];
  assert.equal(
    validateSourceBot({ source_bot: undefined, source_agent: 'fallback-agent' }, ownMissing, {
      checkOwnProperty: true,
    }),
    null,
  );
  assert.equal(ownMissing.length, 1);

  // checkOwnProperty: false falls back to source_agent when source_bot is undefined
  assert.equal(
    validateSourceBot({ source_bot: undefined, source_agent: 'fallback-agent' }, [], { checkOwnProperty: false }),
    'fallback-agent',
  );
});

test('sanitizeDiagnostics respects redactTemplate option flag', () => {
  const secrets = ['SECRET_TPL'];
  const withoutRedact = sanitizeDiagnostics(
    {
      ok: false,
      template: 'tpl_SECRET_TPL',
      missing: [{ field: 'f_SECRET_TPL', why: 'w_SECRET_TPL', hint: 'h_SECRET_TPL' }],
      errors: [
        {
          field: 'e_SECRET_TPL',
          code: 'C_SECRET_TPL',
          why: 'w_SECRET_TPL',
          hint: 'h_SECRET_TPL',
        },
      ],
    },
    secrets,
  );
  assert.equal(withoutRedact.template, 'tpl_SECRET_TPL');
  assert.equal(withoutRedact.missing[0].why, 'w_[REDACTED]');
  assert.equal(withoutRedact.errors[0].code, 'C_[REDACTED]');

  const withRedact = sanitizeDiagnostics(
    {
      ok: false,
      template: 'tpl_SECRET_TPL',
      missing: [],
      errors: [],
    },
    secrets,
    { redactTemplate: true },
  );
  assert.equal(withRedact.template, 'tpl_[REDACTED]');
});

test('buildCard produces Card 2.0 with titlePrefix and header template', () => {
  const request = {
    source_bot: 'release-bot',
    title: 'Deploy v2.0',
    urgency: 'warning',
    kind: 'approval',
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
  };
  const blocks = [{ type: 'summary', markdown: 'Ready to deploy.' }];
  const warnings = [];
  const card = buildCard(request, blocks, {
    titlePrefix: 'Release Approval',
    warnings,
  });
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.config, { width_mode: 'fill', update_multi: true });
  assert.equal(card.header.title.content, '[Release Approval · release-bot] Deploy v2.0');
  assert.ok(Array.isArray(card.body.elements));
  assert.ok(card.body.elements.length > 0);
  assert.ok(Array.isArray(warnings));
});

test('compileError formats structured error with templateName, field, and redactTemplate option', () => {
  const secrets = ['S_TOK'];
  const errDefault = compileError('tpl_S_TOK', secrets, 'failed S_TOK');
  assert.equal(errDefault.ok, false);
  assert.equal(errDefault.code, 'TEMPLATE_COMPILE_ERROR');
  assert.equal(errDefault.template, 'tpl_S_TOK');
  assert.equal(errDefault.errors[0].field, '$');
  assert.equal(errDefault.errors[0].code, 'COMPILE_ERROR');
  assert.equal(errDefault.errors[0].why, 'failed [REDACTED]');

  const errCustom = compileError('tpl_S_TOK', secrets, 'bad subject', 'SECRET_IN_SUBJECT', 'decision.id', {
    redactTemplate: true,
  });
  assert.equal(errCustom.template, 'tpl_[REDACTED]');
  assert.equal(errCustom.errors[0].field, 'decision.id');
  assert.equal(errCustom.errors[0].code, 'SECRET_IN_SUBJECT');
});

test('safeTechIdentifier picks first secret-free seed matching pattern', () => {
  const pattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  assert.equal(safeTechIdentifier([], ['seed-1', 'seed-2'], pattern, 32, 'id-'), 'seed-1');
  assert.equal(safeTechIdentifier(['seed-1'], ['seed-1', 'seed-2'], pattern, 32, 'id-'), 'seed-2');
  const generated = safeTechIdentifier(['seed-1'], ['seed-1'], pattern, 16, 'id-');
  assert.ok(pattern.test(generated));
  assert.notEqual(generated, 'seed-1');
});

test('ensureTechText, ensureTechOptionalText, and repairTechStringList repair invalid fields', () => {
  const obj = { title: '   ', opt: 'bad\nline', list: ['', 'valid', 'too-long-item'] };
  ensureTechText(obj, 'title', 20, [], ['Fallback title']);
  assert.equal(obj.title, 'Fallback title');

  ensureTechOptionalText(obj, 'opt', 20, []);
  assert.equal(obj.opt, 'Sanitized detail.');

  const untouched = { opt: undefined };
  ensureTechOptionalText(untouched, 'opt', 20, []);
  assert.equal(untouched.opt, undefined);

  repairTechStringList(obj, 'list', 2, 10, [], 'Safe item');
  assert.deepEqual(obj.list, ['Safe item', 'valid']);
});

test('validateDecision validates structure, parameterized templateName/exampleId, revision, and url', () => {
  const missingNull = [];
  const errorsNull = [];
  assert.equal(
    validateDecision(null, missingNull, errorsNull, { templateName: 'tech-decision', exampleId: 'TD-001' }),
    null,
  );
  assert.deepEqual(
    missingNull.map((entry) => entry.field),
    ['decision', 'decision.id', 'decision.title'],
  );
  assert.equal(missingNull[0].why, 'is required');

  const missingArray = [];
  assert.equal(
    validateDecision([], missingArray, [], { templateName: 'execution-blocked', exampleId: 'EB-001' }),
    null,
  );
  assert.equal(missingArray[0].why, 'must be a plain object');

  const missingFields = [];
  const errorsFields = [];
  assert.equal(
    validateDecision(
      {
        id: '-bad',
        title: '   ',
        revision: '-bad-rev',
        url: 'javascript:alert(1)',
        extra_key: true,
      },
      missingFields,
      errorsFields,
      { templateName: 'info-request', exampleId: 'IR-001' },
    ),
    null,
  );
  assert.ok(missingFields.some((entry) => entry.field === 'decision.id' && entry.hint.includes('"IR-001"')));
  assert.ok(missingFields.some((entry) => entry.field === 'decision.title'));
  assert.ok(
    errorsFields.some(
      (entry) => entry.code === 'UNKNOWN_FIELD' && entry.why === 'is not part of info-request.decision',
    ),
  );
  assert.ok(errorsFields.some((entry) => entry.field === 'decision.revision' && entry.code === 'INVALID_CONTENT'));
  assert.ok(errorsFields.some((entry) => entry.field === 'decision.url' && entry.code === 'INVALID_URL'));

  const urlTypeErrors = [];
  const partialValid = validateDecision(
    { id: 'RC-001', title: '  Allocate GPUs  ', revision: 'v2', url: 123 },
    [],
    urlTypeErrors,
    { templateName: 'resource-coordination', exampleId: 'RC-001' },
  );
  assert.deepEqual(partialValid, { id: 'RC-001', title: 'Allocate GPUs', revision: 'v2' });
  assert.equal(urlTypeErrors[0].code, 'INVALID_TYPE');

  const validErrors = [];
  const validMissing = [];
  const normalized = validateDecision(
    { id: 'EB-001', title: '  Fix pipeline  ', revision: 'r1', url: 'https://example.com/eb/1' },
    validMissing,
    validErrors,
    { templateName: 'execution-blocked', exampleId: 'EB-001' },
  );
  assert.deepEqual(validMissing, []);
  assert.deepEqual(validErrors, []);
  assert.deepEqual(normalized, {
    id: 'EB-001',
    title: 'Fix pipeline',
    revision: 'r1',
    url: 'https://example.com/eb/1',
  });
});

test('appendTrailingBlocks appends chunked evidence, images, and tables in order', () => {
  const blocks = [{ type: 'summary', markdown: 'Initial' }];
  const table = { title: 'Metrics', columns: [{ name: 'k', display_name: 'K' }], rows: [{ k: 'v' }] };
  const result = appendTrailingBlocks(blocks, {
    evidenceMarkdown: 'line1\nline2\nline3\nline4',
    request: {
      images: [{ img_key: 'img_1' }, { img_key: 'img_2', alt: 'Chart' }],
      tables: [table],
    },
    chunkLimit: 12,
  });

  assert.equal(result, blocks);
  assert.equal(blocks[0].type, 'summary');
  const collapsibles = blocks.filter((b) => b.type === 'collapsible');
  assert.equal(collapsibles.length, 2);
  assert.equal(collapsibles[0].title, '查看完整证据 (1/2)');
  assert.equal(collapsibles[1].title, '查看完整证据 (2/2)');
  assert.equal(collapsibles[0].expanded, false);
  assert.equal(collapsibles.map((c) => c.markdown).join(''), 'line1\nline2\nline3\nline4');

  const images = blocks.filter((b) => b.type === 'image');
  assert.deepEqual(images, [
    { type: 'image', img_key: 'img_1' },
    { type: 'image', img_key: 'img_2', alt: 'Chart' },
  ]);
  assert.deepEqual(blocks[blocks.length - 1], { type: 'table', table });

  // Single-chunk evidence and absent optional arrays
  const single = appendTrailingBlocks([], { evidenceMarkdown: 'short', request: {}, chunkLimit: 100 });
  assert.deepEqual(single, [{ type: 'collapsible', title: '查看完整证据', expanded: false, markdown: 'short' }]);

  // Null evidence and null request leave blocks untouched
  const empty = appendTrailingBlocks([], { evidenceMarkdown: null, request: null });
  assert.deepEqual(empty, []);
});

test('safeUniqueOptionName picks safe seeds, skips secrets/duplicates, and deduplicates generated names', () => {
  const opts = { seedPrefixes: ['Alternative', 'Option'], fallbackPrefix: 'Option', maxLength: 120 };
  assert.equal(safeUniqueOptionName([], new Set(), 0, opts), 'Alternative A');
  assert.equal(safeUniqueOptionName([], new Set(['Alternative A']), 0, opts), 'Option A');
  assert.equal(safeUniqueOptionName(['Alternative'], new Set(), 0, opts), 'Option A');

  // Both seeds blocked by secrets -> falls back to secret-free generated name
  const generated = safeUniqueOptionName(['Alternative', 'Option'], new Set(), 0, opts);
  assert.ok(typeof generated === 'string' && generated.length > 0 && generated.length <= 120);
  assert.equal(generated.includes('Alternative'), false);
  assert.equal(generated.includes('Option'), false);

  // Deduplicates when generated candidate is already used
  const used = new Set(['Alternative A', 'Option A', generated]);
  const deduped = safeUniqueOptionName(['Alternative', 'Option'], used, 0, opts);
  assert.notEqual(deduped, generated);
  assert.equal(used.has(deduped), false);
});

test('buildComparisonTable builds standard risk column and optional includeCost risk_cost column', () => {
  const minimal = buildComparisonTable([{ name: 'Plan A', pros: ['Fast'], cons: ['Manual'] }], {
    title: '解除阻塞方案对比',
  });
  assert.equal(minimal.title, '解除阻塞方案对比');
  assert.deepEqual(
    minimal.columns.map((c) => c.name),
    ['option', 'pros', 'cons'],
  );
  assert.deepEqual(minimal.rows, [{ option: 'Plan A', pros: '- Fast', cons: '- Manual' }]);

  const withRisk = buildComparisonTable(
    [
      { name: 'Plan A', summary: 'Quick fix', pros: ['Fast'], cons: ['Debt'], risk: 'Low' },
      { name: 'Plan B', pros: ['Clean'], cons: ['Slow'] },
    ],
    { title: '分配方案对比' },
  );
  assert.deepEqual(
    withRisk.columns.map((c) => c.name),
    ['option', 'summary', 'pros', 'cons', 'risk'],
  );
  assert.deepEqual(withRisk.rows[0], {
    option: 'Plan A',
    summary: 'Quick fix',
    pros: '- Fast',
    cons: '- Debt',
    risk: 'Low',
  });
  assert.equal(withRisk.rows[1].summary, '');
  assert.equal(withRisk.rows[1].risk, '');

  const withCost = buildComparisonTable(
    [
      { name: 'Alt A', summary: 'Keep', pros: ['Zero migration'], cons: ['Coupled'], risk: 'Medium', cost: '1d' },
      { name: 'Alt B', pros: ['Clean'], cons: ['Refactor'], cost: '3d' },
    ],
    { title: '方案对比', includeCost: true },
  );
  assert.deepEqual(
    withCost.columns.map((c) => c.name),
    ['option', 'summary', 'pros', 'cons', 'risk_cost'],
  );
  assert.equal(withCost.columns[4].display_name, '风险 / 成本');
  assert.equal(withCost.rows[0].risk_cost, '风险：Medium\n成本：1d');
  assert.equal(withCost.rows[1].risk_cost, '成本：3d');
});
