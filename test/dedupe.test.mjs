import test from 'node:test';
import assert from 'node:assert/strict';

import { DedupeCache } from '../src/dedupe.mjs';

test('checkAndAddMany rejects the second identical delivery', () => {
  const dedupe = new DedupeCache({ now: () => 0 });
  assert.equal(dedupe.checkAndAddMany(['message:om_1']), true);
  assert.equal(dedupe.checkAndAddMany(['message:om_1']), false);
});

test('a shared message_id marks a redelivery as duplicate even with a new event_id', () => {
  const dedupe = new DedupeCache({ now: () => 0 });
  assert.equal(dedupe.checkAndAddMany(['event:evt_1', 'message:om_1']), true);
  assert.equal(dedupe.checkAndAddMany(['event:evt_2', 'message:om_1']), false);
  // The rejected batch must not have recorded evt_2.
  assert.equal(dedupe.checkAndAddMany(['event:evt_2', 'message:om_2']), true);
});

test('entries expire after the TTL', () => {
  let now = 1_000;
  const dedupe = new DedupeCache({ ttlMs: 500, now: () => now });

  assert.equal(dedupe.checkAndAddMany(['message:om_1']), true);
  now = 1_499;
  assert.equal(dedupe.checkAndAddMany(['message:om_1']), false);
  now = 1_500; // expiresAt <= now
  assert.equal(dedupe.checkAndAddMany(['message:om_1']), true);
});

test('capacity is bounded and evicts the oldest entries', () => {
  const dedupe = new DedupeCache({ maxEntries: 2, ttlMs: 10_000, now: () => 0 });

  assert.equal(dedupe.checkAndAddMany(['a']), true);
  assert.equal(dedupe.checkAndAddMany(['b']), true);
  assert.equal(dedupe.checkAndAddMany(['c']), true);
  assert.equal(dedupe.size, 2);

  // "a" was evicted, so it is accepted again.
  assert.equal(dedupe.checkAndAddMany(['a']), true);
  assert.equal(dedupe.size, 2);
});

test('empty and falsy keys are ignored without error', () => {
  const dedupe = new DedupeCache({ now: () => 0 });
  assert.equal(dedupe.checkAndAddMany([]), true);
  assert.equal(dedupe.checkAndAddMany([undefined, null, '']), true);
  assert.equal(dedupe.size, 0);
});

test('add returns false for a duplicate and does not extend its TTL', () => {
  let now = 0;
  const dedupe = new DedupeCache({ ttlMs: 100, now: () => now });
  assert.equal(dedupe.add('k'), true);
  now = 50;
  assert.equal(dedupe.add('k'), false);
  now = 100;
  assert.equal(dedupe.has('k'), false);
});

test('constructor rejects invalid bounds', () => {
  assert.throws(() => new DedupeCache({ ttlMs: 0 }), RangeError);
  assert.throws(() => new DedupeCache({ maxEntries: 0 }), RangeError);
  assert.throws(() => new DedupeCache({ maxEntries: 1.5 }), RangeError);
});

test('remove and deleteMany release recorded keys without touching others', () => {
  const dedupe = new DedupeCache({ now: () => 0 });

  assert.equal(dedupe.checkAndAddMany(['event:evt_1', 'message:om_1']), true);
  assert.equal(dedupe.checkAndAddMany(['event:evt_2', 'message:om_2']), true);

  assert.equal(dedupe.remove('event:evt_1'), true);
  assert.equal(dedupe.remove('event:missing'), false);
  assert.equal(dedupe.has('event:evt_1'), false);
  // The sibling message key is still recorded until explicitly deleted.
  assert.equal(dedupe.checkAndAddMany(['message:om_1']), false);

  assert.equal(dedupe.deleteMany(['message:om_1', 'none', '', null]), 1);
  assert.equal(dedupe.checkAndAddMany(['event:evt_1', 'message:om_1']), true);
  // Unrelated keys remain deduplicated.
  assert.equal(dedupe.checkAndAddMany(['event:evt_2', 'message:om_2']), false);
});

test('hasAny checks active keys read-only, ignores empty inputs, and prunes expired entries', () => {
  let now = 1_000;
  const dedupe = new DedupeCache({ ttlMs: 500, now: () => now });

  assert.equal(dedupe.hasAny([]), false);
  assert.equal(dedupe.hasAny([undefined, null, '']), false);
  assert.equal(dedupe.hasAny(/** @type {any} */ (null)), false);
  assert.equal(dedupe.hasAny(['event:evt_1', 'message:om_1']), false);
  assert.equal(dedupe.size, 0);

  assert.equal(dedupe.checkAndAddMany(['event:evt_1', 'message:om_1']), true);
  now = 1_499;
  assert.equal(dedupe.hasAny(['event:evt_2', 'message:om_1']), true);
  // Read-only check must not insert unseen sibling keys or extend TTL.
  assert.equal(dedupe.has('event:evt_2'), false);
  assert.equal(dedupe.hasAny(['event:evt_1']), true);
  assert.equal(dedupe.hasAny(['event:evt_2', 'message:om_2']), false);

  now = 1_500; // expiresAt <= now
  assert.equal(dedupe.hasAny(['event:evt_1', 'message:om_1']), false);
  assert.equal(dedupe.size, 0);
});
