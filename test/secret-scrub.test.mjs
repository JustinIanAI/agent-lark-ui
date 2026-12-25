import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REDACTED,
  defaultScrubber,
  normalizeSecrets,
  replaceConfiguredSecrets,
  scrubConfiguredSecrets,
} from '../src/secret-scrub.mjs';
import {
  replaceConfiguredSecrets as hitlReplaceConfiguredSecrets,
  scrubConfiguredSecrets as hitlScrubConfiguredSecrets,
} from '../src/hitl-store.mjs';
import { sanitizeError, sanitizeLogFields } from '../src/error-redact.mjs';
import { createFeishuChannel } from '../src/channels/feishu.mjs';
import { createLogger } from '../src/logger.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_SECRET = 's3cr3t/a b';
const FIVE_ENCODINGS = [
  { label: 'raw', variant: 's3cr3t/a b' },
  { label: 'uppercase hex', variant: 's3cr3t%2Fa%20b' },
  { label: 'lowercase hex', variant: 's3cr3t%2fa%20b' },
  { label: 'unreserved percent-escaped', variant: '%733cr3t%2fa%20b' },
  { label: 'query plus-space', variant: 's3cr3t%2Fa+b' },
];

test('src/secret-scrub.mjs is a zero-dependency leaf module with zero imports', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/secret-scrub.mjs'), 'utf8');
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bimport\s+/.test(stripped), false, 'must have no static imports');
  assert.equal(/\bimport\s*\(/.test(stripped), false, 'must have no dynamic imports');
  assert.equal(/node:(?:fs|crypto|path)/.test(stripped), false, 'must not reference node:fs/crypto/path');
  assert.equal(REDACTED, '[REDACTED]');
  assert.equal(typeof normalizeSecrets, 'function');
  assert.equal(typeof replaceConfiguredSecrets, 'function');
  assert.equal(typeof scrubConfiguredSecrets, 'function');
  assert.equal(typeof defaultScrubber, 'function');
});

test('src/hitl-store.mjs re-exports replaceConfiguredSecrets and scrubConfiguredSecrets identically', () => {
  assert.equal(hitlReplaceConfiguredSecrets, replaceConfiguredSecrets);
  assert.equal(hitlScrubConfiguredSecrets, scrubConfiguredSecrets);
});

test('normalizeSecrets deduplicates, filters invalid entries, and sorts longest-first', () => {
  assert.deepEqual(normalizeSecrets(['a', 'abc', 'ab', 'abc', '', null, undefined, 42, {}]), ['abc', 'ab', 'a']);
  assert.deepEqual(normalizeSecrets('single-secret'), ['single-secret']);
  assert.deepEqual(normalizeSecrets(null), []);
  assert.deepEqual(normalizeSecrets(undefined), []);
  assert.deepEqual(normalizeSecrets([]), []);
});

test('defaultScrubber coerces values with String()', () => {
  assert.equal(defaultScrubber('hello'), 'hello');
  assert.equal(defaultScrubber(123), '123');
  assert.equal(defaultScrubber(null), 'null');
});

test('replaceConfiguredSecrets supports custom markers without regex replacement expansion', () => {
  assert.equal(replaceConfiguredSecrets('leak s3cr3t%2fa+b end', [SAMPLE_SECRET], '$&[MASK]'), 'leak $&[MASK] end');
});

test('longest-first matching redacts full secret before shorter prefix', () => {
  const input = 'token=secret-full-value and secret';
  assert.equal(scrubConfiguredSecrets(input, ['secret', 'secret-full-value']), 'token=[REDACTED] and [REDACTED]');
});

test('parity: hitl-store, error-redact, feishu channel, and logger redact all five encodings of a secret with slashes and spaces', async () => {
  for (const { label, variant } of FIVE_ENCODINGS) {
    const sample = `upstream failed for ${variant} in request`;

    // 1. src/hitl-store.mjs (re-exported from src/secret-scrub.mjs)
    const hitlOut = hitlScrubConfiguredSecrets(sample, [SAMPLE_SECRET]);
    assert.equal(hitlOut, 'upstream failed for [REDACTED] in request', `hitl-store failed on ${label}`);

    // 2. src/error-redact.mjs (sanitizeError + sanitizeLogFields)
    const errOut = sanitizeError(new Error(sample), { secrets: [SAMPLE_SECRET] });
    assert.equal(errOut.message, 'upstream failed for [REDACTED] in request', `sanitizeError failed on ${label}`);
    const fieldsOut = sanitizeLogFields(
      { detail: sample, [variant]: 'v', nested: [sample] },
      { secrets: [SAMPLE_SECRET] },
    );
    assert.equal(
      fieldsOut.detail,
      'upstream failed for [REDACTED] in request',
      `sanitizeLogFields value failed on ${label}`,
    );
    assert.equal(fieldsOut['[REDACTED]'], 'v', `sanitizeLogFields key failed on ${label}`);
    assert.equal(
      fieldsOut.nested[0],
      'upstream failed for [REDACTED] in request',
      `sanitizeLogFields array failed on ${label}`,
    );

    // 3. src/channels/feishu.mjs
    const failingClient = {
      im: {
        message: {
          async patch() {
            throw new Error(sample);
          },
        },
      },
    };
    const channel = createFeishuChannel({
      client: failingClient,
      secrets: [SAMPLE_SECRET],
    });
    await assert.rejects(
      () =>
        channel.patchCard({
          messageId: 'om_test_1',
          card: { schema: '2.0', body: { elements: [] } },
        }),
      /** @type {(error: any) => any} */ (
        (error) => {
          assert.equal(error.message.includes(variant), false, `feishu channel leaked ${label}`);
          assert.equal(error.message.includes('[REDACTED]'), true, `feishu channel missing redaction on ${label}`);
          return true;
        }
      ),
    );

    // 4. src/logger.mjs
    const lines = [];
    const sink = { error: (line) => lines.push(line) };
    const logger = createLogger({
      level: 'error',
      secrets: [SAMPLE_SECRET],
      sink,
      now: () => '2026-01-01T00:00:00.000Z',
    });
    logger.error(sample, { raw: sample, err: new Error(sample) });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes(variant), false, `logger leaked ${label}: ${lines[0]}`);
    assert.equal(lines[0].includes('[REDACTED]'), true, `logger missing redaction on ${label}`);
  }
});

test('malformed lone-surrogate secrets never throw during matching or redaction', async () => {
  const loneSecrets = ['\uD800', 'prefix\uD800suffix', 'lead\uDC00trail'];
  const sample = 'bad prefix\uD800suffix and lead\uDC00trail';

  const scrubbed = scrubConfiguredSecrets(sample, loneSecrets);
  assert.equal(scrubbed, 'bad [REDACTED] and [REDACTED]');

  const sanitized = sanitizeError(new Error(sample), { secrets: loneSecrets });
  assert.equal(sanitized.message, 'bad [REDACTED] and [REDACTED]');

  const lines = [];
  const logger = createLogger({
    level: 'error',
    secrets: loneSecrets,
    sink: { error: (line) => lines.push(line) },
    now: () => 't',
  });
  logger.error(sample, { text: sample });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('prefix\uD800suffix'), false);
  assert.equal(lines[0].includes('[REDACTED]'), true);

  const channel = createFeishuChannel({
    client: {
      im: {
        message: {
          async patch() {
            throw new Error(sample);
          },
        },
      },
    },
    secrets: loneSecrets,
  });
  await assert.rejects(
    () =>
      channel.patchCard({
        messageId: 'om_test_surrogate',
        card: { schema: '2.0', body: { elements: [] } },
      }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error.message.includes('prefix\uD800suffix'), false);
        assert.equal(error.message.includes('[REDACTED]'), true);
        return true;
      }
    ),
  );
});

test('src/error-redact.mjs preserves header, bearer, and assignment redaction order with configured secrets', () => {
  const err = new Error('Authorization: Bearer s3cr3t%2fa+b; app_secret="s3cr3t/a b"; Bearer other-tok');
  const sanitized = sanitizeError(err, { secrets: [SAMPLE_SECRET] });
  assert.equal(sanitized.message.includes('s3cr3t'), false);
  assert.equal(sanitized.message.includes('other-tok'), false);
  assert.equal(sanitized.message, 'Authorization: [REDACTED]; app_secret="[REDACTED]"; Bearer [REDACTED]');
});
