import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { OutboxStoreConflictError, OutboxStoreError } from '../src/outbox-store.mjs';
import { InboundInboxError } from '../src/inbound-inbox.mjs';
import { AuditLogError } from '../src/audit-metrics.mjs';
import { OutboxWorkerError } from '../src/outbox-worker.mjs';
import { FeedDedupError } from '../src/feed-dedup.mjs';
import { HitlStoreError } from '../src/hitl-store.mjs';
import { ImageSendError } from '../src/image-send.mjs';
import { TableSendError } from '../src/table-send.mjs';
import { MediaError } from '../src/media.mjs';
import { WebhookError } from '../src/adapters/webhook.mjs';
import { ReplyError } from '../src/reply.mjs';

function assertNoOwnCause(err) {
  assert.equal(Object.hasOwn(err, 'cause'), false);
  assert.equal(err.cause, undefined);
  assert.equal(Object.keys(err).includes('cause'), false);
}

function assertNonEnumerableCause(err, expectedCause) {
  assert.equal(Object.hasOwn(err, 'cause'), true);
  assert.equal(err.cause, expectedCause);
  const descriptor = Object.getOwnPropertyDescriptor(err, 'cause');
  assert.ok(descriptor);
  assert.equal(descriptor.enumerable, false);
  assert.equal(Object.keys(err).includes('cause'), false);
}

const UNDEFINED_GUARDED_CASES = [
  {
    name: 'OutboxStoreError',
    create: (opts) => new OutboxStoreError('store failure', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'OutboxStoreError');
    },
  },
  {
    name: 'OutboxStoreConflictError',
    create: (opts) => new OutboxStoreConflictError('cas conflict', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'OutboxStoreConflictError');
      assert.equal(err.code, 'CAS_CONFLICT');
      assert.ok(err instanceof OutboxStoreError);
    },
  },
  {
    name: 'InboundInboxError',
    create: (opts) =>
      new InboundInboxError('INBOX_ERR', 'inbox failure', {
        ...opts,
        conflict: { rev: 2 },
        record: { id: 'rec_1' },
      }),
    checkFields: (err) => {
      assert.equal(err.name, 'InboundInboxError');
      assert.equal(err.code, 'INBOX_ERR');
      assert.deepEqual(err.conflict, { rev: 2 });
      assert.deepEqual(err.record, { id: 'rec_1' });
    },
  },
  {
    name: 'AuditLogError',
    create: (opts) => new AuditLogError('audit failure', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'AuditLogError');
    },
  },
  {
    name: 'OutboxWorkerError',
    create: (opts) => new OutboxWorkerError('worker failure', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'OutboxWorkerError');
    },
  },
  {
    name: 'FeedDedupError',
    create: (opts) => new FeedDedupError('feed failure', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'FeedDedupError');
    },
  },
];

const TRUTHY_GUARDED_CASES = [
  {
    name: 'HitlStoreError',
    create: (opts) => new HitlStoreError('hitl failure', opts),
    checkFields: (err) => {
      assert.equal(err.name, 'HitlStoreError');
    },
  },
  {
    name: 'ImageSendError',
    create: (opts) => new ImageSendError('image failure', { code: 'IMG_FAIL', ...opts }),
    checkFields: (err) => {
      assert.equal(err.name, 'ImageSendError');
      assert.equal(err.code, 'IMG_FAIL');
    },
  },
  {
    name: 'TableSendError',
    create: (opts) => new TableSendError('table failure', { code: 'TBL_FAIL', ...opts }),
    checkFields: (err) => {
      assert.equal(err.name, 'TableSendError');
      assert.equal(err.code, 'TBL_FAIL');
    },
  },
  {
    name: 'MediaError',
    create: (opts) => new MediaError('media failure', { code: 'MEDIA_FAIL', ...opts }),
    checkFields: (err) => {
      assert.equal(err.name, 'MediaError');
      assert.equal(err.code, 'MEDIA_FAIL');
    },
  },
  {
    name: 'WebhookError',
    create: (opts) => new WebhookError('webhook failure', { status: 502, ...opts }),
    checkFields: (err) => {
      assert.equal(err.name, 'WebhookError');
      assert.equal(err.status, 502);
    },
  },
  {
    name: 'ReplyError',
    create: (opts) => new ReplyError('reply failure', { delivered: 1, messageIds: ['om_1'], ...opts }),
    checkFields: (err) => {
      assert.equal(err.name, 'ReplyError');
      assert.equal(err.delivered, 1);
      assert.deepEqual(err.messageIds, ['om_1']);
    },
  },
];

for (const { name, create, checkFields } of UNDEFINED_GUARDED_CASES) {
  test(`${name} uses ES2022 non-enumerable cause with undefined guard`, () => {
    const omitted = create();
    assert.ok(omitted instanceof Error);
    checkFields(omitted);
    assertNoOwnCause(omitted);

    const explicitUndefined = create({ cause: undefined });
    checkFields(explicitUndefined);
    assertNoOwnCause(explicitUndefined);

    for (const falsyDefined of [null, false, 0, '']) {
      const err = create({ cause: falsyDefined });
      checkFields(err);
      assertNonEnumerableCause(err, falsyDefined);
    }

    const rootCause = new Error('root cause');
    const withCause = create({ cause: rootCause });
    checkFields(withCause);
    assertNonEnumerableCause(withCause, rootCause);
  });
}

for (const { name, create, checkFields } of TRUTHY_GUARDED_CASES) {
  test(`${name} uses ES2022 non-enumerable cause with truthy guard`, () => {
    const omitted = create();
    assert.ok(omitted instanceof Error);
    checkFields(omitted);
    assertNoOwnCause(omitted);

    for (const falsy of [undefined, null, false, 0, '']) {
      const err = create({ cause: falsy });
      checkFields(err);
      assertNoOwnCause(err);
    }

    const rootCause = new Error('root cause');
    const withCause = create({ cause: rootCause });
    checkFields(withCause);
    assertNonEnumerableCause(withCause, rootCause);
  });
}

test('loadSdk wraps import failures with a non-enumerable ES2022 Error cause', async () => {
  const srcSdkPath = fileURLToPath(new URL('../src/sdk.mjs', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'agent-lark-sdk-cause-'));
  try {
    const isolatedSdkPath = join(dir, 'sdk.mjs');
    await copyFile(srcSdkPath, isolatedSdkPath);
    const { loadSdk } = await import(pathToFileURL(isolatedSdkPath).href);
    await assert.rejects(
      () => loadSdk(),
      /** @type {(err: any) => any} */ (
        (err) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Cannot load @larksuiteoapi\/node-sdk/);
          assert.equal(Object.hasOwn(err, 'cause'), true);
          assert.equal(/** @type {any} */ (err.cause)?.code, 'ERR_MODULE_NOT_FOUND');
          assertNonEnumerableCause(err, err.cause);
          return true;
        }
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
