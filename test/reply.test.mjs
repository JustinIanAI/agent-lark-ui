import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MAX_MESSAGE_CHARS,
  ReplyError,
  UsageError,
  buildCardContent,
  chunkText,
  deliverReply,
  main,
  parseReplyArgs,
  resolveReplyText,
} from '../src/reply.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockClient({ onReply, onCreate } = {}) {
  const calls = [];
  const client = {
    im: {
      message: {
        reply: async (params) => {
          calls.push({ kind: 'reply', params });
          if (onReply) return onReply(params, calls.length);
          return { code: 0, msg: 'ok', data: { message_id: `om_reply_${calls.length}` } };
        },
        create: async (params) => {
          calls.push({ kind: 'create', params });
          if (onCreate) return onCreate(params, calls.length);
          return { code: 0, msg: 'ok', data: { message_id: `om_create_${calls.length}` } };
        },
      },
    },
  };
  return { client, calls };
}

function capture() {
  let text = '';
  return { stream: { write: (chunk) => { text += chunk; } }, read: () => text };
}

test('parseReplyArgs accepts message and chat forms, including --flag=value', () => {
  const message = parseReplyArgs([
    '--message-id',
    'om_abc',
    '--text',
    'hello',
    '--format',
    'card',
    '--json',
  ]);
  assert.equal(message.messageId, 'om_abc');
  assert.equal(message.chatId, '');
  assert.equal(message.text, 'hello');
  assert.equal(message.format, 'card');
  assert.equal(message.json, true);

  const chat = parseReplyArgs([
    '--chat-id=oc_abc',
    '--text-file=-',
    '--env-file=/tmp/x.env',
  ]);
  assert.equal(chat.chatId, 'oc_abc');
  assert.equal(chat.textFile, '-');
  assert.equal(chat.envFile, '/tmp/x.env');
  assert.equal(chat.format, 'text');
});

test('parseReplyArgs rejects invalid combinations', () => {
  const cases = [
    [[], /One of --message-id or --chat-id is required/],
    [['--message-id', 'om_a', '--chat-id', 'oc_b', '--text', 'x'], /exactly one of --message-id or --chat-id/],
    [['--message-id', 'om_a'], /One of --text or --text-file is required/],
    [['--message-id', 'om_a', '--text', 'x', '--text-file', 'f'], /exactly one of --text or --text-file/],
    [['--message-id', 'om_a', '--text', 'x', '--format', 'html'], /--format must be "text" or "card"/],
    [['--message-id', 'om_a', '--text', 'x', '--nope', 'y'], /Unknown option/],
    [['--message-id'], /Missing value for --message-id/],
    [['--message-id', '--text', 'x'], /Missing value for --message-id/],
    [['--message-id', 'om_a', '--text='], /Empty value for --text/],
    [['--message-id', 'oc_wrong', '--text', 'x'], /must start with "om_"/],
    [['--chat-id', 'om_wrong', '--text', 'x'], /must start with "oc_"/],
    [['--message-id', 'om_a', '--text', 'x', '--json=true'], /does not take a value/],
    [['positional'], /Unexpected argument/],
  ];

  for (const [argv, pattern] of cases) {
    assert.throws(
      () => parseReplyArgs(argv),
      (error) => error instanceof UsageError && pattern.test(error.message),
      `argv=${JSON.stringify(argv)}`,
    );
  }
});

test('--help short-circuits target/content validation', () => {
  assert.equal(parseReplyArgs(['--help']).help, true);
  assert.equal(parseReplyArgs(['-h']).help, true);
});

test('chunkText splits on line boundaries and keeps chunks under the cap', () => {
  assert.deepEqual(chunkText('aaaa\nbbbb', 5), ['aaaa', 'bbbb']);
  assert.deepEqual(chunkText('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(chunkText('😀😀😀', 2), ['😀😀', '😀']);
  assert.deepEqual(chunkText('one\n\ntwo', 100), ['one\n\ntwo']);
  assert.deepEqual(chunkText('   \n\n  '), []);
  assert.deepEqual(chunkText(null), []);
});

test('chunkText defaults to the conservative message cap', () => {
  const text = 'a'.repeat(MAX_MESSAGE_CHARS + 10);
  const chunks = chunkText(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, MAX_MESSAGE_CHARS);
  assert.equal(chunks[1].length, 10);
});

test('deliverReply replies to a message with text content', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'message', id: 'om_target' },
    text: 'hello',
  });

  assert.deepEqual(result, {
    ok: true,
    target: { type: 'message', id: 'om_target' },
    format: 'text',
    chunks: 1,
    message_ids: ['om_reply_1'],
  });
  assert.equal(calls[0].kind, 'reply');
  assert.equal(calls[0].params.path.message_id, 'om_target');
  assert.equal(calls[0].params.data.msg_type, 'text');
  assert.deepEqual(JSON.parse(calls[0].params.data.content), { text: 'hello' });
});

test('deliverReply sends to a chat with receive_id_type chat_id', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: 'hello',
  });

  assert.equal(result.message_ids[0], 'om_create_1');
  assert.equal(calls[0].kind, 'create');
  assert.equal(calls[0].params.params.receive_id_type, 'chat_id');
  assert.equal(calls[0].params.data.receive_id, 'oc_target');
  assert.equal(calls[0].params.path, undefined);
});

test('card format builds a Card 2.0 interactive card with a Markdown block', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Release\n\n- item',
    format: 'card',
  });

  assert.equal(calls[0].params.data.msg_type, 'interactive');
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.wide_screen_mode, true);
  assert.equal(card.config.update_multi, true);
  assert.equal(card.elements, undefined);
  assert.equal(card.body.elements[0].tag, 'markdown');
  assert.equal(card.body.elements[0].content, '# Release\n\n- item');
});

test('buildCardContent is valid JSON', () => {
  const card = JSON.parse(buildCardContent('hello "world"'));
  assert.equal(card.schema, '2.0');
  assert.equal(card.body.elements[0].content, 'hello "world"');
});

test('deliverReply chunks oversized text into multiple messages', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'message', id: 'om_target' },
    text: 'aaaa\nbbbb\ncccc',
    maxChars: 4,
  });

  assert.equal(calls.length, 3);
  assert.equal(result.chunks, 3);
  assert.deepEqual(result.message_ids, ['om_reply_1', 'om_reply_2', 'om_reply_3']);
  assert.deepEqual(
    calls.map((call) => JSON.parse(call.params.data.content).text),
    ['aaaa', 'bbbb', 'cccc'],
  );
});

test('deliverReply reports a Feishu business error with partial progress', async () => {
  const { client } = mockClient({
    onReply: (_params, count) =>
      count === 2
        ? { code: 99991, msg: 'invalid content' }
        : { code: 0, data: { message_id: 'om_ok' } },
  });

  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'message', id: 'om_target' },
      text: 'aaaa\nbbbb',
      maxChars: 4,
    }),
    (error) => {
      assert.ok(error instanceof ReplyError);
      assert.match(error.message, /chunk 2\/2/);
      assert.match(error.message, /code=99991/);
      assert.equal(error.delivered, 1);
      assert.deepEqual(error.messageIds, ['om_ok']);
      return true;
    },
  );
});

test('deliverReply wraps SDK exceptions', async () => {
  const { client } = mockClient({
    onCreate: () => {
      throw new Error('socket hang up');
    },
  });

  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_target' },
      text: 'hello',
    }),
    (error) =>
      error instanceof ReplyError &&
      /Failed to send chunk 1\/1: socket hang up/.test(error.message),
  );
});

test('deliverReply rejects empty text and invalid clients/targets', async () => {
  const { client } = mockClient();
  await assert.rejects(
    deliverReply({ client, target: { type: 'chat', id: 'oc_x' }, text: '   ' }),
    /Reply text is empty/,
  );
  await assert.rejects(
    deliverReply({ client: null, target: { type: 'chat', id: 'oc_x' }, text: 'x' }),
    /SDK client is not available/,
  );
  await assert.rejects(
    deliverReply({ client, target: { type: 'topic', id: 'x' }, text: 'x' }),
    /Invalid reply target/,
  );
});

test('resolveReplyText reads inline text, files and stdin', async (t) => {
  assert.equal(await resolveReplyText({ text: 'hello' }), 'hello');

  const dir = tempDir(t);
  const file = path.join(dir, 'reply.md');
  fs.writeFileSync(file, 'from file');
  assert.equal(await resolveReplyText({ textFile: file }), 'from file');

  assert.equal(
    await resolveReplyText({ textFile: '-' }, { stdin: Readable.from(['from stdin']) }),
    'from stdin',
  );

  await assert.rejects(
    resolveReplyText({ textFile: path.join(dir, 'missing.md') }),
    /Text file not found/,
  );

  const empty = path.join(dir, 'empty.md');
  fs.writeFileSync(empty, '  \n');
  await assert.rejects(resolveReplyText({ textFile: empty }), /Reply text is empty/);
});

test('main prints a JSON result on success', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const { client } = mockClient();
  const stdout = capture();
  const stderr = capture();

  const code = await main(
    ['--message-id', 'om_target', '--text', 'hello', '--json', '--env-file', envFile],
    { env: {}, client, stdout: stdout.stream, stderr: stderr.stream },
  );

  assert.equal(code, 0);
  const result = JSON.parse(stdout.read());
  assert.equal(result.ok, true);
  assert.deepEqual(result.message_ids, ['om_reply_1']);
  assert.equal(stderr.read(), '');
});

test('main returns 2 for usage errors and 1 for delivery errors', async (t) => {
  const invalid = capture();
  const code = await main([], {
    env: {},
    stdout: capture().stream,
    stderr: invalid.stream,
  });
  assert.equal(code, 2);
  assert.match(invalid.read(), /required/);

  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const empty = path.join(dir, 'empty.md');
  fs.writeFileSync(empty, '');

  const { client } = mockClient();
  const stderr = capture();
  const code2 = await main(
    ['--chat-id', 'oc_target', '--text-file', empty, '--env-file', envFile],
    { env: {}, client, stdout: capture().stream, stderr: stderr.stream },
  );
  assert.equal(code2, 1);
  assert.match(stderr.read(), /Reply text is empty/);
});

test('main supports --text-file - from stdin', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const { client, calls } = mockClient();
  const stdout = capture();

  const code = await main(
    ['--chat-id', 'oc_target', '--text-file', '-', '--env-file', envFile],
    {
      env: {},
      client,
      stdin: Readable.from(['piped text']),
      stdout: stdout.stream,
      stderr: capture().stream,
    },
  );

  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].params.data.content).text, 'piped text');
});

test('main --help exits 0 and prints usage without loading config', async () => {
  const stdout = capture();
  const code = await main(['--help'], {
    env: {},
    stdout: stdout.stream,
    stderr: capture().stream,
  });

  assert.equal(code, 0);
  assert.match(stdout.read(), /Usage: agent-lark-reply\.mjs/);
  assert.match(stdout.read(), /--message-id/);
});

test('bin/agent-lark-reply.mjs runs --help as an executable module', () => {
  const bin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../bin/agent-lark-reply.mjs',
  );
  const result = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: agent-lark-reply\.mjs/);
  assert.equal(result.stderr, '');
});
