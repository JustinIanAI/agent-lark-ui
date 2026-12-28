import assert from 'node:assert/strict';
import test from 'node:test';

import { isValidChatId as isValidConfigChatId } from '../src/config.mjs';
import {
  EXECUTION_ID_RE as DELIVERY_EXECUTION_ID_RE,
  REQUEST_ID_RE as DELIVERY_REQUEST_ID_RE,
} from '../src/decision-delivery.mjs';
import { ALLOWED_APPROVER_RE } from '../src/decision-send-service.mjs';
import { REQUEST_ID_RE as PROTOCOL_REQUEST_ID_RE } from '../src/hitl-protocol.mjs';
import { isValidChatId as isValidPublicChatId } from '../src/index.mjs';
import {
  FEISHU_CHAT_ID_RE,
  FEISHU_OPEN_ID_RE,
  SAFE_ID_RE,
  isValidFeishuChatId,
  isValidFeishuOpenId,
  isValidSafeId,
} from '../src/internal/identifiers.mjs';
import { REQUEST_ID_RE as TEMPLATE_REQUEST_ID_RE } from '../src/templates/base-template.mjs';

const NON_STRINGS = [null, undefined, 0, 123, true, false, {}, [], Symbol('id')];

test('SAFE_ID_RE and isValidSafeId accept valid and boundary identifiers', () => {
  const max128 = `a${'b'.repeat(127)}`;
  const valid = ['a', '0', 'Z', 'oc_2', 'req_1', 'exec-2026:01.02_ok', 'A9._:-z', max128];
  for (const value of valid) {
    assert.equal(SAFE_ID_RE.test(value), true, `expected SAFE_ID_RE to accept ${value}`);
    assert.equal(isValidSafeId(value), true, `expected isValidSafeId to accept ${value}`);
  }
});

test('SAFE_ID_RE and isValidSafeId reject non-strings, out-of-range lengths, and malformed values', () => {
  for (const value of NON_STRINGS) {
    assert.equal(isValidSafeId(value), false);
  }
  const over128 = `a${'b'.repeat(128)}`;
  const invalid = [
    '',
    ' ',
    '_leading_underscore',
    '-leading-dash',
    '.leading.dot',
    ':leading:colon',
    'req with space',
    'req/slash',
    'req\nnewline',
    'req\x00null',
    'req$special',
    over128,
  ];
  for (const value of invalid) {
    assert.equal(SAFE_ID_RE.test(value), false, `expected SAFE_ID_RE to reject ${JSON.stringify(value)}`);
    assert.equal(isValidSafeId(value), false, `expected isValidSafeId to reject ${JSON.stringify(value)}`);
  }
});

test('FEISHU_OPEN_ID_RE and isValidFeishuOpenId accept valid and boundary values', () => {
  const min6 = `ou_${'a'.repeat(6)}`;
  const max64 = `ou_${'A'.repeat(64)}`;
  const valid = [min6, max64, 'ou_123456', 'ou_abc_DEF-09'];
  for (const value of valid) {
    assert.equal(FEISHU_OPEN_ID_RE.test(value), true, `expected FEISHU_OPEN_ID_RE to accept ${value}`);
    assert.equal(isValidFeishuOpenId(value), true, `expected isValidFeishuOpenId to accept ${value}`);
  }
});

test('FEISHU_OPEN_ID_RE and isValidFeishuOpenId reject non-strings, boundary violations, and malformed values', () => {
  for (const value of NON_STRINGS) {
    assert.equal(isValidFeishuOpenId(value), false);
  }
  const tooShort5 = `ou_${'a'.repeat(5)}`;
  const tooLong65 = `ou_${'a'.repeat(65)}`;
  const invalid = [
    '',
    'ou_',
    tooShort5,
    tooLong65,
    'oc_123456',
    'OU_123456',
    'ou_12345.6',
    'ou_12345:6',
    'ou_123456 ',
    ' ou_123456',
    'ou_123456\n',
  ];
  for (const value of invalid) {
    assert.equal(FEISHU_OPEN_ID_RE.test(value), false, `expected FEISHU_OPEN_ID_RE to reject ${JSON.stringify(value)}`);
    assert.equal(isValidFeishuOpenId(value), false, `expected isValidFeishuOpenId to reject ${JSON.stringify(value)}`);
  }
});

test('FEISHU_CHAT_ID_RE and isValidFeishuChatId accept valid and boundary values', () => {
  const min3 = 'oc_abc';
  const longId = `oc_${'x'.repeat(128)}`;
  const valid = [min3, 'oc_123', 'oc_chat_01-AZ', longId];
  for (const value of valid) {
    assert.equal(FEISHU_CHAT_ID_RE.test(value), true, `expected FEISHU_CHAT_ID_RE to accept ${value}`);
    assert.equal(isValidFeishuChatId(value), true, `expected isValidFeishuChatId to accept ${value}`);
  }
});

test('FEISHU_CHAT_ID_RE and isValidFeishuChatId reject non-strings, boundary violations, and malformed values', () => {
  for (const value of NON_STRINGS) {
    assert.equal(isValidFeishuChatId(value), false);
  }
  const invalid = [
    '',
    'oc_',
    'oc_2',
    'oc_ab',
    'a',
    'ou_123456',
    'OC_abc',
    'oc_abc.def',
    'oc_abc:def',
    'oc_abc ',
    ' oc_abc',
    'oc_abc\n',
  ];
  for (const value of invalid) {
    assert.equal(FEISHU_CHAT_ID_RE.test(value), false, `expected FEISHU_CHAT_ID_RE to reject ${JSON.stringify(value)}`);
    assert.equal(isValidFeishuChatId(value), false, `expected isValidFeishuChatId to reject ${JSON.stringify(value)}`);
  }
});

test('exported regex aliases and isValidChatId preserve canonical identity and parity', () => {
  assert.strictEqual(PROTOCOL_REQUEST_ID_RE, SAFE_ID_RE);
  assert.strictEqual(DELIVERY_REQUEST_ID_RE, SAFE_ID_RE);
  assert.strictEqual(DELIVERY_EXECUTION_ID_RE, SAFE_ID_RE);
  assert.strictEqual(TEMPLATE_REQUEST_ID_RE, SAFE_ID_RE);
  assert.strictEqual(ALLOWED_APPROVER_RE, FEISHU_OPEN_ID_RE);

  for (const sample of ['oc_abc', 'oc_2', 'a', 'ou_123456', '', null, undefined, 42]) {
    assert.equal(isValidConfigChatId(sample), isValidFeishuChatId(sample));
    assert.equal(isValidPublicChatId(sample), isValidFeishuChatId(sample));
  }
});
