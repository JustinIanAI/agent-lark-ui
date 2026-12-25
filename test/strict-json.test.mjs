import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseStrictJson } from '../src/templates/strict-json.mjs';

const SAFE_CODE_SET = new Set(['INVALID_JSON', 'DUPLICATE_KEY', 'FORBIDDEN_KEY', 'MAX_DEPTH', 'INVALID_UNICODE']);

function ok(text, options) {
  const result = parseStrictJson(text, options);
  assert.equal(result.ok, true, `expected ok for ${JSON.stringify(text)}: ${JSON.stringify(result)}`);
  return result.value;
}

function fail(text, code, options) {
  const result = parseStrictJson(text, options);
  assert.equal(result.ok, false, `expected failure for ${JSON.stringify(text)}`);
  assert.equal(result.code, code, `unexpected code for ${JSON.stringify(text)}: ${JSON.stringify(result)}`);
  assert.equal(typeof result.field, 'string');
  assert.ok(result.field.startsWith('$'));
  assert.equal(typeof result.why, 'string');
  assert.ok(result.why.length > 0);
  return result;
}

test('parses valid JSON values into null-prototype containers', () => {
  const value = ok('{"a":1,"b":-2.5,"c":true,"d":false,"e":null,"f":[1,2,3],"g":{"h":"x"}}');
  assert.equal(Object.getPrototypeOf(value), null);
  assert.deepEqual(Object.keys(value), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
  assert.equal(value.a, 1);
  assert.equal(value.b, -2.5);
  assert.equal(value.c, true);
  assert.equal(value.d, false);
  assert.equal(value.e, null);
  assert.ok(Array.isArray(value.f));
  assert.equal(value.f.length, 3);
  assert.equal(Object.getPrototypeOf(value.g), null);
  assert.equal(value.g.h, 'x');

  assert.equal(ok('[]').length, 0);
  assert.equal(Object.keys(ok('{}')).length, 0);
  assert.equal(ok(' \t\r\n {"a" : [ true , null ] } \n ').a[0], true);
  assert.equal(ok('"plain"'), 'plain');
  assert.equal(ok('42'), 42);
  assert.equal(ok('true'), true);
  assert.equal(ok('null'), null);
});

test('honors default depth 32 and custom maxDepth', () => {
  const nested32 = `${'['.repeat(32)}0${']'.repeat(32)}`;
  ok(nested32);
  const nested33 = `${'['.repeat(33)}0${']'.repeat(33)}`;
  fail(nested33, 'MAX_DEPTH');

  const object32 = `${'{"a":'.repeat(32)}1${'}'.repeat(32)}`;
  ok(object32);
  const object33 = `${'{"a":'.repeat(33)}1${'}'.repeat(33)}`;
  fail(object33, 'MAX_DEPTH');

  ok('{"a":[1]}', { maxDepth: 2 });
  fail('{"a":[{"b":1}]}', 'MAX_DEPTH', { maxDepth: 2 });
  ok('{"a":1}', { maxDepth: 1 });
  fail('{"a":{}}', 'MAX_DEPTH', { maxDepth: 1 });
  fail('{"a":1}', 'MAX_DEPTH', { maxDepth: 0 });

  const deep40 = `${'{"x":'.repeat(40)}[]${'}'.repeat(40)}`;
  const result = fail(deep40, 'MAX_DEPTH');
  assert.equal(result.field.startsWith('$'), true);
});

test('rejects malformed JSON syntax without throwing', () => {
  const malformed = [
    '',
    '   ',
    '\n\t ',
    '{"a":1} trailing',
    '{"a":1}{"b":2}',
    '1 2',
    '// comment\n{}',
    '{"a":1 // comment\n}',
    '{"a":/* c */1}',
    '{"a":1,}',
    '[1,]',
    "{'a':1}",
    '{a:1}',
    '{"a":01}',
    '{"a":+1}',
    '{"a":.5}',
    '{"a":1.}',
    '{"a":1e}',
    '{"a":NaN}',
    '{"a":Infinity}',
    '{"a":-Infinity}',
    'undefined',
    'True',
    '{"a":"\\x41"}',
    '{"a":"\\u12"}',
    '{"a":"\\uZZZZ"}',
    '{"a":"\\u123"}',
    '{"a":"line\nbreak"}',
    '{"a":"tab\tchar"}',
    '{"a":"nul\u0000char"}',
    '{"a":1,,"b":2}',
    '{"a"}',
    '{"a":}',
    '[1 2]',
    '{"a":"unterminated}',
    '{"a":1',
    '[-]',
    '[- 1]',
    '[1e+]',
    '{,}',
    '[',
    ']',
    '{',
    '}',
    '/',
  ];
  for (const text of malformed) {
    const result = fail(text, 'INVALID_JSON');
    assert.ok(result.field.startsWith('$'));
    assert.ok(result.why.length > 0);
  }
  // An escaped forward slash is valid JSON.
  assert.equal(ok('{"a":"x\\/y"}').a, 'x/y');
});

test('rejects BOM and non-string input safely', () => {
  fail('﻿{}', 'INVALID_JSON');
  fail('﻿[]', 'INVALID_JSON');
  for (const input of [undefined, null, 42, {}, [], () => {}]) {
    const result = parseStrictJson(input);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INVALID_JSON');
    assert.equal(result.field, '$');
  }
});

test('rejects duplicate keys at root and nested with sanitized field path', () => {
  const root = fail('{"a":1,"a":2}', 'DUPLICATE_KEY');
  assert.equal(root.field, '$.a');

  const nested = fail('{"outer":{"inner":1,"inner":2}}', 'DUPLICATE_KEY');
  assert.equal(nested.field, '$.outer.inner');

  const inArray = fail('{"items":[{"k":1,"k":2}]}', 'DUPLICATE_KEY');
  assert.equal(inArray.field, '$.items[0].k');

  // Escaped spelling resolving to the same decoded key is a duplicate.
  const escaped = fail('{"a":1,"\\u0061":2}', 'DUPLICATE_KEY');
  assert.equal(escaped.field, '$.a');

  const unsafe = fail('{"secr3t key!":1,"secr3t key!":2}', 'DUPLICATE_KEY');
  assert.equal(unsafe.field, '$.[?]');
  assert.equal(JSON.stringify(unsafe).includes('secr3t'), false);

  const nestedUnsafe = fail('[{"ok":1},{"b@d key":1,"b@d key":2}]', 'DUPLICATE_KEY');
  assert.equal(nestedUnsafe.field, '$[1].[?]');
  assert.equal(JSON.stringify(nestedUnsafe).includes('b@d'), false);
});

test('rejects forbidden keys at every depth including escaped forms', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const root = fail(`{"${key}":1}`, 'FORBIDDEN_KEY');
    assert.equal(root.field, `$.${key}`);

    const nested = fail(`{"a":{"b":{"${key}":1}}}`, 'FORBIDDEN_KEY');
    assert.equal(nested.field, `$.a.b.${key}`);

    const inArray = fail(`[{"${key}":[]}]`, 'FORBIDDEN_KEY');
    assert.equal(inArray.field, '$[0].' + key);

    const escapedKey = key.replace('_', '\\u005f');
    fail(`{"${escapedKey}":1}`, 'FORBIDDEN_KEY');

    const safeA = fail(`{"${key}": {"nested": 1}}`, 'FORBIDDEN_KEY');
    assert.equal(safeA.code, 'FORBIDDEN_KEY');
  }
});

test('object prototype is never polluted and containers are null-prototype', () => {
  const value = ok('{"safe":{"deep":[{"x":1}]},"__proto__x":"not forbidden","constructorX":"ok"}');
  assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(Object.getPrototypeOf(value.safe), null);
  assert.equal(Object.getPrototypeOf(value.safe.deep[0]), null);
  assert.equal({}.polluted, undefined);
  assert.equal({}.toString, Object.prototype.toString);
  assert.equal(Object.getOwnPropertyNames(Object.prototype).includes('polluted'), false);

  // A forbidden payload must not alter Object.prototype either.
  fail('{"__proto__":{"polluted":true}}', 'FORBIDDEN_KEY');
  fail('{"a":{"__proto__":{"polluted":true}}}', 'FORBIDDEN_KEY');
  fail('[{"constructor":{"prototype":{"polluted":true}}}]', 'FORBIDDEN_KEY');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getOwnPropertyNames(Object.prototype).includes('polluted'), false);
});

test('rejects unpaired surrogates in escapes and raw input, accepts valid pairs', () => {
  fail('{"a":"\\uD800"}', 'INVALID_UNICODE');
  fail('{"a":"\\uDC00"}', 'INVALID_UNICODE');
  fail('{"a":"\\uD800x"}', 'INVALID_UNICODE');
  fail('{"a":"\\uD800\\u0041"}', 'INVALID_UNICODE');
  fail('{"a":"\\uD800\\uD800"}', 'INVALID_UNICODE');
  fail('{"a":"x\\uDFFF"}', 'INVALID_UNICODE');
  fail('{"\\uD800":1}', 'INVALID_UNICODE');

  const rawHigh = `{"a":"${String.fromCharCode(0xd800)}"}`;
  const rawLow = `{"a":"${String.fromCharCode(0xdc00)}"}`;
  const rawHighKey = `{"${String.fromCharCode(0xd800)}":1}`;
  fail(rawHigh, 'INVALID_UNICODE');
  fail(rawLow, 'INVALID_UNICODE');
  fail(rawHighKey, 'INVALID_UNICODE');

  const pairEscaped = ok('{"emoji":"\\uD83D\\uDE00"}');
  assert.equal(pairEscaped.emoji, '😀');
  const pairRaw = `{"emoji":"${String.fromCharCode(0xd83d, 0xde00)}"}`;
  assert.equal(ok(pairRaw).emoji, '😀');
  assert.equal(ok('{"a":"\\u0000"}').a, '\u0000');
  assert.equal(ok('{"a":"\\u0041"}').a, 'A');
});

test('handles JSON number edge cases and string escapes', () => {
  assert.equal(Object.is(ok('-0'), -0), true);
  assert.equal(ok('-1'), -1);
  assert.equal(ok('1.25'), 1.25);
  assert.equal(ok('-1.25e2'), -125);
  assert.equal(ok('1E+3'), 1000);
  assert.equal(ok('1e-3'), 0.001);
  assert.equal(ok('0'), 0);
  assert.equal(Object.is(ok('-0.0'), -0), true);
  assert.equal(ok('1e308'), 1e308);
  fail('1e309', 'INVALID_JSON');
  fail('1e400', 'INVALID_JSON');
  fail('-1e400', 'INVALID_JSON');
  fail(
    '10000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001',
    'INVALID_JSON',
  );

  assert.equal(ok('{"s":"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0041\\u4e2d"}').s, '"\\/\b\f\n\r\tA中');
  assert.equal(ok('""'), '');
  assert.equal(ok('{"a":"é😀"}').a, 'é😀');
});

test('error field paths sanitize unsafe key segments and never echo secrets', () => {
  const secretKey = 'sk-live/SUPERSECRET_VALUE';
  const result = fail(`{"${secretKey}":1,"${secretKey}":2}`, 'DUPLICATE_KEY');
  assert.equal(result.field, '$.[?]');
  assert.equal(result.field.includes('SUPERSECRET'), false);
  assert.equal(result.why.includes('SUPERSECRET'), false);
  assert.equal(JSON.stringify(result).includes(secretKey), false);

  const nestedSecret = fail(`{"ok":[{"${secretKey}@x":true}],"${secretKey} $":]}`, 'INVALID_JSON');
  assert.equal(JSON.stringify(nestedSecret).includes('SUPERSECRET'), false);

  const wrongShape = fail(`{"${secretKey}":}`, 'INVALID_JSON');
  assert.equal(wrongShape.field, '$.[?]');
  assert.equal(JSON.stringify(wrongShape).includes(secretKey), false);

  const depthKey = fail(`{"${secretKey}":${'['.repeat(40)}${']'.repeat(40)}}`, 'MAX_DEPTH');
  assert.equal(depthKey.field.startsWith('$.[?]'), true);
  assert.equal(JSON.stringify(depthKey).includes(secretKey), false);

  // Keys matching the safe segment grammar are preserved exactly.
  const safeKey = 'release_notes-v1.2:beta';
  const dup = fail(`{"${safeKey}":1,"${safeKey}":2}`, 'DUPLICATE_KEY');
  assert.equal(dup.field, `$.${safeKey}`);

  // Overlong safe-alphabet keys also collapse to [?].
  const longKey = 'a'.repeat(65);
  const longDup = fail(`{"${longKey}":1,"${longKey}":2}`, 'DUPLICATE_KEY');
  assert.equal(longDup.field, '$.[?]');
  assert.equal(longDup.field.includes(longKey), false);

  const arrayPath = fail('[0, {"x":1, "x":2}]', 'DUPLICATE_KEY');
  assert.equal(arrayPath.field, '$[1].x');
});

test('parser never throws across a deterministic mutation set', () => {
  const seeds = [
    '{"a":1,"b":[true,false,null,"text\\u0041"],"c":{"d":-1.5e2}}',
    '[{"x":"😀"},{"y":[1,2,3]}]',
    '{"arr":["a","b","c"],"nested":{"k":{"m":"v"}}}',
    ' "simple" ',
  ];
  let seed = 0x12345678;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const alphabet = [
    '{',
    '}',
    '[',
    ']',
    '"',
    ':',
    ',',
    '\\',
    'u',
    '0',
    'a',
    '\u0000',
    '\uD800',
    '/',
    '*',
    ' ',
    '\n',
    '+',
    '-',
    '.',
    'e',
    't',
    'n',
  ];
  for (const base of seeds) {
    for (let i = 0; i < 120; i += 1) {
      let mutated = base;
      const ops = 1 + (next() % 3);
      for (let op = 0; op < ops; op += 1) {
        const choice = next() % 4;
        const pos = mutated.length === 0 ? 0 : next() % (mutated.length + 1);
        if (choice === 0) {
          mutated = mutated.slice(0, pos) + alphabet[next() % alphabet.length] + mutated.slice(pos);
        } else if (choice === 1 && mutated.length > 0) {
          const cut = 1 + (next() % 4);
          mutated = mutated.slice(0, pos) + mutated.slice(Math.min(mutated.length, pos + cut));
        } else if (choice === 2 && mutated.length > 0) {
          const idx = next() % mutated.length;
          mutated = mutated.slice(0, idx) + alphabet[next() % alphabet.length] + mutated.slice(idx + 1);
        } else {
          mutated = mutated.slice(0, pos);
        }
      }
      /** @type {any} */
      let result;
      assert.doesNotThrow(() => {
        result = parseStrictJson(mutated);
      });
      assert.equal(typeof result, 'object');
      assert.equal(typeof result.ok, 'boolean');
      if (result.ok) {
        assert.equal('value' in result, true);
      } else {
        assert.equal(SAFE_CODE_SET.has(result.code), true, `unexpected code ${result.code}`);
        assert.equal(typeof result.field, 'string');
        assert.ok(result.field.startsWith('$'));
        assert.equal(typeof result.why, 'string');
        assert.ok(result.why.length > 0);
      }
    }
  }
});

test('source audit: strict-json has no dynamic execution or regexp construction', () => {
  const sourcePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'src',
    'templates',
    'strict-json.mjs',
  );
  const source = readFileSync(sourcePath, 'utf8');
  assert.equal(/\beval\b/.test(source), false);
  assert.equal(/new\s+Function\b/.test(source), false);
  assert.equal(/\bvm\b/.test(source), false);
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(/\bimport\s*\(/.test(source), false);
  assert.equal(/\bRegExp\b/.test(source), false);
  assert.equal(/\bchild_process\b/.test(source), false);
});
