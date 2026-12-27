import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import {
  DEFAULT_MEDIA_MAX_BYTES,
  DEFAULT_MEDIA_MAX_FILES,
  DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
  DEFAULT_MEDIA_TTL_MS,
  MAX_UPLOAD_BYTES,
  MediaError,
  detectImageExtension,
  downloadMessageImage,
  inspectImageFile,
  pruneMediaDir,
  readStreamCapped,
  sanitizeMediaSegment,
  uploadImage,
} from '../src/media.mjs';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF_HEADER = Buffer.from('GIF89a', 'ascii');
const BMP_HEADER = Buffer.from([0x42, 0x4d, 0x36, 0x00]);
function webpHeader() {
  const buf = Buffer.alloc(16);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  return buf;
}

function tempDir(t, prefix = 'agent-lark-media-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTempImage(t, name, contents) {
  const dir = tempDir(t, 'agent-lark-src-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return file;
}

test('media defaults match the documented limits', () => {
  assert.equal(DEFAULT_MEDIA_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_UPLOAD_BYTES, 10 * 1024 * 1024);
  assert.equal(DEFAULT_MEDIA_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MEDIA_MAX_FILES, 200);
});

test('detectImageExtension sniffs PNG, JPEG, GIF, WebP and BMP magic bytes', () => {
  assert.equal(detectImageExtension(PNG_HEADER), 'png');
  assert.equal(detectImageExtension(Buffer.concat([PNG_HEADER, Buffer.from('data')])), 'png');
  assert.equal(detectImageExtension(JPEG_HEADER), 'jpg');
  assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xdb])), 'jpg');
  assert.equal(detectImageExtension(GIF_HEADER), 'gif');
  assert.equal(detectImageExtension(Buffer.from('GIF87a', 'ascii')), 'gif');
  assert.equal(detectImageExtension(webpHeader()), 'webp');
  assert.equal(detectImageExtension(BMP_HEADER), 'bmp');
});

test('detectImageExtension fails closed on unknown, short or non-buffer input', () => {
  assert.equal(detectImageExtension(Buffer.from('hello world')), null);
  assert.equal(detectImageExtension(Buffer.alloc(0)), null);
  assert.equal(detectImageExtension(Buffer.from([0x89, 0x50])), null);
  // RIFF without WEBP is not a WebP image.
  const riffOnly = Buffer.alloc(16);
  riffOnly.write('RIFF', 0, 'ascii');
  riffOnly.write('WAVE', 8, 'ascii');
  assert.equal(detectImageExtension(riffOnly), null);
  assert.equal(detectImageExtension(null), null);
  assert.equal(detectImageExtension('not a buffer'), null);
});

test('sanitizeMediaSegment accepts allowlisted segments and rejects traversal', () => {
  assert.equal(sanitizeMediaSegment('om_123-abc.def'), 'om_123-abc.def');
  assert.equal(sanitizeMediaSegment('img_v2_ABC-123'), 'img_v2_ABC-123');

  for (const bad of [
    '',
    ' ',
    '.',
    '..',
    '../etc',
    'a/b',
    'a\\b',
    'a..b',
    'oc 123',
    'oc_123\n',
    'oc_123;rm',
    null,
    undefined,
    123,
    'x'.repeat(129),
  ]) {
    assert.throws(
      () => sanitizeMediaSegment(bad),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof MediaError && error.code === 'INVALID_MEDIA_SEGMENT'
      ),
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(sanitizeMediaSegment('x'.repeat(128)).length, 128);
});

test('pruneMediaDir removes expired files by TTL', async (t) => {
  const dir = tempDir(t);
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const oldFile = path.join(dir, 'old.png');
  const freshFile = path.join(dir, 'fresh.png');
  fs.writeFileSync(oldFile, 'old');
  fs.writeFileSync(freshFile, 'fresh');
  const oldTime = new Date(now - 2 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const freshTime = new Date(now - 1000);
  fs.utimesSync(freshFile, freshTime, freshTime);

  const result = await pruneMediaDir(dir, {
    ttlMs: 60 * 60 * 1000,
    maxFiles: 200,
    now,
  });

  assert.equal(result.removed, 1);
  assert.equal(result.remaining, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(freshFile), true);
});

test('pruneMediaDir enforces maxFiles keeping the newest files', async (t) => {
  const dir = tempDir(t);
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const names = ['a.png', 'b.png', 'c.png', 'd.png'];
  names.forEach((name, index) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    const time = new Date(now - (names.length - index) * 1000);
    fs.utimesSync(file, time, time);
  });

  const result = await pruneMediaDir(dir, {
    ttlMs: 24 * 60 * 60 * 1000,
    maxFiles: 2,
    now,
  });

  assert.equal(result.removed, 2);
  assert.equal(result.remaining, 2);
  assert.equal(fs.existsSync(path.join(dir, 'a.png')), false);
  assert.equal(fs.existsSync(path.join(dir, 'b.png')), false);
  assert.equal(fs.existsSync(path.join(dir, 'c.png')), true);
  assert.equal(fs.existsSync(path.join(dir, 'd.png')), true);
});

test('pruneMediaDir is best-effort on a missing directory and ignores subdirectories', async (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, 'nope');
  assert.deepEqual(await pruneMediaDir(missing, { ttlMs: 1, maxFiles: 1 }), {
    removed: 0,
    remaining: 0,
  });

  const subdir = path.join(dir, 'nested');
  fs.mkdirSync(subdir);
  const oldTime = new Date(0);
  fs.utimesSync(subdir, oldTime, oldTime);
  const result = await pruneMediaDir(dir, { ttlMs: 1, maxFiles: 1, now: Date.now() });
  assert.equal(result.removed, 0);
  assert.equal(fs.existsSync(subdir), true);
});

function makeGetClient(impl) {
  const calls = [];
  const client = {
    im: {
      messageResource: {
        get: async (payload) => {
          calls.push(payload);
          return impl(payload);
        },
      },
    },
  };
  return { client, calls };
}

test('downloadMessageImage downloads a readable stream with safe filename and 0600 mode', async (t) => {
  const dir = tempDir(t);
  const png = Buffer.concat([PNG_HEADER, Buffer.from('pixel-bytes')]);
  const { client, calls } = makeGetClient(() => ({
    getReadableStream: () => Readable.from([png.subarray(0, 4), png.subarray(4)]),
    headers: { 'content-type': 'image/png' },
  }));

  const result = await downloadMessageImage({
    client,
    messageId: 'om_1',
    imageKey: 'img_v2_abc',
    mediaDir: dir,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    path: { message_id: 'om_1', file_key: 'img_v2_abc' },
    params: { type: 'image' },
  });
  assert.equal(result.type, 'image');
  assert.equal(result.image_key, 'img_v2_abc');
  assert.equal(result.bytes, png.length);
  assert.equal(result.ext, 'png');
  assert.equal(result.path, path.join(dir, 'om_1_img_v2_abc.png'));
  assert.deepEqual(fs.readFileSync(result.path), png);
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  // Temp files are renamed away atomically.
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
    [],
  );
});

test('downloadMessageImage handles a raw Buffer response', async (t) => {
  const dir = tempDir(t);
  const jpeg = Buffer.concat([JPEG_HEADER, Buffer.from('jpeg-data')]);
  const { client } = makeGetClient(() => jpeg);

  const result = await downloadMessageImage({
    client,
    messageId: 'om_buf',
    imageKey: 'img_buf',
    mediaDir: dir,
  });

  assert.equal(result.ext, 'jpg');
  assert.equal(result.bytes, jpeg.length);
  assert.deepEqual(fs.readFileSync(result.path), jpeg);
});

test('downloadMessageImage handles a writeFile-only SDK response', async (t) => {
  const dir = tempDir(t);
  const gif = Buffer.concat([GIF_HEADER, Buffer.from('gif-data')]);
  const { client } = makeGetClient(() => ({
    writeFile: async (filePath) => {
      fs.writeFileSync(filePath, gif);
      return filePath;
    },
  }));

  const result = await downloadMessageImage({
    client,
    messageId: 'om_wf',
    imageKey: 'img_wf',
    mediaDir: dir,
  });

  assert.equal(result.ext, 'gif');
  assert.deepEqual(fs.readFileSync(result.path), gif);
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
});

test('downloadMessageImage handles a direct Readable response', async (t) => {
  const dir = tempDir(t);
  const webp = Buffer.concat([webpHeader(), Buffer.from('webp-data')]);
  const { client } = makeGetClient(() => Readable.from([webp]));

  const result = await downloadMessageImage({
    client,
    messageId: 'om_stream',
    imageKey: 'img_stream',
    mediaDir: dir,
  });

  assert.equal(result.ext, 'webp');
  assert.deepEqual(fs.readFileSync(result.path), webp);
});

test('downloadMessageImage falls back to .bin for unknown magic bytes', async (t) => {
  const dir = tempDir(t);
  const unknown = Buffer.from('definitely not a known image format');
  const { client } = makeGetClient(() => Buffer.from(unknown));

  const result = await downloadMessageImage({
    client,
    messageId: 'om_unknown',
    imageKey: 'img_unknown',
    mediaDir: dir,
  });

  assert.equal(result.ext, 'bin');
  assert.equal(result.path, path.join(dir, 'om_unknown_img_unknown.bin'));
  assert.deepEqual(fs.readFileSync(result.path), unknown);
});

test('downloadMessageImage aborts fail-closed when maxBytes is exceeded', async (t) => {
  const dir = tempDir(t);
  const oversized = Buffer.concat([PNG_HEADER, Buffer.alloc(256, 1)]);
  const { client } = makeGetClient(() => ({
    getReadableStream: () => Readable.from([oversized.subarray(0, 100), oversized.subarray(100)]),
  }));

  await assert.rejects(
    () =>
      downloadMessageImage({
        client,
        messageId: 'om_big',
        imageKey: 'img_big',
        mediaDir: dir,
        maxBytes: 64,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_TOO_LARGE'),
  );

  assert.deepEqual(fs.readdirSync(dir), []);
});

test('downloadMessageImage rejects empty downloads', async (t) => {
  const dir = tempDir(t);
  const { client } = makeGetClient(() => ({
    getReadableStream: () => Readable.from([]),
  }));

  await assert.rejects(
    () =>
      downloadMessageImage({
        client,
        messageId: 'om_empty',
        imageKey: 'img_empty',
        mediaDir: dir,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_EMPTY'),
  );
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('downloadMessageImage validates message_id and image_key before calling the SDK', async (t) => {
  const dir = tempDir(t);
  const { client, calls } = makeGetClient(() => Buffer.from(PNG_HEADER));

  for (const bad of ['../evil', 'a/b', '..']) {
    await assert.rejects(
      () =>
        downloadMessageImage({
          client,
          messageId: bad,
          imageKey: 'img_ok',
          mediaDir: dir,
        }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof MediaError && error.code === 'INVALID_MEDIA_SEGMENT'
      ),
    );
    await assert.rejects(
      () =>
        downloadMessageImage({
          client,
          messageId: 'om_ok',
          imageKey: bad,
          mediaDir: dir,
        }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof MediaError && error.code === 'INVALID_MEDIA_SEGMENT'
      ),
    );
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('downloadMessageImage surfaces SDK error envelopes without writing files', async (t) => {
  const dir = tempDir(t);
  const { client } = makeGetClient(() => ({ code: 234043, msg: 'unsupported resource' }));

  await assert.rejects(
    () =>
      downloadMessageImage({
        client,
        messageId: 'om_err',
        imageKey: 'img_err',
        mediaDir: dir,
      }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'MEDIA_API_ERROR' && /234043/.test(error.message)
    ),
  );
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('downloadMessageImage prunes expired cache files after writing', async (t) => {
  const dir = tempDir(t);
  const stale = path.join(dir, 'om_stale_img_stale.png');
  fs.writeFileSync(stale, PNG_HEADER);
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const oldTime = new Date(now - 48 * 60 * 60 * 1000);
  fs.utimesSync(stale, oldTime, oldTime);

  const { client } = makeGetClient(() => Buffer.concat([PNG_HEADER, Buffer.from('x')]));
  const result = await downloadMessageImage({
    client,
    messageId: 'om_fresh',
    imageKey: 'img_fresh',
    mediaDir: dir,
    ttlMs: 24 * 60 * 60 * 1000,
    maxFiles: 200,
    now,
  });

  assert.equal(fs.existsSync(result.path), true);
  assert.equal(fs.existsSync(stale), false);
});

test('downloadMessageImage creates a missing media directory', async (t) => {
  const dir = tempDir(t);
  const nested = path.join(dir, 'a', 'b', 'media');
  const { client } = makeGetClient(() => Buffer.from(PNG_HEADER));

  const result = await downloadMessageImage({
    client,
    messageId: 'om_new',
    imageKey: 'img_new',
    mediaDir: nested,
  });

  assert.equal(fs.existsSync(result.path), true);
});

function makeUploadClient(impl) {
  const calls = [];
  const client = {
    im: {
      image: {
        create: async (payload) => {
          const chunks = [];
          for await (const chunk of payload.data.image) chunks.push(Buffer.from(chunk));
          calls.push({ ...payload, streamed: Buffer.concat(chunks) });
          return impl(payload);
        },
      },
    },
  };
  return { client, calls };
}

test('uploadImage validates and uploads a PNG stream with image_type message', async (t) => {
  const png = Buffer.concat([PNG_HEADER, Buffer.from('png-body')]);
  const file = writeTempImage(t, 'shot.png', png);
  const { client, calls } = makeUploadClient(() => ({ image_key: 'img_v2_uploaded' }));

  const result = await uploadImage({ client, filePath: file });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].data.image_type, 'message');
  assert.deepEqual(calls[0].streamed, png);
  assert.deepEqual(result, {
    ok: true,
    image_key: 'img_v2_uploaded',
    bytes: png.length,
    ext: 'png',
  });
});

test('uploadImage accepts a nested API envelope and all supported formats', async (t) => {
  const cases = [
    ['a.jpg', Buffer.concat([JPEG_HEADER, Buffer.from('x')]), 'jpg'],
    ['a.gif', Buffer.concat([GIF_HEADER, Buffer.from('x')]), 'gif'],
    ['a.webp', Buffer.concat([webpHeader(), Buffer.from('x')]), 'webp'],
    ['a.bmp', Buffer.concat([BMP_HEADER, Buffer.from('x')]), 'bmp'],
  ];
  for (const [name, contents, ext] of cases) {
    const file = writeTempImage(t, name, contents);
    const { client } = makeUploadClient(() => ({
      code: 0,
      data: { image_key: `img_${ext}` },
    }));
    const result = await uploadImage({ client, filePath: file, imageType: 'avatar' });
    assert.equal(result.ok, true);
    assert.equal(result.ext, ext);
    assert.equal(result.image_key, `img_${ext}`);
  }
});

test('uploadImage rejects unknown magic bytes, empty files and directories', async (t) => {
  const notImage = writeTempImage(t, 'fake.png', Buffer.from('plain text pretending'));
  const empty = writeTempImage(t, 'empty.png', Buffer.alloc(0));
  const dir = tempDir(t);
  const { client } = makeUploadClient(() => ({ image_key: 'img_never' }));

  await assert.rejects(
    () => uploadImage({ client, filePath: notImage }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'UNSUPPORTED_IMAGE_FORMAT'
    ),
  );
  await assert.rejects(
    () => uploadImage({ client, filePath: empty }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_EMPTY'),
  );
  await assert.rejects(
    () => uploadImage({ client, filePath: dir }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'MEDIA_NOT_REGULAR_FILE'
    ),
  );
});

test('uploadImage rejects missing files and oversized files before calling the SDK', async (t) => {
  const file = writeTempImage(t, 'big.png', Buffer.concat([PNG_HEADER, Buffer.alloc(128)]));
  const { client, calls } = makeUploadClient(() => ({ image_key: 'img_never' }));

  await assert.rejects(
    () => uploadImage({ client, filePath: path.join(os.tmpdir(), 'agent-lark-missing.png') }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_NOT_FOUND'),
  );
  await assert.rejects(
    () => uploadImage({ client, filePath: file, maxBytes: 32 }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_TOO_LARGE'),
  );
  assert.equal(calls.length, 0);
});

test('uploadImage rejects invalid image_type and malformed SDK responses', async (t) => {
  const file = writeTempImage(t, 'ok.png', Buffer.concat([PNG_HEADER, Buffer.from('x')]));

  const badType = makeUploadClient(() => ({ image_key: 'img_x' }));
  await assert.rejects(
    () => uploadImage({ client: badType.client, filePath: file, imageType: /** @type {any} */ ('video') }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'INVALID_IMAGE_TYPE'),
  );

  const nullResponse = makeUploadClient(() => null);
  await assert.rejects(
    () => uploadImage({ client: nullResponse.client, filePath: file }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_API_ERROR'),
  );

  const badKey = makeUploadClient(() => ({ image_key: 'not_an_image_key' }));
  await assert.rejects(
    () => uploadImage({ client: badKey.client, filePath: file }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'INVALID_IMAGE_KEY'),
  );

  const errorCode = makeUploadClient(() => ({ code: 99991663, msg: 'invalid token' }));
  await assert.rejects(
    () => uploadImage({ client: errorCode.client, filePath: file }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'MEDIA_API_ERROR' && /99991663/.test(error.message)
    ),
  );
});

test('uploadImage enforces canonical image_key format (single dot, no "..", max 256 chars)', async (t) => {
  const file = writeTempImage(t, 'canonical.png', Buffer.concat([PNG_HEADER, Buffer.from('x')]));

  const singleDotKey = 'img_v2.dot_1';
  const singleDotClient = makeUploadClient(() => ({ image_key: singleDotKey }));
  const singleDotResult = await uploadImage({ client: singleDotClient.client, filePath: file });
  assert.equal(singleDotResult.ok, true);
  assert.equal(singleDotResult.image_key, singleDotKey);

  const maxLenKey = `img_${'a'.repeat(252)}`;
  assert.equal(maxLenKey.length, 256);
  const maxLenClient = makeUploadClient(() => ({ image_key: maxLenKey }));
  const maxLenResult = await uploadImage({ client: maxLenClient.client, filePath: file });
  assert.equal(maxLenResult.ok, true);
  assert.equal(maxLenResult.image_key, maxLenKey);

  const doubleDotClient = makeUploadClient(() => ({ image_key: 'img_a..b' }));
  await assert.rejects(
    () => uploadImage({ client: doubleDotClient.client, filePath: file }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'INVALID_IMAGE_KEY'),
  );

  const overLenKey = `img_${'a'.repeat(253)}`;
  assert.equal(overLenKey.length, 257);
  const overLenClient = makeUploadClient(() => ({ image_key: overLenKey }));
  await assert.rejects(
    () => uploadImage({ client: overLenClient.client, filePath: file }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'INVALID_IMAGE_KEY'),
  );
});

test('inspectImageFile reports size and sniffed extension without uploading', (t) => {
  const file = writeTempImage(t, 'pic.png', Buffer.concat([PNG_HEADER, Buffer.from('data')]));
  const info = inspectImageFile(file);
  assert.equal(info.path, path.resolve(file));
  assert.equal(info.ext, 'png');
  assert.equal(info.bytes, PNG_HEADER.length + 4);

  const bad = writeTempImage(t, 'bad.png', Buffer.from('nope'));
  assert.throws(
    () => inspectImageFile(bad),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'UNSUPPORTED_IMAGE_FORMAT'
    ),
  );
});

test('uploadImage converts a mid-stream error into a controlled MediaError', { timeout: 3000 }, async (t) => {
  const file = writeTempImage(t, 'stream-error.png', Buffer.concat([PNG_HEADER, Buffer.from('stream-body')]));
  /** @type {any} */
  let stream;
  const client = {
    im: {
      image: {
        // Never resolves: only the stream error can settle the upload.
        create: () => new Promise(() => {}),
      },
    },
  };
  const createReadStream = () => {
    stream = new Readable({ read() {} });
    setImmediate(() => stream.destroy(new Error('simulated disk read failure')));
    return stream;
  };

  await assert.rejects(
    () => uploadImage({ client, filePath: file, createReadStream }),
    /** @type {(error: any) => any} */ (
      (error) =>
        error instanceof MediaError &&
        error.code === 'MEDIA_UPLOAD_FAILED' &&
        /simulated disk read failure/.test(error.message)
    ),
  );
  assert.equal(stream.destroyed, true);
});

test('uploadImage contains late stream errors after a resolved upload', { timeout: 3000 }, async (t) => {
  const file = writeTempImage(t, 'late-stream-error.png', Buffer.concat([PNG_HEADER, Buffer.from('late-body')]));
  /** @type {any} */
  let stream;
  const createReadStream = () => {
    stream = new Readable({ read() {} });
    return stream;
  };
  const client = {
    im: {
      image: {
        // Resolve without consuming the stream, then error it afterwards.
        create: async () => ({ image_key: 'img_late_ok' }),
      },
    },
  };

  const result = await uploadImage({ client, filePath: file, createReadStream });
  assert.equal(result.ok, true);
  assert.equal(result.image_key, 'img_late_ok');
  assert.ok(stream.listenerCount('error') > 0);

  // An emitted 'error' without a listener would crash the process.
  stream.emit('error', new Error('late disk failure'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stream.destroyed, true);
});

test('readStreamCapped destroys a hung async iterable and throws MediaError on idle timeout', {
  timeout: 3000,
}, async () => {
  assert.equal(DEFAULT_MEDIA_STREAM_TIMEOUT_MS, 30_000);
  let destroyed = false;
  let returned = false;
  const hungStream = {
    destroy() {
      destroyed = true;
    },
    [Symbol.asyncIterator]() {
      let emittedFirst = false;
      return {
        next() {
          if (!emittedFirst) {
            emittedFirst = true;
            return Promise.resolve({ value: PNG_HEADER, done: false });
          }
          // Stall indefinitely before the second chunk.
          return new Promise(() => {});
        },
        return() {
          returned = true;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };

  await assert.rejects(
    () => readStreamCapped(hungStream, 1024, 'hung-image', 30),
    /** @type {(error: any) => any} */ (
      (error) =>
        error instanceof MediaError &&
        error.code === 'MEDIA_STREAM_TIMEOUT' &&
        /timed out after 30ms/.test(error.message)
    ),
  );
  assert.equal(destroyed, true);
  assert.equal(returned, true);
});

test('readStreamCapped resets idle timer per chunk and clears its timer on normal completion', {
  timeout: 3000,
}, async (t) => {
  const clearSpy = t.mock.method(globalThis, 'clearTimeout');
  const slowChunks = {
    [Symbol.asyncIterator]() {
      const payloads = [PNG_HEADER, Buffer.from('part-1'), Buffer.from('part-2')];
      let index = 0;
      return {
        next() {
          if (index >= payloads.length) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const value = payloads[index++];
          return new Promise((resolve) => setTimeout(() => resolve({ value, done: false }), 15));
        },
      };
    },
  };

  // Total time (~45ms) exceeds the per-chunk idle timeout (35ms), so this only
  // passes when the idle timer resets on every chunk.
  const buf = await readStreamCapped(slowChunks, 1024, 'chunked-image', 35);
  assert.deepEqual(buf, Buffer.concat([PNG_HEADER, Buffer.from('part-1'), Buffer.from('part-2')]));
  assert.ok(clearSpy.mock.callCount() >= 4, 'idle timer must be cleared after each chunk and completion');
});

test('downloadMessageImage times out a hung writeFile response and cleans up temp files', {
  timeout: 3000,
}, async (t) => {
  const dir = tempDir(t);
  let destroyed = false;
  let capturedTmpPath = null;
  const { client } = makeGetClient(() => ({
    destroy() {
      destroyed = true;
    },
    writeFile: (tmpPath) => {
      capturedTmpPath = tmpPath;
      fs.writeFileSync(tmpPath, PNG_HEADER);
      return new Promise(() => {});
    },
  }));

  await assert.rejects(
    () =>
      downloadMessageImage({
        client,
        messageId: 'om_hung_wf',
        imageKey: 'img_hung_wf',
        mediaDir: dir,
        streamTimeoutMs: 30,
      }),
    /** @type {(error: any) => any} */ (
      (error) =>
        error instanceof MediaError &&
        error.code === 'MEDIA_STREAM_TIMEOUT' &&
        /writeFile timed out after 30ms/.test(error.message)
    ),
  );

  assert.equal(destroyed, true);
  assert.ok(capturedTmpPath);
  assert.equal(fs.existsSync(capturedTmpPath), false, 'temp file must be removed on timeout');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('async media I/O preserves 0o600 permissions, maxBytes caps, symlink skipping, and event-loop responsiveness', {
  timeout: 10_000,
}, async (t) => {
  const dir = tempDir(t);
  const outsideTarget = writeTempImage(t, 'outside.png', Buffer.concat([PNG_HEADER, Buffer.from('secret')]));

  // 1. Symlink skipping in pruneMediaDir + concurrent ENOENT safety.
  const linkInCache = path.join(dir, 'linked.png');
  fs.symlinkSync(outsideTarget, linkInCache);

  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const cachedFiles = [];
  for (let i = 0; i < 200; i += 1) {
    const file = path.join(dir, `om_cached_${String(i).padStart(3, '0')}_img_c.png`);
    fs.writeFileSync(file, PNG_HEADER);
    const mtime = new Date(now - (200 - i) * 1000);
    fs.utimesSync(file, mtime, mtime);
    cachedFiles.push(file);
  }

  // 2. Reject symlinks and enforce maxBytes on the writeFile path.
  const { client: symlinkClient } = makeGetClient(() => ({
    writeFile: async (tmpPath) => {
      fs.symlinkSync(outsideTarget, tmpPath);
      return tmpPath;
    },
  }));
  await assert.rejects(
    () =>
      downloadMessageImage({
        client: symlinkClient,
        messageId: 'om_sym',
        imageKey: 'img_sym',
        mediaDir: dir,
      }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof MediaError && error.code === 'MEDIA_DOWNLOAD_FAILED'
    ),
  );
  assert.equal(fs.existsSync(outsideTarget), true, 'symlink target must remain intact');

  const { client: oversizedWfClient } = makeGetClient(() => ({
    writeFile: async (tmpPath) => {
      await fs.promises.writeFile(tmpPath, Buffer.concat([PNG_HEADER, Buffer.alloc(128, 2)]));
      return tmpPath;
    },
  }));
  await assert.rejects(
    () =>
      downloadMessageImage({
        client: oversizedWfClient,
        messageId: 'om_wf_big',
        imageKey: 'img_wf_big',
        mediaDir: dir,
        maxBytes: 64,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof MediaError && error.code === 'MEDIA_TOO_LARGE'),
  );

  // 3. 5 MiB download via writeFile + 200-file prune must yield to the event loop
  // and preserve 0o600 permissions while leaving the symlink untouched.
  const payload5MiB = Buffer.concat([PNG_HEADER, Buffer.alloc(5 * 1024 * 1024 - PNG_HEADER.length, 0x5a)]);
  const { client: largeWfClient } = makeGetClient(() => ({
    writeFile: async (tmpPath) => {
      await fs.promises.writeFile(tmpPath, payload5MiB);
      return tmpPath;
    },
  }));

  let immediateTicks = 0;
  let running = true;
  const pump = () => {
    if (!running) return;
    immediateTicks += 1;
    setImmediate(pump);
  };
  setImmediate(pump);

  const downloadResult = await downloadMessageImage({
    client: largeWfClient,
    messageId: 'om_5mb',
    imageKey: 'img_5mb',
    mediaDir: dir,
    maxFiles: 100,
    ttlMs: 24 * 60 * 60 * 1000,
    now,
  });

  // Also run two concurrent prunes to exercise ENOENT tolerance on overlapping unlinks.
  const [pruneA, pruneB] = await Promise.all([
    pruneMediaDir(dir, { ttlMs: 24 * 60 * 60 * 1000, maxFiles: 50, now }),
    pruneMediaDir(dir, { ttlMs: 24 * 60 * 60 * 1000, maxFiles: 50, now }),
  ]);
  running = false;

  assert.equal(downloadResult.bytes, payload5MiB.length);
  assert.equal(downloadResult.ext, 'png');
  assert.equal(fs.statSync(downloadResult.path).mode & 0o777, 0o600);
  assert.equal(fs.lstatSync(linkInCache).isSymbolicLink(), true, 'symlink in cache dir must be skipped');
  assert.ok(
    immediateTicks >= 5,
    `expected event loop to yield repeatedly during 5 MiB download and 200-file prune (got ${immediateTicks} ticks)`,
  );
  assert.equal(
    pruneA.removed + pruneB.removed,
    50,
    'overlapping prunes must account for each removed file without error',
  );
  const remainingRegularFiles = fs.readdirSync(dir).filter((name) => fs.lstatSync(path.join(dir, name)).isFile());
  assert.equal(remainingRegularFiles.length, 50);
});

test('downloadMessageImage scrubs bearer tokens, credential assignments, and URLs from MediaError messages', async (t) => {
  const dir = tempDir(t);
  const INERT_BEARER = 'inert-media-bearer-token-001';
  const INERT_TENANT = 'inert-media-tenant-token-001';
  const INERT_URL = 'https://cdn.example.invalid/media/resource?sig=inert_media_sig_001';

  const failingClient = {
    im: {
      messageResource: {
        async get() {
          throw new Error(
            `HTTP 401 Authorization: Bearer ${INERT_BEARER} tenant_access_token=${INERT_TENANT} url=${INERT_URL}`,
          );
        },
      },
    },
  };

  await assert.rejects(
    () =>
      downloadMessageImage({
        client: failingClient,
        messageId: 'om_media_scrub',
        imageKey: 'img_media_scrub',
        mediaDir: dir,
      }),
    /** @type {(error: any) => any} */ (
      (error) => {
        assert.equal(error instanceof MediaError, true);
        assert.equal(error.code, 'MEDIA_DOWNLOAD_FAILED');
        assert.equal(error.message.includes(INERT_BEARER), false);
        assert.equal(error.message.includes(INERT_TENANT), false);
        assert.equal(error.message.includes('cdn.example.invalid'), false);
        assert.equal(error.message.includes('inert_media_sig_001'), false);
        return true;
      }
    ),
  );
});
