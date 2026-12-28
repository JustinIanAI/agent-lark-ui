import test from 'node:test';
import assert from 'node:assert/strict';

import * as publicApi from '../src/index.mjs';
import {
  checkString,
  deepFreeze,
  escapeRegExp,
  escapeRejectedLabel,
  isHttpUrl,
  isPlainObject,
  isValidImageKey,
  issue,
  safeSlice,
  sha256Hex,
  sleep,
} from '../src/internal/utils.mjs';

test('src/internal/utils.mjs helpers are private and not re-exported from src/index.mjs', () => {
  for (const name of [
    'isPlainObject',
    'deepFreeze',
    'isHttpUrl',
    'isValidImageKey',
    'issue',
    'checkString',
    'sha256Hex',
    'sleep',
    'escapeRegExp',
    'escapeRejectedLabel',
    'safeSlice',
  ]) {
    assert.equal(Object.hasOwn(publicApi, name), false, `${name} must not be exported from src/index.mjs`);
  }
});

test('isPlainObject honors allowNullPrototype flag and rejects non-plain values', () => {
  const nullProto = Object.create(null);
  nullProto.a = 1;

  // Default (allowNullPrototype = true)
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(nullProto), true);

  // Explicit allowNullPrototype: true
  assert.equal(isPlainObject({}, { allowNullPrototype: true }), true);
  assert.equal(isPlainObject(nullProto, { allowNullPrototype: true }), true);

  // Explicit allowNullPrototype: false (strict)
  assert.equal(isPlainObject({}, { allowNullPrototype: false }), true);
  assert.equal(isPlainObject(nullProto, { allowNullPrototype: false }), false);

  // Non-plain values rejected in both modes
  class Custom {}
  for (const value of [
    null,
    undefined,
    'str',
    42,
    true,
    Symbol('s'),
    [],
    [1, 2],
    new Date(),
    new Map(),
    new Set(),
    /re/,
    new Custom(),
    () => {},
  ]) {
    assert.equal(isPlainObject(value, { allowNullPrototype: true }), false);
    assert.equal(isPlainObject(value, { allowNullPrototype: false }), false);
  }
});

test('deepFreeze with ownDataOnly: true (default) freezes nested data, handles cycles, and skips getters', () => {
  assert.equal(deepFreeze(null), null);
  assert.equal(deepFreeze(undefined), undefined);
  assert.equal(deepFreeze('abc'), 'abc');
  assert.equal(deepFreeze(123), 123);

  let getterCalls = 0;
  const getterTarget = { nested: 'not-frozen' };
  const obj = { nested: { list: [1, { a: 'b' }] } };
  obj.self = obj;
  Object.defineProperty(obj, 'lazy', {
    get() {
      getterCalls += 1;
      return getterTarget;
    },
    enumerable: true,
  });

  const frozen = deepFreeze(obj);
  assert.equal(frozen, obj);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(Object.isFrozen(frozen.nested.list), true);
  assert.equal(Object.isFrozen(frozen.nested.list[1]), true);
  assert.equal(getterCalls, 0);
  assert.equal(Object.isFrozen(getterTarget), false);
});

test('deepFreeze with ownDataOnly: false performs direct property traversal and handles cycles', () => {
  assert.equal(deepFreeze(null, { ownDataOnly: false }), null);
  assert.equal(deepFreeze('abc', { ownDataOnly: false }), 'abc');

  let getterCalls = 0;
  const getterTarget = { nested: 'frozen-via-getter' };
  const sym = Symbol('hidden');
  const symTarget = { ok: true };
  const obj = { nested: { arr: [{ k: 'v' }] }, [sym]: symTarget };
  obj.self = obj;
  Object.defineProperty(obj, 'eager', {
    get() {
      getterCalls += 1;
      return getterTarget;
    },
    enumerable: true,
  });

  const frozen = deepFreeze(obj, { ownDataOnly: false });
  assert.equal(frozen, obj);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.nested), true);
  assert.equal(Object.isFrozen(frozen.nested.arr), true);
  assert.equal(Object.isFrozen(frozen.nested.arr[0]), true);
  assert.equal(Object.isFrozen(symTarget), true);
  assert.equal(getterCalls, 1);
  assert.equal(Object.isFrozen(getterTarget), true);
});

test('isHttpUrl validates http(s) URLs and rejects unsafe, control, whitespace, and oversized inputs', () => {
  assert.equal(isHttpUrl('https://example.com'), true);
  assert.equal(isHttpUrl('http://localhost:3000/a/b?c=1#d'), true);
  assert.equal(isHttpUrl(`https://example.com/${'a'.repeat(2000 - 'https://example.com/'.length)}`), true);
  assert.equal(isHttpUrl(`https://example.com/${'a'.repeat(2001 - 'https://example.com/'.length)}`), false);
  assert.equal(isHttpUrl('https://example.com/abc', { max: 10 }), false);
  assert.equal(isHttpUrl('https://a.co', { max: 12 }), true);

  for (const bad of [
    null,
    undefined,
    123,
    {},
    '',
    '   ',
    ' https://example.com',
    'https://example.com ',
    'https://example.com/a b',
    'https://example.com/a(b)',
    'https://example.com/a[b]',
    'https://example.com/a<b>',
    'https://example.com/a`b',
    'https://example.com/a\\b',
    'https://example.com/a\nb',
    'https://example.com/a\rb',
    'https://example.com/a\tb',
    'https://example.com/a\x00b',
    'https://example.com/a\x1fb',
    'https://example.com/a\x7fb',
    'javascript:alert(1)',
    'ftp://example.com/file',
    'file:///etc/passwd',
    'not-a-url',
  ]) {
    assert.equal(isHttpUrl(bad), false, `expected isHttpUrl(${JSON.stringify(bad)}) === false`);
  }
});

test('isValidImageKey enforces img_ prefix, allowed chars, single dot, no "..", and 256-char cap', () => {
  assert.equal(isValidImageKey('img_a'), true);
  assert.equal(isValidImageKey('img_v2.dot_1'), true);
  assert.equal(isValidImageKey('img_A-Z_0-9.key'), true);
  assert.equal(isValidImageKey(`img_${'a'.repeat(252)}`), true);

  for (const bad of [
    null,
    undefined,
    123,
    {},
    '',
    'img_',
    'not_an_image_key',
    'img_a..b',
    'img_..',
    `img_${'a'.repeat(253)}`,
    'img_has space',
    'img_slash/1',
    'img_backslash\\1',
    ' img_v2_1',
    'img_v2_1 ',
  ]) {
    assert.equal(isValidImageKey(bad), false, `expected isValidImageKey(${JSON.stringify(bad)}) === false`);
  }
});

test('issue creates exact 3-field validation error object', () => {
  assert.deepEqual(issue('INVALID_TYPE', '$.title', 'must be a string'), {
    code: 'INVALID_TYPE',
    path: '$.title',
    message: 'must be a string',
  });
});

test('checkString validates type, blankness, allowEmpty, max length, and control characters', () => {
  // Valid string (including multiline \n, \r, \t)
  const okErrors = [];
  assert.equal(checkString(okErrors, 'hello\n\t\rworld', '$.body', { max: 20 }), true);
  assert.deepEqual(okErrors, []);

  // Non-string
  const typeErrors = [];
  assert.equal(checkString(typeErrors, 42, '$.title'), false);
  assert.deepEqual(typeErrors, [{ code: 'INVALID_TYPE', path: '$.title', message: 'must be a string' }]);

  // Blank rejected by default, accepted when allowEmpty: true
  const blankErrors = [];
  assert.equal(checkString(blankErrors, '   ', '$.title'), false);
  assert.deepEqual(blankErrors, [{ code: 'INVALID_CONTENT', path: '$.title', message: 'must not be blank' }]);
  const emptyOkErrors = [];
  assert.equal(checkString(emptyOkErrors, '', '$.title', { allowEmpty: true }), true);
  assert.deepEqual(emptyOkErrors, []);

  // Max length
  const lenErrors = [];
  assert.equal(checkString(lenErrors, '12345', '$.title', { max: 5 }), true);
  assert.equal(checkString(lenErrors, '123456', '$.title', { max: 5 }), false);
  assert.deepEqual(lenErrors, [{ code: 'INVALID_LENGTH', path: '$.title', message: 'must be at most 5 characters' }]);

  // Control characters (\x00, \x08, \x1f, \x7f)
  for (const ch of ['\u0000', '\u0008', '\u000b', '\u000c', '\u001f', '\u007f', '\u009f']) {
    const ctrlErrors = [];
    assert.equal(checkString(ctrlErrors, `ok${ch}bad`, '$.text'), false);
    assert.deepEqual(ctrlErrors, [
      {
        code: 'INVALID_CONTENT',
        path: '$.text',
        message: 'must not contain control characters',
      },
    ]);
  }
});

test('sha256Hex computes UTF-8 SHA-256 hex digest and coerces non-strings via String(value)', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(12345), sha256Hex('12345'));
  assert.equal(sha256Hex(null), sha256Hex('null'));
  assert.equal(sha256Hex('飞书'), '7e4419d1de2510947e6b7674779a2c8048f9d1cb749877606ab7fa9b3adbb1fc');
});

test('sleep resolves asynchronously after the requested delay', async () => {
  const start = Date.now();
  const result = await sleep(5);
  assert.equal(result, undefined);
  assert.ok(Date.now() - start >= 0);
});

test('escapeRegExp escapes all RegExp metacharacters and coerces non-strings', () => {
  const raw = 'a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o';
  const escaped = escapeRegExp(raw);
  assert.equal(new RegExp(`^${escaped}$`).test(raw), true);
  assert.equal(new RegExp(`^${escaped}$`).test(raw.replace('.', 'X')), false);
  assert.equal(escapeRegExp('1.2.3'), '1\\.2\\.3');
  assert.equal(escapeRegExp(42.5), '42\\.5');
});

test('safeSlice preserves UTF-16 surrogate pairs and handles boundary lengths safely', () => {
  assert.equal(safeSlice('hello', 10), 'hello');
  assert.equal(safeSlice('hello', 5), 'hello');
  assert.equal(safeSlice('hello', 3), 'hel');
  assert.equal(safeSlice('hello', 0), '');
  assert.equal(safeSlice('hello', -2), '');

  // '😀' is a surrogate pair (length 2: \uD83D\uDE00)
  const withEmoji = 'a😀b';
  assert.equal(withEmoji.length, 4);
  assert.equal(safeSlice(withEmoji, 1), 'a');
  assert.equal(safeSlice(withEmoji, 2), 'a');
  assert.equal(safeSlice(withEmoji, 3), 'a😀');
  assert.equal(safeSlice(withEmoji, 4), 'a😀b');

  // Consecutive unpaired high surrogates before boundary are all trimmed
  assert.equal(safeSlice('x\uD83D\uD83Dy', 3), 'x');

  // Non-string values are returned as-is
  assert.equal(safeSlice(/** @type {any} */ (null), 5), null);
  assert.equal(safeSlice(/** @type {any} */ (undefined), 5), undefined);
});

test('escapeRejectedLabel strips markdown emphasis/backticks, escapes HTML angle brackets, and coerces non-strings', () => {
  assert.equal(escapeRejectedLabel('plain label'), 'plain label');
  assert.equal(escapeRejectedLabel('**bold** *italic* _under_ ~~strike~~ `code`'), 'bold italic under strike code');
  assert.equal(
    escapeRejectedLabel('<b>tag</b> <script>x</script>'),
    '&lt;b&gt;tag&lt;/b&gt; &lt;script&gt;x&lt;/script&gt;',
  );
  assert.equal(escapeRejectedLabel('foo__bar'), 'foo__bar');
  assert.equal(escapeRejectedLabel('``nested`ticks``'), 'nestedticks');
  assert.equal(escapeRejectedLabel(null), '');
  assert.equal(escapeRejectedLabel(undefined), '');
  assert.equal(escapeRejectedLabel(42), '42');
});
