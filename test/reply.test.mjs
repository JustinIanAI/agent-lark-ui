import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MAX_MESSAGE_CHARS, ReplyError, buildCardContent, chunkText, deliverReply } from '../src/reply.mjs';
import {
  REPLY_USAGE,
  UsageError,
  detectInlineLiteralEscapedNewline,
  main,
  parseReplyArgs,
  resolveReplyText,
} from '../src/reply-cli.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function mockClient({ onReply = undefined, onCreate = undefined } = {}) {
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
  return {
    stream: {
      write: (chunk) => {
        text += chunk;
      },
    },
    read: () => text,
  };
}

test('parseReplyArgs accepts message and chat forms, including --flag=value', () => {
  const message = parseReplyArgs(['--message-id', 'om_abc', '--text', 'hello', '--format', 'card', '--json']);
  assert.equal(message.messageId, 'om_abc');
  assert.equal(message.chatId, '');
  assert.equal(message.text, 'hello');
  assert.equal(message.format, 'card');
  assert.equal(message.json, true);

  const chat = parseReplyArgs(['--chat-id=oc_abc', '--text-file=-', '--env-file=/tmp/x.env']);
  assert.equal(chat.chatId, 'oc_abc');
  assert.equal(chat.textFile, '-');
  assert.equal(chat.envFile, '/tmp/x.env');
  assert.equal(chat.format, 'text');
});

test('parseReplyArgs rejects invalid combinations', () => {
  const cases = /** @type {any[]} */ ([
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
  ]);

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
    warnings: [],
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

test('card format auto-promotes a leading ATX heading into Card 2.0 header.title', async () => {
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
  assert.equal(card.config.width_mode, 'fill');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.elements, undefined);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Release' },
  });
  // The promoted heading is stripped from the body so it is never duplicated.
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '- item' }]);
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
      count === 2 ? { code: 99991, msg: 'invalid content' } : { code: 0, data: { message_id: 'om_ok' } },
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
    (error) => error instanceof ReplyError && /Failed to send chunk 1\/1: socket hang up/.test(error.message),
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
  await assert.rejects(deliverReply({ client, target: { type: 'topic', id: 'x' }, text: 'x' }), /Invalid reply target/);
});

test('resolveReplyText reads inline text, files and stdin', async (t) => {
  assert.equal(await resolveReplyText({ text: 'hello' }), 'hello');

  const dir = tempDir(t);
  const file = path.join(dir, 'reply.md');
  fs.writeFileSync(file, 'from file');
  assert.equal(await resolveReplyText({ textFile: file }), 'from file');

  assert.equal(
    await resolveReplyText({ textFile: '-' }, { stdin: /** @type {any} */ (Readable.from(['from stdin'])) }),
    'from stdin',
  );

  await assert.rejects(resolveReplyText({ textFile: path.join(dir, 'missing.md') }), /Text file not found/);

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

  const code = await main(['--message-id', 'om_target', '--text', 'hello', '--json', '--env-file', envFile], {
    env: {},
    client,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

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
  const code2 = await main(['--chat-id', 'oc_target', '--text-file', empty, '--env-file', envFile], {
    env: {},
    client,
    stdout: capture().stream,
    stderr: stderr.stream,
  });
  assert.equal(code2, 1);
  assert.match(stderr.read(), /Reply text is empty/);
});

test('main supports --text-file - from stdin', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const { client, calls } = mockClient();
  const stdout = capture();

  const code = await main(['--chat-id', 'oc_target', '--text-file', '-', '--env-file', envFile], {
    env: {},
    client,
    stdin: Readable.from(['piped text']),
    stdout: stdout.stream,
    stderr: capture().stream,
  });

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
  const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/agent-lark-reply.mjs');
  const result = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: agent-lark-reply\.mjs/);
  assert.equal(result.stderr, '');
});

function mockReactionClient({ listItems = [], listError = undefined, addError = undefined } = {}) {
  const reactionCalls = { lists: [], adds: [], deletes: [] };
  const { client, calls } = mockClient();
  client.im.messageReaction = {
    list: async (params) => {
      reactionCalls.lists.push(params);
      if (listError) throw listError;
      return {
        code: 0,
        data: {
          items:
            listItems.length > 0
              ? listItems
              : [
                  { reaction_id: 'app_reaction_1', operator: { operator_type: 'app' } },
                  { reaction_id: 'user_reaction_1', operator: { operator_type: 'user' } },
                ],
        },
      };
    },
    create: async (params) => {
      reactionCalls.adds.push(params);
      if (addError) throw addError;
      return { code: 0, data: { reaction_id: 'done_1' } };
    },
    delete: async (params) => {
      reactionCalls.deletes.push(params);
      return { code: 0 };
    },
  };
  return { client, calls, reactionCalls };
}

function writeReplyEnv(t) {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  return envFile;
}

test('parseReplyArgs supports --no-reaction and --done-emoji', () => {
  const opts = parseReplyArgs([
    '--message-id',
    'om_target',
    '--text',
    'hi',
    '--no-reaction',
    '--done-emoji',
    'THUMBSUP',
  ]);
  assert.equal(opts.noReaction, true);
  assert.equal(opts.doneEmoji, 'THUMBSUP');

  assert.equal(parseReplyArgs(['--message-id', 'om_target', '--text', 'hi', '--done-emoji', 'none']).doneEmoji, '');
  assert.equal(parseReplyArgs(['--message-id', 'om_target', '--text', 'hi', '--done-emoji=OFF']).doneEmoji, '');
  assert.equal(parseReplyArgs(['--message-id', 'om_target', '--text', 'hi', '--done-emoji', 'false']).doneEmoji, '');
  assert.throws(
    () => parseReplyArgs(['--message-id', 'om_target', '--text', 'hi', '--done-emoji', 'bad emoji!']),
    (error) => error instanceof UsageError && /--done-emoji/.test(error.message),
  );
  assert.throws(
    () => parseReplyArgs(['--message-id', 'om_target', '--text', 'hi', '--no-reaction=true']),
    /does not take a value/,
  );
});

test('main --message-id live reply replaces app working reaction with DONE', async (t) => {
  const envFile = writeReplyEnv(t);
  const { client, reactionCalls } = mockReactionClient();
  const stdout = capture();
  const stderr = capture();

  const code = await main(['--message-id', 'om_target', '--text', 'done', '--json', '--env-file', envFile], {
    env: {},
    client,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(code, 0, stderr.read());
  assert.equal(stderr.read(), '');
  const result = JSON.parse(stdout.read());
  assert.equal(result.ok, true);
  assert.deepEqual(result.reaction, { ok: true, removed: 1, added: 1, errors: [] });
  assert.deepEqual(reactionCalls.lists, [
    { path: { message_id: 'om_target' }, params: { reaction_type: 'OnIt', page_size: 50 } },
  ]);
  assert.deepEqual(reactionCalls.deletes, [{ path: { message_id: 'om_target', reaction_id: 'app_reaction_1' } }]);
  assert.deepEqual(reactionCalls.adds, [
    { path: { message_id: 'om_target' }, data: { reaction_type: { emoji_type: 'DONE' } } },
  ]);
});

test('main --message-id honors FEISHU_DONE_EMOJI and --done-emoji overrides', async (t) => {
  const envFile = writeReplyEnv(t);

  const override = mockReactionClient();
  const code = await main(
    ['--message-id', 'om_target', '--text', 'done', '--done-emoji', 'THUMBSUP', '--json', '--env-file', envFile],
    { env: {}, client: override.client, stdout: capture().stream, stderr: capture().stream },
  );
  assert.equal(code, 0);
  assert.equal(override.reactionCalls.adds[0].data.reaction_type.emoji_type, 'THUMBSUP');

  for (const disabled of ['none', 'off', 'false']) {
    const disabledDone = mockReactionClient();
    const out = capture();
    const code2 = await main(
      ['--message-id', 'om_target', '--text', 'done', '--done-emoji', disabled, '--json', '--env-file', envFile],
      { env: {}, client: disabledDone.client, stdout: out.stream, stderr: capture().stream },
    );
    assert.equal(code2, 0);
    assert.equal(disabledDone.reactionCalls.lists.length, 0, disabled);
    assert.equal(disabledDone.reactionCalls.deletes.length, 0, disabled);
    assert.equal(disabledDone.reactionCalls.adds.length, 0, disabled);
    assert.equal(JSON.parse(out.read()).reaction, undefined, disabled);
  }

  // A disabled config value still removes the bridge's working reaction.
  const envConfigOff = mockReactionClient();
  const codeOff = await main(['--message-id', 'om_target', '--text', 'done', '--json', '--env-file', envFile], {
    env: { FEISHU_DONE_EMOJI: 'none' },
    client: envConfigOff.client,
    stdout: capture().stream,
    stderr: capture().stream,
  });
  assert.equal(codeOff, 0);
  assert.equal(envConfigOff.reactionCalls.deletes.length, 1);
  assert.equal(envConfigOff.reactionCalls.adds.length, 0);

  const envConfig = mockReactionClient();
  const code3 = await main(['--message-id', 'om_target', '--text', 'done', '--json', '--env-file', envFile], {
    env: { FEISHU_DONE_EMOJI: 'CheckMark' },
    client: envConfig.client,
    stdout: capture().stream,
    stderr: capture().stream,
  });
  assert.equal(code3, 0);
  assert.equal(envConfig.reactionCalls.adds[0].data.reaction_type.emoji_type, 'CheckMark');
});

test('main skips reaction transition for --chat-id, --dry-run and --no-reaction', async (t) => {
  const envFile = writeReplyEnv(t);

  const chat = mockReactionClient();
  const chatCode = await main(['--chat-id', 'oc_target', '--text', 'hi', '--json', '--env-file', envFile], {
    env: {},
    client: chat.client,
    stdout: capture().stream,
    stderr: capture().stream,
  });
  assert.equal(chatCode, 0);
  assert.equal(chat.reactionCalls.lists.length, 0);
  assert.equal(chat.reactionCalls.adds.length, 0);

  const noReaction = mockReactionClient();
  const noReactionCode = await main(
    ['--message-id', 'om_target', '--text', 'hi', '--no-reaction', '--json', '--env-file', envFile],
    { env: {}, client: noReaction.client, stdout: capture().stream, stderr: capture().stream },
  );
  assert.equal(noReactionCode, 0);
  assert.equal(noReaction.reactionCalls.lists.length, 0);
  assert.equal(noReaction.reactionCalls.adds.length, 0);
  assert.equal(noReaction.reactionCalls.deletes.length, 0);

  const dry = mockReactionClient();
  const dryCode = await main(['--message-id', 'om_target', '--text', 'hi', '--dry-run', '--json'], {
    env: {},
    client: dry.client,
    stdout: capture().stream,
    stderr: capture().stream,
  });
  assert.equal(dryCode, 0);
  assert.equal(dry.reactionCalls.lists.length, 0);
  assert.equal(dry.reactionCalls.adds.length, 0);
  assert.equal(dry.calls.length, 0);
});

test('main --message-id still succeeds when the reaction API fails', async (t) => {
  const envFile = writeReplyEnv(t);
  const { client, calls } = mockReactionClient({
    listError: new Error('reaction API unavailable'),
  });
  const stdout = capture();
  const stderr = capture();

  const code = await main(['--message-id', 'om_target', '--text', 'hi', '--json', '--env-file', envFile], {
    env: {},
    client,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(code, 0);
  const result = JSON.parse(stdout.read());
  assert.equal(result.ok, true);
  assert.deepEqual(result.message_ids, ['om_reply_1']);
  assert.equal(result.reaction.ok, false);
  assert.equal(result.reaction.added, 1);
  assert.equal(calls.length, 1);
  assert.match(stderr.read(), /reaction/i);
});

// ---------------------------------------------------------------------------
// S2-T4 (Slice 2): feed-dedup warnings[] integration (REQ-RA-012)
// ---------------------------------------------------------------------------

test('S2-T4: deliverReply appends FEED_SUPPRESSED warning when feedDedup suppresses', async () => {
  const { client } = mockClient();
  const suppressed = [];
  const feedDedup = {
    decide: (input) => {
      suppressed.push(input);
      return {
        action: 'suppress',
        reason: 'cooldown_active',
        suppressed_count: 2,
        next_allowed_at: '2026-12-18T00:00:30.000Z',
      };
    },
  };
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    text: 'hello',
    feedDedup,
    chatId: 'oc_chat_1',
    dedupKey: 'agent:1:event',
  });
  assert.equal(result.ok, true, 'suppressed decision still returns ok');
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_SUPPRESSED',
      reason: 'cooldown_active',
      suppressed_count: 2,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    },
  ]);
  assert.equal(suppressed.length, 1, 'feedDedup.decide called once');
  assert.equal(suppressed[0].chatId, 'oc_chat_1');
  assert.equal(suppressed[0].dedupKey, 'agent:1:event');
});

test('NB-1 (Codex R2): deliverReply({ auditPath }) records feed_suppressed via the lazy audit import', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-reply-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auditPath = path.join(dir, 'audit.jsonl');
  const { client } = mockClient();
  const feedDedup = {
    decide: () => ({
      action: 'suppress',
      reason: 'cooldown_active',
      suppressed_count: 1,
      next_allowed_at: '2026-12-18T00:00:30.000Z',
    }),
  };
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    text: 'hello',
    feedDedup,
    chatId: 'oc_chat_1',
    dedupKey: 'agent:1:event',
    auditPath,
  });
  assert.equal(result.ok, true);
  assert.equal((result.warnings ?? []).length, 1, 'FEED_SUPPRESSED warning surfaced');
  const { createAuditLog } = await import('../src/audit-metrics.mjs');
  const events = createAuditLog({ filePath: auditPath }).readEvents();
  assert.equal(events.length, 1, 'feed_suppressed recorded via auditPath');
  assert.equal(events[0].event, 'feed_suppressed');
  assert.equal(events[0].outcome, 'suppress');
});

test('S2-T4: deliverReply appends FEED_COALESCED warning when feedDedup coalesces', async () => {
  const { client } = mockClient();
  const feedDedup = {
    decide: () => ({
      action: 'coalesce',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    }),
  };
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    text: 'hello',
    feedDedup,
    chatId: 'oc_chat_1',
    dedupKey: 'agent:1:event',
  });
  assert.deepEqual(result.warnings, [
    {
      code: 'FEED_COALESCED',
      reason: 'burst_cap_exceeded',
      suppressed_count: 5,
      next_allowed_at: '2026-12-18T00:05:00.000Z',
    },
  ]);
});

test('S2-T4: priority bypass via feedDedup produces NO warning', async () => {
  const { client, calls } = mockClient();
  const feedDedup = {
    decide: () => ({
      action: 'send',
      reason: 'priority_bypass',
      suppressed_count: 0,
      next_allowed_at: null,
    }),
  };
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    text: 'hello',
    feedDedup,
    chatId: 'oc_chat_1',
    dedupKey: 'agent:1:event',
  });
  assert.deepEqual(result.warnings, [], 'priority bypass never warns');
  assert.equal(calls.length, 1, 'the message was still sent');
});

test('S2-T4: without feedDedup the result envelope is unchanged (backward compatible)', async () => {
  const { client } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_chat_1' },
    text: 'hello',
  });
  assert.deepEqual(result.warnings, []);
});

// ---------------------------------------------------------------------------
// PR-4: CLI literal \n / \r\n warning (LITERAL_ESCAPED_NEWLINE)
// ---------------------------------------------------------------------------

test('detectInlineLiteralEscapedNewline detects literal \\n and \\r\\n only for inline --text', () => {
  for (const sample of ['line1\\nline2', 'line1\\r\\nline2', '\\n', 'end\\n', 'a\\\\\\nb', 'a\\\\r\\nb']) {
    const warning = detectInlineLiteralEscapedNewline({ text: sample }, sample);
    assert.ok(warning, `expected warning for ${JSON.stringify(sample)}`);
    assert.equal(warning.code, 'LITERAL_ESCAPED_NEWLINE');
    assert.match(warning.message, /--text/);
    assert.match(warning.suggestion, /--text-file/);
  }

  // Escaped backslashes (even number of preceding backslashes) and real newlines must not trigger.
  for (const safe of [
    'plain text',
    'real\nnewline',
    'real\r\nnewline',
    'escaped\\\\nbackslash',
    'escaped\\\\r\\\\nbackslash',
    'quad\\\\\\\\nbackslash',
    'cr-only\\r\\\\n',
    'tab\\tvalue',
    'trailing\\',
  ]) {
    assert.equal(
      detectInlineLiteralEscapedNewline({ text: safe }, safe),
      null,
      `expected no warning for ${JSON.stringify(safe)}`,
    );
  }

  // Never triggers when opts.text is undefined (--text-file or stdin -).
  assert.equal(detectInlineLiteralEscapedNewline({ text: undefined }, 'line1\\nline2'), null);
  assert.equal(detectInlineLiteralEscapedNewline({}, 'line1\\r\\nline2'), null);
});

test('main --dry-run --json warns on inline --text with literal \\n and \\r\\n without mutating text', async () => {
  for (const rawText of ['line1\\nline2', 'line1\\r\\nline2']) {
    const stdout = capture();
    const stderr = capture();
    const code = await main(['--chat-id', 'oc_target', '--text', rawText, '--dry-run', '--json'], {
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0);
    const result = JSON.parse(stdout.read());
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['LITERAL_ESCAPED_NEWLINE'],
    );
    assert.equal(JSON.parse(result.payloads[0].content).text, rawText, 'text must not be unescaped or mutated');
    assert.match(stderr.read(), /\[warn\] LITERAL_ESCAPED_NEWLINE:/);
  }
});

test('main live delivery includes LITERAL_ESCAPED_NEWLINE warning and leaves delivered text unchanged', async (t) => {
  const envFile = writeReplyEnv(t);
  for (const rawText of ['hello\\nworld', 'hello\\r\\nworld']) {
    const { client, calls } = mockClient();
    const stdout = capture();
    const stderr = capture();
    const code = await main(['--chat-id', 'oc_target', '--text', rawText, '--json', '--env-file', envFile], {
      env: {},
      client,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    assert.equal(code, 0);
    const result = JSON.parse(stdout.read());
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['LITERAL_ESCAPED_NEWLINE'],
    );
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].params.data.content).text, rawText, 'delivered text must remain verbatim');
    assert.match(stderr.read(), /\[warn\] LITERAL_ESCAPED_NEWLINE:/);
  }
});

test('main does not emit LITERAL_ESCAPED_NEWLINE for escaped backslashes, --text-file, or stdin (-)', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'FEISHU_APP_ID=cli_x\nFEISHU_APP_SECRET=secret\n');
  const file = path.join(dir, 'literal.txt');
  fs.writeFileSync(file, 'line1\\nline2\\r\\nline3');

  // 1. Escaped backslash in inline --text (--dry-run)
  const escapedOut = capture();
  const escapedErr = capture();
  const escapedCode = await main(
    ['--chat-id', 'oc_target', '--text', 'path\\\\name\\\\r\\\\n', '--dry-run', '--json'],
    { env: {}, stdout: escapedOut.stream, stderr: escapedErr.stream },
  );
  assert.equal(escapedCode, 0);
  assert.deepEqual(JSON.parse(escapedOut.read()).warnings, []);
  assert.equal(escapedErr.read(), '');

  // 2. --text-file <path> (--dry-run and live)
  const fileDryOut = capture();
  const fileDryCode = await main(['--chat-id', 'oc_target', '--text-file', file, '--dry-run', '--json'], {
    env: {},
    stdout: fileDryOut.stream,
    stderr: capture().stream,
  });
  assert.equal(fileDryCode, 0);
  assert.deepEqual(JSON.parse(fileDryOut.read()).warnings, []);

  const fileLive = mockClient();
  const fileLiveOut = capture();
  const fileLiveCode = await main(['--chat-id', 'oc_target', '--text-file', file, '--json', '--env-file', envFile], {
    env: {},
    client: fileLive.client,
    stdout: fileLiveOut.stream,
    stderr: capture().stream,
  });
  assert.equal(fileLiveCode, 0);
  assert.deepEqual(JSON.parse(fileLiveOut.read()).warnings, []);
  assert.equal(JSON.parse(fileLive.calls[0].params.data.content).text, 'line1\\nline2\\r\\nline3');

  // 3. --text-file - (stdin, --dry-run and live)
  const stdinDryOut = capture();
  const stdinDryCode = await main(['--chat-id', 'oc_target', '--text-file', '-', '--dry-run', '--json'], {
    env: {},
    stdin: Readable.from(['stdin\\nliteral\\r\\n']),
    stdout: stdinDryOut.stream,
    stderr: capture().stream,
  });
  assert.equal(stdinDryCode, 0);
  assert.deepEqual(JSON.parse(stdinDryOut.read()).warnings, []);

  const stdinLive = mockClient();
  const stdinLiveOut = capture();
  const stdinLiveCode = await main(['--chat-id', 'oc_target', '--text-file', '-', '--json', '--env-file', envFile], {
    env: {},
    client: stdinLive.client,
    stdin: Readable.from(['stdin\\nliteral\\r\\n']),
    stdout: stdinLiveOut.stream,
    stderr: capture().stream,
  });
  assert.equal(stdinLiveCode, 0);
  assert.deepEqual(JSON.parse(stdinLiveOut.read()).warnings, []);
  assert.equal(JSON.parse(stdinLive.calls[0].params.data.content).text, 'stdin\\nliteral\\r\\n');
});

test('main preserves --strict semantics and merges IMPLICIT_TITLE_FALLBACK with LITERAL_ESCAPED_NEWLINE', async () => {
  // Without --title or heading: both IMPLICIT_TITLE_FALLBACK and LITERAL_ESCAPED_NEWLINE are surfaced.
  const mergedOut = capture();
  const mergedErr = capture();
  const mergedCode = await main(
    ['--chat-id', 'oc_target', '--text', 'line1\\nline2', '--format', 'card', '--dry-run', '--json'],
    { env: {}, stdout: mergedOut.stream, stderr: mergedErr.stream },
  );
  assert.equal(mergedCode, 0);
  assert.deepEqual(
    JSON.parse(mergedOut.read()).warnings.map((w) => w.code),
    ['IMPLICIT_TITLE_FALLBACK', 'LITERAL_ESCAPED_NEWLINE'],
  );
  assert.match(mergedErr.read(), /\[warn\] IMPLICIT_TITLE_FALLBACK:/);
  assert.match(mergedErr.read(), /\[warn\] LITERAL_ESCAPED_NEWLINE:/);

  // --strict without title/heading still fails closed with exit 2 (MISSING_CARD_TITLE).
  const strictFailErr = capture();
  const strictFailCode = await main(
    ['--chat-id', 'oc_target', '--text', 'line1\\nline2', '--format', 'card', '--strict', '--dry-run', '--json'],
    { env: {}, stdout: capture().stream, stderr: strictFailErr.stream },
  );
  assert.equal(strictFailCode, 2);
  assert.match(strictFailErr.read(), /MISSING_CARD_TITLE/);

  // --strict with explicit --title still succeeds (exit 0) and emits LITERAL_ESCAPED_NEWLINE non-blockingly.
  const strictOkOut = capture();
  const strictOkCode = await main(
    [
      '--chat-id',
      'oc_target',
      '--text',
      'line1\\nline2',
      '--format',
      'card',
      '--title',
      'Status',
      '--strict',
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: strictOkOut.stream, stderr: capture().stream },
  );
  assert.equal(strictOkCode, 0);
  const strictOkResult = JSON.parse(strictOkOut.read());
  assert.equal(strictOkResult.ok, true);
  assert.deepEqual(
    strictOkResult.warnings.map((w) => w.code),
    ['LITERAL_ESCAPED_NEWLINE'],
  );
});

test('REPLY_USAGE guides users toward --text-file or stdin (-) for multi-line messages', () => {
  assert.match(REPLY_USAGE, /--text\s+<string>[\s\S]*--text-file/);
  assert.match(REPLY_USAGE, /multi-line/i);
  assert.match(REPLY_USAGE, /--text-file\s+-/);
});
