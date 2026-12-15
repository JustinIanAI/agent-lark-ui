import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IMAGE_SEND_USAGE,
  ImageSendError,
  UsageError,
  buildImageCard,
  main,
  parseImageSendArgs,
  sendImageMessage,
} from '../src/image-send.mjs';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('synthetic-png-body'),
]);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-image-send-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePng(t, name = 'shot.png') {
  const dir = tempDir(t);
  const file = path.join(dir, name);
  fs.writeFileSync(file, PNG);
  return file;
}

function capture() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    get text() {
      return text;
    },
  };
}

function makeClient({ uploadResponse, sendResponse } = {}) {
  const calls = { uploads: [], replies: [], creates: [] };
  const client = {
    im: {
      image: {
        create: async (payload) => {
          const chunks = [];
          for await (const chunk of payload.data.image) chunks.push(Buffer.from(chunk));
          calls.uploads.push({
            image_type: payload.data.image_type,
            bytes: Buffer.concat(chunks).length,
          });
          if (uploadResponse instanceof Error) throw uploadResponse;
          return uploadResponse ?? { image_key: 'img_v2_uploaded' };
        },
      },
      message: {
        reply: async (payload) => {
          calls.replies.push(payload);
          if (sendResponse instanceof Error) throw sendResponse;
          return sendResponse ?? { code: 0, msg: 'ok', data: { message_id: 'om_reply_1' } };
        },
        create: async (payload) => {
          calls.creates.push(payload);
          if (sendResponse instanceof Error) throw sendResponse;
          return sendResponse ?? { code: 0, msg: 'ok', data: { message_id: 'om_create_1' } };
        },
      },
    },
  };
  return { client, calls };
}

test('parseImageSendArgs parses image mode with chat target', () => {
  const opts = parseImageSendArgs([
    '--image',
    '/tmp/a.png',
    '--chat-id',
    'oc_chat_1',
    '--mode',
    'card',
    '--title',
    'Build report',
    '--caption',
    'All green',
    '--json',
    '--dry-run',
  ]);

  assert.equal(opts.image, '/tmp/a.png');
  assert.equal(opts.chatId, 'oc_chat_1');
  assert.equal(opts.messageId, '');
  assert.equal(opts.mode, 'card');
  assert.equal(opts.title, 'Build report');
  assert.equal(opts.caption, 'All green');
  assert.equal(opts.json, true);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.help, false);
});

test('parseImageSendArgs defaults and validation errors', () => {
  const defaults = parseImageSendArgs([
    '--image',
    '/tmp/a.png',
    '--message-id',
    'om_msg_1',
  ]);
  assert.equal(defaults.mode, 'image');
  assert.equal(defaults.envFile, undefined);

  assert.throws(() => parseImageSendArgs(['--chat-id', 'oc_1']), UsageError);
  assert.throws(
    () => parseImageSendArgs(['--image', '/tmp/a.png']),
    /One of --message-id or --chat-id is required/,
  );
  assert.throws(
    () =>
      parseImageSendArgs([
        '--image',
        '/tmp/a.png',
        '--chat-id',
        'oc_1',
        '--message-id',
        'om_1',
      ]),
    /exactly one/,
  );
  assert.throws(
    () => parseImageSendArgs(['--image', '/tmp/a.png', '--chat-id', 'om_1']),
    /--chat-id must start with "oc_"/,
  );
  assert.throws(
    () => parseImageSendArgs(['--image', '/tmp/a.png', '--message-id', 'oc_1']),
    /--message-id must start with "om_"/,
  );
  assert.throws(
    () =>
      parseImageSendArgs([
        '--image',
        '/tmp/a.png',
        '--chat-id',
        'oc_1',
        '--mode',
        'video',
      ]),
    /--mode must be "image" or "card"/,
  );
  assert.throws(
    () => parseImageSendArgs(['--image', '/tmp/a.png', '--chat-id', 'oc_1', '--bogus', 'x']),
    /Unknown option/,
  );
  const help = parseImageSendArgs(['--help']);
  assert.equal(help.help, true);
});

test('buildImageCard emits a strict Card 2.0 img element with optional header and caption', () => {
  const card = buildImageCard({
    title: 'Nightly build',
    caption: '**3 failed tests**',
    imageKey: 'img_v2_chart',
    alt: 'Build chart',
  });

  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.header, {
    title: { tag: 'plain_text', content: 'Nightly build' },
    template: 'blue',
  });
  const tags = card.body.elements.map((element) => element.tag);
  assert.deepEqual(tags, ['img', 'markdown']);
  assert.deepEqual(card.body.elements[0], {
    tag: 'img',
    img_key: 'img_v2_chart',
    alt: { tag: 'plain_text', content: 'Build chart' },
    mode: 'fit_horizontal',
    preview: true,
  });
  assert.equal(card.body.elements[1].content, '**3 failed tests**');
});

test('buildImageCard omits header and caption when not provided and validates img_key', () => {
  const card = buildImageCard({ imageKey: 'img_plain' });
  assert.equal('header' in card, false);
  assert.equal(card.body.elements.length, 1);
  assert.equal(card.body.elements[0].tag, 'img');
  assert.equal(card.body.elements[0].alt.content, 'image');

  assert.throws(() => buildImageCard({ imageKey: 'not_img' }), RangeError);
});

test('sendImageMessage uploads and sends a standalone image message to a chat', async (t) => {
  const file = writePng(t);
  const { client, calls } = makeClient();

  const result = await sendImageMessage({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    imagePath: file,
    mode: 'image',
  });

  assert.deepEqual(calls.uploads, [{ image_type: 'message', bytes: PNG.length }]);
  assert.equal(calls.creates.length, 1);
  assert.equal(calls.replies.length, 0);
  assert.deepEqual(calls.creates[0], {
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: 'oc_chat_1',
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_uploaded' }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'image');
  assert.equal(result.image_key, 'img_v2_uploaded');
  assert.equal(result.message_id, 'om_create_1');
  assert.equal(result.bytes, PNG.length);
  assert.equal(result.ext, 'png');
  assert.equal(result.msg_type, 'image');
});

test('sendImageMessage replies to a message in card mode', async (t) => {
  const file = writePng(t);
  const { client, calls } = makeClient();

  const result = await sendImageMessage({
    client,
    target: { type: 'message', id: 'om_parent_1' },
    imagePath: file,
    mode: 'card',
    title: 'Screenshot',
    caption: 'Attached below',
    alt: 'App screenshot',
  });

  assert.equal(calls.replies.length, 1);
  assert.equal(calls.creates.length, 0);
  const reply = calls.replies[0];
  assert.deepEqual(reply.path, { message_id: 'om_parent_1' });
  assert.equal(reply.data.msg_type, 'interactive');
  const card = JSON.parse(reply.data.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, 'Screenshot');
  assert.deepEqual(card.body.elements[0], {
    tag: 'img',
    img_key: 'img_v2_uploaded',
    alt: { tag: 'plain_text', content: 'App screenshot' },
    mode: 'fit_horizontal',
    preview: true,
  });
  assert.equal(result.mode, 'card');
  assert.equal(result.card_schema, '2.0');
  assert.equal(result.message_id, 'om_reply_1');
});

test('sendImageMessage surfaces upload and send failures as ImageSendError', async (t) => {
  const file = writePng(t);

  const uploadFail = makeClient({ uploadResponse: new Error('upload denied') });
  await assert.rejects(
    () =>
      sendImageMessage({
        client: uploadFail.client,
        target: { type: 'chat', id: 'oc_chat_1' },
        imagePath: file,
      }),
    (error) =>
      error instanceof ImageSendError &&
      /Failed to upload image/.test(error.message) &&
      /upload denied/.test(error.message),
  );

  const sendFail = makeClient({
    sendResponse: { code: 230001, msg: 'invalid receive_id' },
  });
  await assert.rejects(
    () =>
      sendImageMessage({
        client: sendFail.client,
        target: { type: 'chat', id: 'oc_chat_1' },
        imagePath: file,
      }),
    (error) =>
      error instanceof ImageSendError &&
      error.code === 'FEISHU_API_ERROR' &&
      /230001/.test(error.message),
  );
});

test('CLI main --help prints usage without touching the image or config', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await main(['--help'], { stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stdout.text.trim(), IMAGE_SEND_USAGE.trim());
  assert.equal(stderr.text, '');
});

test('CLI main --dry-run --json prints a machine-readable plan without credentials', async (t) => {
  const file = writePng(t);
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '--image',
      file,
      '--chat-id',
      'oc_chat_1',
      '--mode',
      'image',
      '--dry-run',
      '--json',
    ],
    { stdout, stderr, env: {} },
  );

  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  const result = JSON.parse(stdout.text);
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.equal(result.mode, 'image');
  assert.deepEqual(result.target, { type: 'chat', id: 'oc_chat_1' });
  assert.equal(result.image.path, path.resolve(file));
  assert.equal(result.image.bytes, PNG.length);
  assert.equal(result.image.ext, 'png');
  assert.equal(result.message.msg_type, 'image');
  assert.equal(JSON.parse(result.message.content).image_key.startsWith('img_'), true);
});

test('CLI main --dry-run --json card mode includes a Card 2.0 preview', async (t) => {
  const file = writePng(t);
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '--image',
      file,
      '--message-id',
      'om_parent_1',
      '--mode',
      'card',
      '--title',
      'Preview',
      '--caption',
      'Caption text',
      '--dry-run',
      '--json',
    ],
    { stdout, stderr, env: {} },
  );

  assert.equal(code, 0);
  const result = JSON.parse(stdout.text);
  assert.equal(result.mode, 'card');
  assert.equal(result.card.schema, '2.0');
  assert.equal(result.card.header.title.content, 'Preview');
  assert.equal(result.card.body.elements.some((entry) => entry.tag === 'img'), true);
  assert.equal(result.message.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(result.message.content), result.card);
});

test('CLI main rejects a missing image file with exit code 2', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '--image',
      path.join(os.tmpdir(), 'agent-lark-image-send-missing.png'),
      '--chat-id',
      'oc_chat_1',
      '--dry-run',
    ],
    { stdout, stderr, env: {} },
  );
  assert.equal(code, 2);
  assert.equal(stdout.text, '');
  assert.match(stderr.text, /agent-lark-image:/);
});

test('CLI main sends with injected client and prints a JSON result', async (t) => {
  const file = writePng(t);
  const envDir = tempDir(t);
  const envFile = path.join(envDir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const stdout = capture();
  const stderr = capture();
  const { client, calls } = makeClient();
  const code = await main(
    [
      '--image',
      file,
      '--chat-id',
      'oc_chat_1',
      '--mode',
      'card',
      '--title',
      'Live',
      '--json',
      '--env-file',
      envFile,
    ],
    {
      stdout,
      stderr,
      env: {},
      client,
      sdk: {},
      now: () => '2026-12-15T00:00:00.000Z',
    },
  );

  assert.equal(code, 0, stderr.text);
  assert.equal(calls.creates.length, 1);
  const result = JSON.parse(stdout.text);
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, undefined);
  assert.equal(result.image_key, 'img_v2_uploaded');
  assert.equal(result.message_id, 'om_create_1');
});
