import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TableSendError,
  sendTableCard,
} from '../src/table-send.mjs';
import {
  TABLE_SEND_USAGE,
  UsageError,
  main,
  parseTableSendArgs,
} from '../src/table-send-cli.mjs';
import * as publicApi from '../src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('synthetic-png-body'),
]);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-table-send-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePng(t, name = 'matrix.png') {
  const dir = tempDir(t);
  const file = path.join(dir, name);
  fs.writeFileSync(file, PNG);
  return file;
}

function writeJson(t, name, value) {
  const dir = tempDir(t);
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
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

function collectByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) collectByTag(entry, tag, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (node.tag === tag) out.push(node);
  for (const value of Object.values(node)) collectByTag(value, tag, out);
  return out;
}

const NATIVE_TABLE = {
  title: '本周发布指标',
  columns: [
    { name: 'service', display_name: '服务' },
    { name: 'p95', display_name: 'P95' },
    { name: 'status', display_name: '状态', data_type: 'options' },
  ],
  rows: [
    { service: 'api', p95: '128ms', status: { text: '正常', color: 'green' } },
    { service: 'worker', p95: '340ms', status: { text: '需关注', color: 'orange' } },
  ],
};

const LONG_TABLE = {
  title: '发布方案对比',
  columns: [
    { name: 'plan', display_name: '方案' },
    { name: 'detail', display_name: '说明' },
  ],
  rows: [
    {
      plan: '方案 A',
      detail: '先在灰度环境观察核心指标，确认稳定后再逐步放量到全部线上实例。',
    },
  ],
};

const WIDE_TABLE = {
  title: '多区域容量矩阵',
  mode: 'wide_fallback',
  columns: [
    { name: 'region', display_name: '区域' },
    { name: 'a', display_name: 'A' },
    { name: 'b', display_name: 'B' },
    { name: 'c', display_name: 'C' },
    { name: 'd', display_name: 'D' },
    { name: 'e', display_name: 'E' },
    { name: 'f', display_name: 'F' },
  ],
  rows: [{ region: 'cn-east', a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }],
};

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

test('parseTableSendArgs parses all documented flags', () => {
  const opts = parseTableSendArgs([
    '--table',
    'examples/table-native-metrics.json',
    '--chat-id',
    'oc_chat_1',
    '--title',
    'Release metrics',
    '--mode',
    'native_table',
    '--image',
    '/tmp/matrix.png',
    '--env-file',
    '/tmp/.env',
    '--dry-run',
    '--json',
  ]);
  assert.equal(opts.table, 'examples/table-native-metrics.json');
  assert.equal(opts.chatId, 'oc_chat_1');
  assert.equal(opts.messageId, '');
  assert.equal(opts.title, 'Release metrics');
  assert.equal(opts.mode, 'native_table');
  assert.equal(opts.image, '/tmp/matrix.png');
  assert.equal(opts.envFile, '/tmp/.env');
  assert.equal(opts.dryRun, true);
  assert.equal(opts.json, true);
  assert.equal(opts.help, false);
});

test('parseTableSendArgs defaults, stdin, mode override and validation errors', () => {
  const defaults = parseTableSendArgs([
    '--table',
    '-',
    '--message-id',
    'om_msg_1',
  ]);
  assert.equal(defaults.table, '-');
  assert.equal(defaults.messageId, 'om_msg_1');
  assert.equal(defaults.mode, 'auto');
  assert.equal(defaults.image, '');
  assert.equal(defaults.envFile, undefined);
  assert.equal(defaults.dryRun, false);
  assert.equal(defaults.json, false);

  // Dry-run permits omitting the target.
  const dry = parseTableSendArgs(['--table', 'x.json', '--dry-run']);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.chatId, '');
  assert.equal(dry.messageId, '');

  assert.throws(() => parseTableSendArgs([]), /--table <path\|-> is required/);
  assert.throws(
    () => parseTableSendArgs(['--table', 'x.json']),
    /One of --message-id or --chat-id is required/,
  );
  assert.throws(
    () =>
      parseTableSendArgs([
        '--table',
        'x.json',
        '--chat-id',
        'oc_1',
        '--message-id',
        'om_1',
      ]),
    /exactly one/,
  );
  assert.throws(
    () => parseTableSendArgs(['--table', 'x.json', '--chat-id', 'om_1']),
    /--chat-id must start with "oc_"/,
  );
  assert.throws(
    () => parseTableSendArgs(['--table', 'x.json', '--message-id', 'oc_1']),
    /--message-id must start with "om_"/,
  );
  assert.throws(
    () =>
      parseTableSendArgs([
        '--table',
        'x.json',
        '--chat-id',
        'oc_1',
        '--mode',
        'grid',
      ]),
    /--mode must be one of/,
  );
  assert.throws(
    () => parseTableSendArgs(['--table', 'x.json', '--bogus', 'x']),
    /Unknown option/,
  );
  assert.throws(
    () => parseTableSendArgs(['--table', 'x.json', '--dry-run=yes']),
    /does not take a value/,
  );
  assert.throws(() => parseTableSendArgs(['--table']), /Missing value/);

  assert.equal(parseTableSendArgs(['--help']).help, true);
  assert.equal(parseTableSendArgs(['-h']).help, true);
});

test('sendTableCard sends a native table card to a chat', async () => {
  const { client, calls } = makeClient();
  const result = await sendTableCard({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    table: NATIVE_TABLE,
    title: '指标日报',
  });

  assert.equal(calls.creates.length, 1);
  assert.equal(calls.replies.length, 0);
  assert.equal(calls.uploads.length, 0);
  const payload = calls.creates[0];
  assert.equal(payload.params.receive_id_type, 'chat_id');
  assert.equal(payload.data.receive_id, 'oc_chat_1');
  assert.equal(payload.data.msg_type, 'interactive');
  const card = JSON.parse(payload.data.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, '指标日报');
  assert.equal(collectByTag(card, 'table').length, 1);
  assert.equal(collectByTag(card, 'table')[0].rows[0].status[0].text, '正常');

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'native_table');
  assert.equal(result.msg_type, 'interactive');
  assert.equal(result.card_schema, '2.0');
  assert.equal(result.message_id, 'om_create_1');
  assert.equal(result.image_key, undefined);
  assert.deepEqual(result.target, { type: 'chat', id: 'oc_chat_1' });
});

test('sendTableCard replies to a message and honors explicit mode override', async () => {
  const { client, calls } = makeClient();
  const result = await sendTableCard({
    client,
    target: { type: 'message', id: 'om_parent_1' },
    table: { ...NATIVE_TABLE, mode: 'kv_cards' },
    subtitle: '灰度中数据',
  });

  assert.equal(calls.replies.length, 1);
  assert.equal(calls.creates.length, 0);
  const reply = calls.replies[0];
  assert.deepEqual(reply.path, { message_id: 'om_parent_1' });
  const card = JSON.parse(reply.data.content);
  assert.equal(collectByTag(card, 'table').length, 0);
  assert.equal(card.body.elements.some((element) => element.tag === 'markdown'), true);
  assert.equal(result.mode, 'kv_cards');
  assert.equal(result.message_id, 'om_reply_1');
});

test('sendTableCard uploads --image only for wide_fallback and embeds a zoomable img', async (t) => {
  const file = writePng(t);
  const { client, calls } = makeClient();

  const wide = await sendTableCard({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    table: WIDE_TABLE,
    imagePath: file,
  });
  assert.equal(calls.uploads.length, 1);
  assert.deepEqual(calls.uploads[0], { image_type: 'message', bytes: PNG.length });
  const wideCard = JSON.parse(calls.creates[0].data.content);
  const imgs = collectByTag(wideCard, 'img');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].img_key, 'img_v2_uploaded');
  assert.equal(
    wideCard.body.elements.some(
      (element) =>
        element.tag === 'markdown' &&
        element.content === '共 7 列 × 1 行，点击图片可全屏缩放查看',
    ),
    true,
  );
  assert.equal(wide.mode, 'wide_fallback');
  assert.equal(wide.image_key, 'img_v2_uploaded');
  assert.equal(wide.bytes, PNG.length);
  assert.equal(wide.ext, 'png');

  // Non-wide tables never upload the image.
  const native = await sendTableCard({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    table: NATIVE_TABLE,
    imagePath: file,
  });
  assert.equal(calls.uploads.length, 1);
  assert.equal(native.mode, 'native_table');
  assert.equal(native.image_key, undefined);
  const nativeCard = JSON.parse(calls.creates[1].data.content);
  assert.equal(collectByTag(nativeCard, 'img').length, 0);
});

test('sendTableCard surfaces upload, API and validation failures as TableSendError', async (t) => {
  const file = writePng(t);

  const uploadFail = makeClient({ uploadResponse: new Error('upload denied') });
  await assert.rejects(
    () =>
      sendTableCard({
        client: uploadFail.client,
        target: { type: 'chat', id: 'oc_chat_1' },
        table: WIDE_TABLE,
        imagePath: file,
      }),
    (error) =>
      error instanceof TableSendError &&
      error.code === 'MEDIA_UPLOAD_FAILED' &&
      /Failed to upload image/.test(error.message) &&
      /upload denied/.test(error.message),
  );

  const apiFail = makeClient({
    sendResponse: { code: 230001, msg: 'invalid receive_id' },
  });
  await assert.rejects(
    () =>
      sendTableCard({
        client: apiFail.client,
        target: { type: 'chat', id: 'oc_chat_1' },
        table: NATIVE_TABLE,
      }),
    (error) =>
      error instanceof TableSendError &&
      error.code === 'FEISHU_API_ERROR' &&
      /230001/.test(error.message),
  );

  await assert.rejects(
    () =>
      sendTableCard({
        client: makeClient().client,
        target: { type: 'chat', id: 'oc_chat_1' },
        table: { ...NATIVE_TABLE, mode: 'grid' },
      }),
    (error) => error instanceof TableSendError && error.code === 'INVALID_TABLE',
  );

  await assert.rejects(
    () =>
      sendTableCard({
        client: {},
        target: { type: 'chat', id: 'oc_chat_1' },
        table: NATIVE_TABLE,
      }),
    (error) => error instanceof TableSendError && error.code === 'CLIENT_UNAVAILABLE',
  );

  await assert.rejects(
    () =>
      sendTableCard({
        client: makeClient().client,
        target: { type: 'message', id: 'bad' },
        table: NATIVE_TABLE,
      }),
    (error) => error instanceof TableSendError && error.code === 'INVALID_TARGET',
  );
});

test('CLI main --help prints usage without touching config', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await main(['--help'], { stdout, stderr });
  assert.equal(code, 0);
  assert.equal(stdout.text.trim(), TABLE_SEND_USAGE.trim());
  assert.equal(stderr.text, '');
});

test('CLI main --dry-run --json prints machine-readable plans for every mode', async (t) => {
  const cases = [
    ['examples/table-native-metrics.json', 'native_table', 4, 5],
    ['examples/table-long-comparison.json', 'kv_cards', 3, 3],
    ['examples/table-wide-matrix.json', 'wide_fallback', 7, 3],
  ];
  for (const [tablePath, expectedMode, columns, rows] of cases) {
    const stdout = capture();
    const stderr = capture();
    const code = await main(
      ['--table', tablePath, '--dry-run', '--json'],
      { stdout, stderr, env: {} },
    );
    assert.equal(code, 0, `${tablePath}: ${stderr.text}`);
    assert.equal(stderr.text, '', tablePath);
    const result = JSON.parse(stdout.text);
    assert.equal(result.ok, true, tablePath);
    assert.equal(result.dry_run, true, tablePath);
    assert.equal(result.mode, expectedMode, tablePath);
    assert.equal(result.requested_mode, 'auto', tablePath);
    assert.equal(result.card_schema, '2.0', tablePath);
    assert.equal(result.target, null, tablePath);
    assert.equal(result.table.columns, columns, tablePath);
    assert.equal(result.table.rows, rows, tablePath);
    assert.equal(result.card.schema, '2.0', tablePath);
    assert.equal(result.message.msg_type, 'interactive', tablePath);
    assert.deepEqual(JSON.parse(result.message.content), result.card);
    if (expectedMode === 'native_table') {
      assert.equal(collectByTag(result.card, 'table').length, 1, tablePath);
    } else {
      assert.equal(collectByTag(result.card, 'table').length, 0, tablePath);
    }
  }
});

test('CLI main --dry-run --mode override and --image attachment', async (t) => {
  const file = writePng(t);
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '--table',
      'examples/table-native-metrics.json',
      '--mode',
      'wide_fallback',
      '--image',
      file,
      '--title',
      '自定义标题',
      '--dry-run',
      '--json',
    ],
    { stdout, stderr, env: {} },
  );

  assert.equal(code, 0, stderr.text);
  const result = JSON.parse(stdout.text);
  assert.equal(result.mode, 'wide_fallback');
  assert.equal(result.requested_mode, 'wide_fallback');
  assert.equal(result.target, null);
  assert.equal(result.image.path, path.resolve(file));
  assert.equal(result.image.ext, 'png');
  assert.equal(result.card.header.title.content, '自定义标题');
  const imgs = collectByTag(result.card, 'img');
  assert.equal(imgs.length, 1);
  assert.match(imgs[0].img_key, /^img_/);
  assert.equal(
    result.card.body.elements.some(
      (element) =>
        element.tag === 'markdown' &&
        element.content.includes('点击图片可全屏缩放查看'),
    ),
    true,
  );
});

test('CLI main rejects missing/invalid table files, bad table specs and missing images with exit 2', async (t) => {
  const stdout = capture();
  const stderr = capture();
  const missing = await main(
    ['--table', path.join(os.tmpdir(), 'does-not-exist-table.json'), '--dry-run'],
    { stdout, stderr, env: {} },
  );
  assert.equal(missing, 2);
  assert.match(stderr.text, /agent-lark-table:/);

  const badJson = writeJson(t, 'bad.json', {});
  fs.writeFileSync(badJson, '{not json');
  const badJsonCode = await main(
    ['--table', badJson, '--dry-run'],
    { stdout: capture(), stderr: capture(), env: {} },
  );
  assert.equal(badJsonCode, 2);

  const invalidSpec = writeJson(t, 'invalid.json', {
    columns: [],
    rows: [],
  });
  const invalidStderr = capture();
  const invalidCode = await main(
    ['--table', invalidSpec, '--dry-run'],
    { stdout: capture(), stderr: invalidStderr, env: {} },
  );
  assert.equal(invalidCode, 2);
  assert.match(invalidStderr.text, /Invalid TableSpec/);

  const missingImageStderr = capture();
  const missingImage = await main(
    [
      '--table',
      'examples/table-wide-matrix.json',
      '--image',
      path.join(os.tmpdir(), 'agent-lark-table-missing.png'),
      '--dry-run',
      '--json',
    ],
    { stdout: capture(), stderr: missingImageStderr, env: {} },
  );
  assert.equal(missingImage, 2);
  assert.match(missingImageStderr.text, /agent-lark-table:/);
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
      '--table',
      'examples/table-wide-matrix.json',
      '--chat-id',
      'oc_chat_1',
      '--image',
      file,
      '--title',
      'Live matrix',
      '--json',
      '--env-file',
      envFile,
    ],
    { stdout, stderr, env: {}, client, sdk: {} },
  );

  assert.equal(code, 0, stderr.text);
  assert.equal(calls.uploads.length, 1);
  assert.equal(calls.creates.length, 1);
  const result = JSON.parse(stdout.text);
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, undefined);
  assert.equal(result.mode, 'wide_fallback');
  assert.equal(result.image_key, 'img_v2_uploaded');
  assert.equal(result.message_id, 'om_create_1');
});

test('bin/agent-lark-table.mjs dry-run proofs exit 0 for the three shipped examples', () => {
  const bin = path.join(ROOT, 'bin', 'agent-lark-table.mjs');
  assert.equal(fs.existsSync(bin), true);
  const cases = [
    ['examples/table-native-metrics.json', 'native_table'],
    ['examples/table-long-comparison.json', 'kv_cards'],
    ['examples/table-wide-matrix.json', 'wide_fallback'],
  ];
  for (const [tablePath, expectedMode] of cases) {
    const result = spawnSync(
      process.execPath,
      [bin, '--table', tablePath, '--dry-run', '--json'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `${tablePath}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true, tablePath);
    assert.equal(parsed.dry_run, true, tablePath);
    assert.equal(parsed.mode, expectedMode, tablePath);
    assert.equal(parsed.card.schema, '2.0', tablePath);
  }
});

test('public API exports the table surface', () => {
  for (const name of [
    'NATIVE_TABLE_MAX_COLUMNS',
    'NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH',
    'normalizeTableSpec',
    'assertValidTableSpec',
    'resolveTableLayoutMode',
    'renderTableElements',
    'renderTableCard',
    'sendTableCard',
  ]) {
    assert.notEqual(publicApi[name], undefined, name);
  }
});
