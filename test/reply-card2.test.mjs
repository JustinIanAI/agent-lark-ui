import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CARD_PAYLOAD_BYTE_LIMIT,
  MAX_REPLY_TITLE_LENGTH,
  REPLY_FOLD_MIN_BYTES,
  REPLY_HEADER_TEMPLATES,
  ReplyError,
  buildCardContent,
  buildReplyPayloads,
  deliverReply,
  parseMarkdownSegments,
} from '../src/reply.mjs';
import {
  UsageError,
  main,
  parseReplyArgs,
} from '../src/reply-cli.mjs';
import { resolveTableLayoutMode } from '../src/table-card.mjs';
import * as publicSurface from '../src/index.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function mockClient() {
  const calls = [];
  const client = {
    im: {
      message: {
        reply: async (params) => {
          calls.push({ kind: 'reply', params });
          return { code: 0, msg: 'ok', data: { message_id: `om_reply_${calls.length}` } };
        },
        create: async (params) => {
          calls.push({ kind: 'create', params });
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
    stream: { write: (chunk) => { text += chunk; } },
    read: () => text,
  };
}

function findTags(elements) {
  return elements.map((el) => el.tag);
}

const SHORT_TABLE_MD = [
  'Intro paragraph.',
  '',
  '| Key | Value |',
  '| :--- | ---: |',
  '| alpha | 1 |',
  '| beta | 2 |',
  '',
  'Outro paragraph.',
].join('\n');

test('buildCardContent emits a Card 2.0 schema with a body elements array', () => {
  const card = JSON.parse(buildCardContent('# Release\n\n- item'));
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.config, { width_mode: 'fill', update_multi: true });
  assert.deepEqual(card.body.elements, [
    { tag: 'markdown', content: '# Release\n\n- item' },
  ]);
  assert.equal('elements' in card, false);
  assert.equal('header' in card, false);
});

test('buildCardContent includes header only for a non-empty title and validates fail-closed', () => {
  const titled = JSON.parse(buildCardContent('hello', { title: 'Demo' }));
  assert.deepEqual(titled.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Demo' },
  });

  const trimmed = JSON.parse(
    buildCardContent('hello', { title: '  Demo  ', headerTemplate: 'green' }),
  );
  assert.deepEqual(trimmed.header, {
    template: 'green',
    title: { tag: 'plain_text', content: 'Demo' },
  });

  const blankTitle = JSON.parse(buildCardContent('hello', { title: '   ' }));
  assert.equal('header' in blankTitle, false);

  assert.ok(Object.isFrozen(REPLY_HEADER_TEMPLATES));
  assert.deepEqual(REPLY_HEADER_TEMPLATES, [
    'blue',
    'wathet',
    'turquoise',
    'green',
    'yellow',
    'orange',
    'red',
    'carmine',
    'violet',
    'purple',
    'indigo',
    'grey',
  ]);
  assert.equal(MAX_REPLY_TITLE_LENGTH, 200);

  assert.throws(() => buildCardContent('x', { title: 42 }), /title/i);
  assert.throws(() => buildCardContent('x', { title: 'bad\nline' }), /title/i);
  assert.throws(() => buildCardContent('x', { title: 'bad\u0007bell' }), /title/i);
  assert.throws(
    () => buildCardContent('x', { title: 'a'.repeat(MAX_REPLY_TITLE_LENGTH + 1) }),
    /title/i,
  );
  assert.throws(
    () => buildCardContent('x', { title: 'Demo', headerTemplate: 'pink' }),
    /template/i,
  );
  assert.throws(
    () => buildCardContent('x', { title: 'Demo', headerTemplate: 7 }),
    /template/i,
  );
  assert.throws(
    () => buildCardContent('x', { header_template: 'pink' }),
    /template/i,
  );
});

test('parseMarkdownSegments converts standalone horizontal rules outside code fences', () => {
  const segments = parseMarkdownSegments(
    'before\n---\nafter\n***\nmore\n___\n  ---  \nend',
  );
  assert.deepEqual(segments, [
    { type: 'markdown', content: 'before' },
    { type: 'hr' },
    { type: 'markdown', content: 'after' },
    { type: 'hr' },
    { type: 'markdown', content: 'more' },
    { type: 'hr' },
    { type: 'hr' },
    { type: 'markdown', content: 'end' },
  ]);

  const card = JSON.parse(buildCardContent('one\n\n---\n\ntwo'));
  assert.deepEqual(card.body.elements, [
    { tag: 'markdown', content: 'one' },
    { tag: 'hr' },
    { tag: 'markdown', content: 'two' },
  ]);
});

test('parseMarkdownSegments keeps hr-like lines and tables literal inside fenced code blocks', () => {
  const backtickDoc = [
    'before',
    '```md',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '---',
    '```',
    'after',
  ].join('\n');
  const segments = parseMarkdownSegments(backtickDoc);
  assert.equal(segments.every((segment) => segment.type === 'markdown'), true);
  const joined = segments.map((segment) => segment.content).join('\n');
  assert.match(joined, /\| a \| b \|/);
  assert.match(joined, /---/);

  const card = JSON.parse(buildCardContent(backtickDoc));
  assert.equal(findTags(card.body.elements).includes('table'), false);
  assert.equal(findTags(card.body.elements).includes('hr'), false);

  const tildeDoc = [
    '~~~',
    '| h1 | h2 |',
    '| --- | --- |',
    '| v1 | v2 |',
    '***',
    '~~~',
  ].join('\n');
  const tildeSegments = parseMarkdownSegments(tildeDoc);
  assert.equal(tildeSegments.length, 1);
  assert.equal(tildeSegments[0].type, 'markdown');
  const tildeCard = JSON.parse(buildCardContent(tildeDoc));
  assert.deepEqual(findTags(tildeCard.body.elements), ['markdown']);
});

test('parseMarkdownSegments extracts a short pipe table as a native Card 2.0 table', () => {
  const segments = parseMarkdownSegments(SHORT_TABLE_MD);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { type: 'markdown', content: 'Intro paragraph.' });
  assert.deepEqual(segments[2], { type: 'markdown', content: 'Outro paragraph.' });
  assert.equal(segments[1].type, 'table');

  const { spec } = segments[1];
  assert.deepEqual(
    spec.columns.map((column) => ({
      name: column.name,
      display_name: column.display_name,
      horizontal_align: column.horizontal_align,
    })),
    [
      { name: 'col_0', display_name: 'Key', horizontal_align: 'left' },
      { name: 'col_1', display_name: 'Value', horizontal_align: 'right' },
    ],
  );
  assert.deepEqual(spec.rows, [
    { col_0: 'alpha', col_1: '1' },
    { col_0: 'beta', col_1: '2' },
  ]);
  assert.equal(resolveTableLayoutMode(spec), 'native_table');

  const card = JSON.parse(buildCardContent(SHORT_TABLE_MD));
  assert.equal(card.schema, '2.0');
  const tags = findTags(card.body.elements);
  assert.deepEqual(tags, ['markdown', 'table', 'markdown']);
  const table = card.body.elements[1];
  assert.equal(table.columns[0].display_name, 'Key');
  assert.equal(table.columns[1].horizontal_align, 'right');
  assert.deepEqual(table.rows, [
    { col_0: 'alpha', col_1: '1' },
    { col_0: 'beta', col_1: '2' },
  ]);
});

test('parseMarkdownSegments handles escaped pipes, alignment, duplicate/CJK headers and uneven rows', () => {
  const md = [
    '| 名称 | 名称 | 状态 |',
    '| :---: | :---: | --- |',
    '| A \\| B | x | ok |',
    '| only-one |',
    '| a | b | c | overflow |',
  ].join('\n');
  const segments = parseMarkdownSegments(md);
  assert.equal(segments.length, 1);
  const { spec } = segments[0];
  assert.equal(spec.columns[0].display_name, '名称');
  assert.equal(spec.columns[1].display_name, '名称');
  assert.equal(spec.columns[2].display_name, '状态');
  assert.deepEqual(
    spec.columns.map((column) => column.name),
    ['col_0', 'col_1', 'col_2'],
  );
  assert.deepEqual(
    spec.columns.map((column) => column.horizontal_align),
    ['center', 'center', 'left'],
  );
  assert.deepEqual(spec.rows, [
    { col_0: 'A | B', col_1: 'x', col_2: 'ok' },
    { col_0: 'only-one', col_1: '', col_2: '' },
    { col_0: 'a', col_1: 'b', col_2: 'c | overflow' },
  ]);
  const card = JSON.parse(buildCardContent(md));
  assert.equal(card.body.elements[0].tag, 'table');
  assert.equal(card.body.elements[0].columns[0].display_name, '名称');
  assert.equal(card.body.elements[0].rows[0].col_0, 'A | B');
});

test('parseMarkdownSegments keeps long-cell and multi-column tables native by default (UX-009)', () => {
  const longCell =
    '这是一段远远超过一百二十个视觉宽度的中文说明文字用于测试自适应降级渲染效果'.repeat(4);
  const longMd = [
    '| 项目 | 说明 |',
    '| --- | --- |',
    `| 发布 | ${longCell} |`,
  ].join('\n');
  const longSegments = parseMarkdownSegments(longMd);
  assert.equal(longSegments.length, 1);
  assert.equal(resolveTableLayoutMode(longSegments[0].spec), 'native_table');
  const longCard = JSON.parse(buildCardContent(longMd));
  const longTables = findTags(longCard.body.elements).includes('table');
  assert.equal(longTables, true);
  const longTable = longCard.body.elements.find((el) => el.tag === 'table');
  assert.equal(longTable.columns[0].data_type, 'lark_md');
  assert.equal(longTable.columns[1].data_type, 'lark_md');
  assert.equal(longTable.rows[0].col_1, longCell);

  const wideMd = [
    '| A | B | C | D | E | F |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1 | 2 | 3 | 4 | 5 | 6 |',
  ].join('\n');
  const wideSegments = parseMarkdownSegments(wideMd);
  assert.equal(wideSegments.length, 1);
  assert.equal(resolveTableLayoutMode(wideSegments[0].spec), 'native_table');
  const wideCard = JSON.parse(buildCardContent(wideMd));
  assert.equal(findTags(wideCard.body.elements).includes('table'), true);
  const wideTable = wideCard.body.elements.find((el) => el.tag === 'table');
  assert.equal(wideTable.columns.length, 6);
  assert.equal(wideTable.columns[0].data_type, 'lark_md');
  for (const column of wideTable.columns) {
    assert.match(column.width, /^\d+px$/);
  }
});

test('parseMarkdownSegments leaves malformed pipe blocks as markdown and never crashes', () => {
  const cases = [
    'a | b\nnot a delimiter\nc | d',
    '| a | b |\n| --- | --- |\n\nparagraph after',
    '| a | b |',
    '| a | b |\n| --- | --- | --- |\n| 1 | 2 |',
    '|',
    'plain paragraph only',
  ];
  for (const md of cases) {
    const segments = parseMarkdownSegments(md);
    assert.equal(
      segments.every((segment) => segment.type === 'markdown'),
      true,
      md,
    );
    const card = JSON.parse(buildCardContent(md));
    assert.equal(card.schema, '2.0', md);
    assert.equal(findTags(card.body.elements).includes('table'), false, md);
  }

  assert.deepEqual(parseMarkdownSegments('   \n\n\t  '), []);
  assert.deepEqual(parseMarkdownSegments(''), []);
  assert.deepEqual(parseMarkdownSegments(null), []);
  const blankCard = JSON.parse(buildCardContent('   '));
  assert.equal(blankCard.schema, '2.0');
  assert.ok(Array.isArray(blankCard.body.elements));
  for (const element of blankCard.body.elements) {
    if (element.tag === 'markdown') assert.ok(element.content.length > 0);
  }
  assert.equal(
    JSON.parse(buildCardContent('')).schema,
    '2.0',
  );
});

test('parseReplyArgs supports --title, --template and --dry-run with fail-closed validation', () => {
  const card = parseReplyArgs([
    '--chat-id',
    'oc_example',
    '--text',
    'hi',
    '--format',
    'card',
    '--title',
    'Demo',
    '--template',
    'turquoise',
  ]);
  assert.equal(card.title, 'Demo');
  assert.equal(card.template, 'turquoise');
  assert.equal(card.dryRun, false);

  const dry = parseReplyArgs([
    '--format=card',
    '--text=hi',
    '--title=Demo',
    '--dry-run',
  ]);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.chatId, '');
  assert.equal(dry.messageId, '');

  const defaults = parseReplyArgs([
    '--message-id',
    'om_example',
    '--text',
    'hi',
    '--dry-run',
  ]);
  assert.equal(defaults.title, undefined);
  assert.equal(defaults.template, undefined);
  assert.equal(defaults.format, 'text');

  const cases = [
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--template', 'pink'],
      /--template must be one of/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', '--title', 'Demo'],
      /--no-header/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', '--template', 'green'],
      /--no-header/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'text', '--no-header'],
      /--no-header is only supported with --format card/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--title', 'Demo'],
      /--title is only supported with --format card/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'text', '--title', 'Demo'],
      /--title is only supported with --format card/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'text', '--template', 'green'],
      /--template is only supported with --format card/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--title', 'bad\nline'],
      /--title/i,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--title', 'a'.repeat(201)],
      /--title/i,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--title', '   '],
      /--title/i,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--title'],
      /Missing value for --title/,
    ],
    [
      ['--chat-id', 'oc_x', '--text', 'x', '--dry-run=yes'],
      /does not take a value/,
    ],
    [
      ['--chat-id', 'oc_x', '--message-id', 'om_y', '--text', 'x', '--dry-run'],
      /exactly one of --message-id or --chat-id/,
    ],
  ];
  for (const [argv, pattern] of cases) {
    assert.throws(
      () => parseReplyArgs(argv),
      (error) => error instanceof UsageError && pattern.test(error.message),
      `argv=${JSON.stringify(argv)}`,
    );
  }

  // --template without --title is allowed: a leading heading may be auto-promoted.
  const promotedTemplate = parseReplyArgs([
    '--chat-id', 'oc_x', '--text', '# Heading', '--format', 'card', '--template', 'green',
  ]);
  assert.equal(promotedTemplate.template, 'green');
  assert.equal(promotedTemplate.title, undefined);
});

test('deliverReply sends Card 2.0 with header and multi-chunk title suffix', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: SHORT_TABLE_MD,
    format: 'card',
    title: 'Report',
    headerTemplate: 'green',
  });

  assert.equal(result.card_schema, '2.0');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.data.msg_type, 'interactive');
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.header, {
    template: 'green',
    title: { tag: 'plain_text', content: 'Report' },
  });
  assert.deepEqual(findTags(card.body.elements), ['markdown', 'table', 'markdown']);
  assert.equal('elements' in card, false);

  const multi = mockClient();
  await deliverReply({
    client: multi.client,
    target: { type: 'message', id: 'om_target' },
    text: 'aaaa\nbbbb\ncccc',
    format: 'card',
    title: 'Report',
    maxChars: 4,
  });
  assert.equal(multi.calls.length, 3);
  assert.deepEqual(
    multi.calls.map((call) => JSON.parse(call.params.data.content).header.title.content),
    ['Report (1/3)', 'Report (2/3)', 'Report (3/3)'],
  );

  // Strategy B default: untitled card succeeds via the never-block fallback.
  const untitled = mockClient();
  const untitledResult = await deliverReply({
    client: untitled.client,
    target: { type: 'message', id: 'om_target' },
    text: 'aaaa\nbbbb',
    format: 'card',
    maxChars: 4,
  });
  assert.deepEqual(untitledResult.warnings.map((w) => w.code), [
    'IMPLICIT_TITLE_FALLBACK',
  ]);
  assert.equal(untitled.calls.length, 2);
  // Strategy B never blocks: each chunk derives its own fallback title,
  // and multi-chunk titles keep the existing (i/N) suffix behavior.
  // Each chunk's own first line is derived as its fallback title.
  assert.deepEqual(
    untitled.calls.map((call) => JSON.parse(call.params.data.content).header.title.content),
    ['aaaa (1/2)', 'aaaa (2/2)'],
  );
  for (const call of untitled.calls) {
    assert.equal(JSON.parse(call.params.data.content).schema, '2.0');
  }
});

test('deliverReply rejects invalid header options and title with text format', async () => {
  const { client } = mockClient();
  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_x' },
      text: 'hi',
      format: 'text',
      title: 'Demo',
    }),
    (error) => error instanceof ReplyError && /--title|title/i.test(error.message),
  );
  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_x' },
      text: 'hi',
      format: 'card',
      title: 'Demo',
      headerTemplate: 'pink',
    }),
    (error) => error instanceof ReplyError && /template/i.test(error.message),
  );
  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_x' },
      text: 'hi',
      format: 'card',
      title: 'bad\nline',
    }),
    (error) => error instanceof ReplyError && /title/i.test(error.message),
  );
});

test('main --dry-run prints Card 2.0 payload JSON without env or network', async () => {
  const stdout = capture();
  const stderr = capture();
  const code = await main(
    [
      '--chat-id',
      'oc_example',
      '--format',
      'card',
      '--title',
      'Demo',
      '--template',
      'turquoise',
      '--text',
      SHORT_TABLE_MD,
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: stdout.stream, stderr: stderr.stream },
  );

  assert.equal(code, 0, stderr.read());
  assert.equal(stderr.read(), '');
  const result = JSON.parse(stdout.read());
  assert.equal(result.ok, true);
  assert.equal(result.dry_run, true);
  assert.deepEqual(result.target, { type: 'chat', id: 'oc_example' });
  assert.equal(result.format, 'card');
  assert.equal(result.chunks, 1);
  assert.equal(result.card_schema, '2.0');
  assert.equal(result.payloads.length, 1);
  assert.equal(result.payloads[0].msg_type, 'interactive');
  const card = JSON.parse(result.payloads[0].content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'turquoise');
  assert.equal(card.header.title.content, 'Demo');
  assert.deepEqual(findTags(card.body.elements), ['markdown', 'table', 'markdown']);
});

test('main --dry-run works without a target for text and card formats', async () => {
  const textOut = capture();
  const textCode = await main(
    ['--format', 'text', '--text', 'hello dry run', '--dry-run', '--json'],
    { env: {}, stdout: textOut.stream, stderr: capture().stream },
  );
  assert.equal(textCode, 0);
  const textResult = JSON.parse(textOut.read());
  assert.equal(textResult.dry_run, true);
  assert.equal(textResult.target, null);
  assert.equal(textResult.format, 'text');
  assert.equal(textResult.payloads[0].msg_type, 'text');
  assert.deepEqual(JSON.parse(textResult.payloads[0].content), { text: 'hello dry run' });

  const cardOut = capture();
  const cardCode = await main(
    ['--format', 'card', '--title', 'Demo', '--text', 'hello', '--dry-run', '--json'],
    { env: {}, stdout: cardOut.stream, stderr: capture().stream },
  );
  assert.equal(cardCode, 0);
  const cardResult = JSON.parse(cardOut.read());
  assert.equal(cardResult.target, null);
  assert.equal(cardResult.card_schema, '2.0');
  assert.equal(JSON.parse(cardResult.payloads[0].content).schema, '2.0');

  const multiOut = capture();
  const multiCode = await main(
    [
      '--chat-id',
      'oc_example',
      '--format',
      'card',
      '--title',
      'Demo',
      '--text',
      'aaaa\nbbbb',
      '--dry-run',
      '--json',
    ],
    { env: {}, maxChars: 4, stdout: multiOut.stream, stderr: capture().stream },
  );
  assert.equal(multiCode, 0);
  const multiResult = JSON.parse(multiOut.read());
  assert.equal(multiResult.chunks, 2);
  assert.deepEqual(
    multiResult.payloads.map(
      (payload) => JSON.parse(payload.content).header.title.content,
    ),
    ['Demo (1/2)', 'Demo (2/2)'],
  );
});

test('main --dry-run returns 2 for invalid header options', async () => {
  const stderr = capture();
  const code = await main(
    ['--format', 'text', '--title', 'Demo', '--text', 'hi', '--dry-run'],
    { env: {}, stdout: capture().stream, stderr: stderr.stream },
  );
  assert.equal(code, 2);
  assert.match(stderr.read(), /--title is only supported with --format card/);
});

test('bin/agent-lark-reply.mjs --dry-run emits Card 2.0 payloads for the shipped example', () => {
  const bin = path.join(ROOT, 'bin', 'agent-lark-reply.mjs');
  const result = spawnSync(
    process.execPath,
    [
      bin,
      '--chat-id',
      'oc_example',
      '--format',
      'card',
      '--title',
      'Demo',
      '--text-file',
      'examples/reply-card2-markdown.md',
      '--dry-run',
      '--json',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.card_schema, '2.0');
  const card = JSON.parse(parsed.payloads[0].content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'blue');
  assert.equal(card.header.title.content, 'Demo');
  const tags = findTags(card.body.elements);
  assert.equal(tags.includes('table'), true);
  assert.equal(tags.includes('hr'), true);
  assert.equal(
    card.body.elements.filter((el) => el.tag === 'table').length,
    2,
    'both shipped example tables stay within the default 120-unit cell threshold',
  );
});

test('src/index.mjs re-exports Card 2.0 reply helpers', () => {
  assert.equal(publicSurface.parseMarkdownSegments, parseMarkdownSegments);
  assert.equal(publicSurface.REPLY_HEADER_TEMPLATES, REPLY_HEADER_TEMPLATES);
  assert.equal(publicSurface.MAX_REPLY_TITLE_LENGTH, MAX_REPLY_TITLE_LENGTH);
});

test('card replies normalize UX-005 constructs before segment parsing (Slice 1)', () => {
  const payloads = buildReplyPayloads({ text: 'See [`https://example.com/x`](https://example.com/x) and a bad table:\n\n| A | B |\n| --- |\n| a |\n\n<br/> line and - [x] done', format: 'card' });
  const card = JSON.parse(payloads[0].content);
  const markdownEl = card.body.elements.find((el) => el.tag === 'markdown');
  assert.equal(markdownEl.content.includes('`https://example.com/x`'), false);
  assert.equal(markdownEl.content.includes('<br/>'), false);
  assert.equal(markdownEl.content.includes('- [x] done'), true);
  assert.equal(markdownEl.content.includes('| A | B |'), true);
  const warnings = payloads.warnings ?? [];
  const codes = warnings.map((w) => w.code);
  assert.ok(codes.includes('BACKTICKED_URL'), JSON.stringify(warnings));
  assert.ok(codes.includes('MALFORMED_TABLE'), JSON.stringify(warnings));
  assert.ok(codes.includes('GFM_NORMALIZED'), JSON.stringify(warnings));
});

test('card replies fold oversized blocks into collapsible_panel elements (Slice 1)', () => {
  const huge = 'y'.repeat(20_001);
  const payloads = buildReplyPayloads({
    text: `intro\n\n${huge}\n\noutro`,
    format: 'card',
  });
  const card = JSON.parse(payloads[0].content);
  const panel = card.body.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(panel, JSON.stringify(card.body.elements.map((el) => el.tag)));
  assert.equal(panel.expanded, false);
  assert.equal(panel.header.title.content.includes('20001'), true);
  const bodyMarkdown = panel.elements.find((el) => el.tag === 'markdown');
  assert.equal(bodyMarkdown.content, huge);
  const warnings = payloads.warnings ?? [];
  assert.ok(
    warnings.some((w) => w.code === 'OVERSIZED_BLOCK_FOLDED'),
    JSON.stringify(warnings),
  );
});

test('clean card text yields zero UX-005 warnings (Slice 1)', () => {
  const payloads = buildReplyPayloads({
    text: '# Title\n\n- a\n- b\n\n| A | B |\n| --- | --- |\n| 1 | 2 |',
    format: 'card',
  });
  const warnings = payloads.warnings ?? [];
  assert.deepEqual(warnings, []);
});

test('text-format replies are unaffected by the UX-005 pass (Slice 1)', () => {
  const payloads = buildReplyPayloads({
    text: '`https://example.com/x`\n\n| A |\n| a |',
    format: 'text',
  });
  const warnings = payloads.warnings ?? [];
  assert.deepEqual(warnings, []);
  assert.equal(payloads[0].msg_type, 'text');
});

// ── Codex Round 1 regression tests (moved from the frozen-scope test file) ──

test('P1-4: reply substitutes ALL folded placeholders across segments', () => {
  const payloads = buildReplyPayloads({
    text: 'A'.repeat(21_000) + '\n\n' + 'B'.repeat(21_000),
    format: 'card',
    title: 'T',
    maxChars: 100_000,
  });
  let panels = 0;
  let hasA = false;
  let hasB = false;
  for (const payload of payloads) {
    assert.ok(
      Buffer.byteLength(payload.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT,
    );
    const card = JSON.parse(payload.content);
    panels += card.body.elements.filter((el) => el.tag === 'collapsible_panel').length;
    const cardStr = JSON.stringify(card);
    assert.equal(cardStr.includes('<!-- folded:'), false, 'zero literal placeholders');
    if (cardStr.includes('A'.repeat(100))) hasA = true;
    if (cardStr.includes('B'.repeat(100))) hasB = true;
  }
  assert.equal(panels, 2, 'two panels expected');
  assert.equal(hasA, true, 'A content preserved');
  assert.equal(hasB, true, 'B content preserved');
});

// ── Codex Round 2 regression tests ──

test('R2-P1-1: multi-chunk reply substitutes both distinct-length folded blocks', () => {
  const payloads = buildReplyPayloads({
    text: 'A'.repeat(21_000) + '\n\n' + 'F'.repeat(9_000) + '\n\n' + 'B'.repeat(22_000),
    format: 'card',
    title: 'T',
    maxChars: 8000,
  });
  let panels = 0;
  let literal = 0;
  let hasA = false;
  let hasB = false;
  for (const payload of payloads) {
    if (payload.msg_type !== 'interactive') continue;
    const card = JSON.parse(payload.content);
    panels += card.body.elements.filter((el) => el.tag === 'collapsible_panel').length;
    const cardStr = JSON.stringify(card);
    if (cardStr.includes('<!-- folded:')) literal += 1;
    if (cardStr.includes('A'.repeat(100))) hasA = true;
    if (cardStr.includes('B'.repeat(100))) hasB = true;
  }
  assert.equal(literal, 0, 'zero literal placeholders across all chunks');
  assert.ok(panels >= 2, `two panels expected, got ${panels}`);
  assert.equal(hasA, true, 'block A content preserved');
  assert.equal(hasB, true, 'block B content preserved');
});

test('R2-P1-1: multi-chunk reply substitutes both equal-length folded blocks distinctly', () => {
  const payloads = buildReplyPayloads({
    text: 'A'.repeat(21_000) + '\n\n' + 'B'.repeat(21_000),
    format: 'card',
    title: 'T',
    maxChars: 8000,
  });
  let panels = 0;
  let literal = 0;
  let aPanels = 0;
  let bPanels = 0;
  for (const payload of payloads) {
    if (payload.msg_type !== 'interactive') continue;
    const card = JSON.parse(payload.content);
    const cardPanels = card.body.elements.filter((el) => el.tag === 'collapsible_panel');
    panels += cardPanels.length;
    const cardStr = JSON.stringify(card);
    if (cardStr.includes('<!-- folded:')) literal += 1;
    for (const panel of cardPanels) {
      const content = JSON.stringify(panel);
      if (content.includes('A'.repeat(100))) aPanels += 1;
      if (content.includes('B'.repeat(100))) bPanels += 1;
    }
  }
  assert.equal(literal, 0, 'zero literal placeholders across all chunks');
  assert.equal(panels, 2, `exactly two panels expected, got ${panels}`);
  assert.equal(aPanels, 1, 'block A appears in exactly one panel (no duplicate A)');
  assert.equal(bPanels, 1, 'block B appears in exactly one panel');
});

test('card replies keep 9000 ASCII characters in one card by default while text keeps 8000 split', () => {
  assert.equal(CARD_PAYLOAD_BYTE_LIMIT, 28672);
  assert.equal(REPLY_FOLD_MIN_BYTES, 2048);
  const text = 'a'.repeat(9000);
  const cardPayloads = buildReplyPayloads({ text, format: 'card', title: 'Long' });
  assert.equal(cardPayloads.length, 1);
  assert.ok(
    Buffer.byteLength(cardPayloads[0].content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT,
  );
  const textPayloads = buildReplyPayloads({ text, format: 'text' });
  assert.equal(textPayloads.length, 2);
});

test('deliverReply sends 9000 ASCII card characters as one card', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_long' },
    text: 'a'.repeat(9000),
    format: 'card',
    title: 'Long',
  });
  assert.equal(calls.length, 1);
  assert.equal(result.chunks, 1);
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.body.elements[0].content.includes('a'.repeat(9000)), true);
});

test('explicit maxChars still caps card chunks', () => {
  const payloads = buildReplyPayloads({
    text: 'a'.repeat(9000),
    format: 'card',
    title: 'Long',
    maxChars: 8000,
  });
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    const card = JSON.parse(payload.content);
    const markdown = card.body.elements.map((el) => el.content ?? '').join('\n');
    assert.ok(Array.from(markdown).length <= 8000);
  }
});

test('card chunks stay within 28672 UTF-8 bytes and split Unicode safely', () => {
  const payloads = buildReplyPayloads({
    text: '😀'.repeat(8000),
    format: 'card',
    title: 'Unicode',
  });
  assert.ok(payloads.length >= 2);
  let combined = '';
  for (const payload of payloads) {
    assert.ok(
      Buffer.byteLength(payload.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT,
      'every card payload must stay within the byte limit',
    );
    const card = JSON.parse(payload.content);
    const markdown = card.body.elements
      .filter((el) => el.tag === 'markdown')
      .map((el) => el.content)
      .join('');
    for (let i = 0; i < markdown.length; i += 1) {
      const code = markdown.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        assert.ok(markdown.charCodeAt(i + 1) >= 0xdc00 && markdown.charCodeAt(i + 1) <= 0xdfff);
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        assert.fail(`lone low surrogate in chunk at ${i}`);
      }
    }
    combined += markdown;
  }
  assert.equal(combined, '😀'.repeat(8000));
});

test('card replies fold long code blocks and appendix sections with warnings', () => {
  const codeBlock = '```js\n' + 'x'.repeat(2100) + '\n```';
  const codePayloads = buildReplyPayloads({
    text: `intro\n\n${codeBlock}\n\noutro`,
    format: 'card',
    title: 'Fold',
  });
  assert.equal(codePayloads.length, 1);
  const codeCard = JSON.parse(codePayloads[0].content);
  const codePanel = codeCard.body.elements.find((el) => el.tag === 'collapsible_panel');
  assert.ok(codePanel);
  assert.equal(codePanel.expanded, false);
  assert.equal(codePanel.elements[0].content, codeBlock);
  const codeWarning = codePayloads.warnings.find(
    (w) => w.code === 'LONG_REPLY_BLOCK_FOLDED',
  );
  assert.ok(codeWarning, JSON.stringify(codePayloads.warnings));
  assert.equal(codeWarning.kind, 'code');
  assert.equal(codeWarning.bytes, Buffer.byteLength(codeBlock, 'utf8'));
  assert.equal(codeWarning.chars, codeBlock.length);

  const appendix = '## 附录\n\n' + '长'.repeat(700);
  const appendixPayloads = buildReplyPayloads({
    text: `intro\n\n${appendix}\n\n## 下一步\n\nkeep`,
    format: 'card',
    title: 'Appendix',
  });
  const appendixCard = JSON.parse(appendixPayloads[0].content);
  const appendixPanel = appendixCard.body.elements.find(
    (el) => el.tag === 'collapsible_panel',
  );
  assert.ok(appendixPanel);
  assert.equal(appendixPanel.elements[0].content, appendix);
  const appendixWarning = appendixPayloads.warnings.find(
    (w) => w.code === 'LONG_REPLY_BLOCK_FOLDED',
  );
  assert.equal(appendixWarning.kind, 'appendix');
});

test('pathological over-budget folded cards degrade with warning instead of throwing', () => {
  const hugeCode = '```\n' + 'z'.repeat(30000) + '\n```';
  const payloads = buildReplyPayloads({
    text: hugeCode,
    format: 'card',
    title: 'Huge',
  });
  assert.ok(payloads.length >= 1);
  for (const payload of payloads) {
    assert.ok(
      Buffer.byteLength(payload.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT,
    );
  }
  const warning = payloads.warnings.find(
    (w) => w.code === 'CARD_PAYLOAD_OVER_BUDGET',
  );
  assert.ok(warning, JSON.stringify(payloads.warnings));
  assert.equal(warning.limit, CARD_PAYLOAD_BYTE_LIMIT);
  assert.equal(warning.bytes > CARD_PAYLOAD_BYTE_LIMIT, true);
});

test('P1-1 regression: long appendix plus long code block yields no literal placeholder and keeps code visible', () => {
  const body = '附录正文' + '长'.repeat(800);
  const codeBlock = '```js\n' + 'console.log("keep-me");\n'.repeat(120) + '```';
  const source = `intro\n\n# Appendix\n\n${body}\n\n${codeBlock}\n\n## Next\n\nkeep`;
  const payloads = buildReplyPayloads({
    text: source,
    format: 'card',
    title: 'Nested fold',
  });
  const serialized = payloads.map((payload) => payload.content).join('\n');
  assert.equal(serialized.includes('<!-- folded:'), false);
  assert.equal(serialized.includes('[REDACTED]'), false);
  const panels = [];
  const markdownTexts = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'collapsible_panel') panels.push(node);
    if (node.tag === 'markdown' && typeof node.content === 'string') {
      markdownTexts.push(node.content);
    }
    for (const value of Object.values(node)) visit(value);
  };
  for (const payload of payloads) visit(JSON.parse(payload.content));
  assert.ok(panels.length >= 1, 'expected at least one folded panel');
  assert.equal(
    panels.some((panel) =>
      panel.elements?.some(
        (element) =>
          element.tag === 'markdown' && element.content === codeBlock,
      ),
    ),
    true,
    'code block must be present intact inside a collapsible_panel',
  );
  assert.equal(
    markdownTexts.some((content) => content.includes(body)),
    true,
    'appendix body must remain visible',
  );
});

function countCardSerializations(fn) {
  const originalStringify = JSON.stringify;
  let cardSerializations = 0;
  JSON.stringify = function spyStringify(value, replacer, space) {
    if (value && typeof value === 'object' && value.schema === '2.0') {
      cardSerializations += 1;
    }
    return originalStringify.call(this, value, replacer, space);
  };
  try {
    return { result: fn(), cardSerializations };
  } finally {
    JSON.stringify = originalStringify;
  }
}

function buildBenchmarkMarkdown(totalLines) {
  const lines = [
    '| Service | Region | Status | Latency |',
    '| --- | --- | --- | ---: |',
  ];
  for (let i = 1; i <= 10; i += 1) {
    lines.push(`| svc-${i} | us-east | ok | ${i * 12}ms |`);
  }
  lines.push('');
  let item = 1;
  while (lines.length < totalLines) {
    lines.push(`- Item ${item}: verified service check ok value=${item}`);
    item += 1;
  }
  return lines.join('\n');
}

test('single-card fast path renders Card 2.0 JSON once and reuses it in buildReplyPayloads', () => {
  const doc = buildBenchmarkMarkdown(200);

  const titled = countCardSerializations(() =>
    buildReplyPayloads({ text: doc, format: 'card', title: 'Status Report', headerTemplate: 'green' }),
  );
  assert.equal(titled.result.length, 1);
  assert.equal(titled.cardSerializations, 1, 'titled single-card reply must call buildCardContent exactly once');
  assert.equal(
    titled.result[0].content,
    buildCardContent(doc, { title: 'Status Report', headerTemplate: 'green' }),
  );

  const headerless = countCardSerializations(() =>
    buildReplyPayloads({ text: doc, format: 'card', noHeader: true }),
  );
  assert.equal(headerless.result.length, 1);
  assert.equal(headerless.cardSerializations, 1, 'headerless single-card reply must call buildCardContent exactly once');
  assert.equal(
    headerless.result[0].content,
    buildCardContent(doc, { noHeader: true }),
  );
});

test('single-card fast path benchmark stays well below the quadratic 35.66ms-68.83ms baseline', () => {
  for (const lineCount of [200, 300]) {
    const doc = buildBenchmarkMarkdown(lineCount);
    // Warm up JIT
    buildReplyPayloads({ text: doc, format: 'card', title: 'Benchmark' });
    const samples = [];
    for (let run = 0; run < 9; run += 1) {
      const start = performance.now();
      const payloads = buildReplyPayloads({
        text: doc,
        format: 'card',
        title: 'Benchmark',
      });
      samples.push(performance.now() - start);
      assert.equal(payloads.length, 1);
      assert.ok(Buffer.byteLength(payloads[0].content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT);
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)];
    assert.ok(
      medianMs < 15,
      `expected ${lineCount}-line single-card median < 15ms (baseline 35.66ms-68.83ms), got ${medianMs.toFixed(2)}ms`,
    );
  }
});

test('binary-search chunking preserves exact boundaries, multi-chunk titles, and logarithmic render count', () => {
  // Exact line boundaries with blank lines and explicit maxChars.
  const exactDoc = ['alpha', 'beta', '', 'gamma', 'delta', 'epsilon'].join('\n');
  const exactPayloads = buildReplyPayloads({
    text: exactDoc,
    format: 'card',
    title: 'Parts',
    maxChars: 11,
  });
  // 'alpha\nbeta' (10) + '\n' (11) fits -> trimmed to 'alpha\nbeta';
  // 'gamma\ndelta' (11) fits; 'epsilon' (7) fits.
  assert.equal(exactPayloads.length, 3);
  assert.deepEqual(
    exactPayloads.map((p) => JSON.parse(p.content).header.title.content),
    ['Parts (1/3)', 'Parts (2/3)', 'Parts (3/3)'],
  );
  assert.deepEqual(
    exactPayloads.map((p) => JSON.parse(p.content).body.elements[0].content),
    ['alpha\nbeta', 'gamma\ndelta', 'epsilon'],
  );
  for (const p of exactPayloads) {
    assert.equal(p.content.includes('(9999/9999)'), false, 'must never leak budgetMeasureTitle suffix');
  }

  // Multi-chunk 250-line document uses logarithmic renders instead of O(N) linear renders.
  const multiLines = Array.from(
    { length: 250 },
    (_, i) => `- Line ${String(i + 1).padStart(3, '0')}: payload text for multi-chunk binary search`,
  ).join('\n');
  const { result: multiPayloads, cardSerializations } = countCardSerializations(() =>
    buildReplyPayloads({
      text: multiLines,
      format: 'card',
      title: 'Multi',
      maxChars: 3500,
    }),
  );
  assert.ok(multiPayloads.length >= 3, `expected >= 3 chunks, got ${multiPayloads.length}`);
  assert.ok(
    cardSerializations < 80,
    `expected logarithmic render count (< 80) for 250-line multi-chunk card, got ${cardSerializations}`,
  );
  const reassembled = [];
  for (let i = 0; i < multiPayloads.length; i += 1) {
    const payload = multiPayloads[i];
    assert.ok(Buffer.byteLength(payload.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT);
    const card = JSON.parse(payload.content);
    assert.equal(card.header.title.content, `Multi (${i + 1}/${multiPayloads.length})`);
    const md = card.body.elements.map((el) => el.content ?? '').join('\n');
    assert.ok(Array.from(md).length <= 3500);
    reassembled.push(md);
  }
  assert.equal(reassembled.join('\n'), multiLines);

  // Headerless multi-chunk cards reuse prebuilt JSON without leaking any header.
  const headerlessMulti = buildReplyPayloads({
    text: multiLines,
    format: 'card',
    noHeader: true,
    maxChars: 3500,
  });
  assert.equal(headerlessMulti.length, multiPayloads.length);
  for (const payload of headerlessMulti) {
    const card = JSON.parse(payload.content);
    assert.equal('header' in card, false);
    assert.ok(Buffer.byteLength(payload.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT);
  }
});

test('binary-search chunking expands oversized atomic tables and fenced code blocks without data loss', () => {
  // Oversized atomic table (> maxChars) must expand into sub-lines cleanly.
  const tableLines = [
    '| Key | Value |',
    '| --- | --- |',
    ...Array.from({ length: 20 }, (_, i) => `| row_${i + 1} | value_${i + 1} |`),
  ];
  const tableDoc = `Intro line\n${tableLines.join('\n')}\nOutro line`;
  const tablePayloads = buildReplyPayloads({
    text: tableDoc,
    format: 'card',
    title: 'BigTable',
    maxChars: 120,
  });
  assert.ok(tablePayloads.length >= 3);
  const tableRendered = tablePayloads
    .map((p) => {
      assert.ok(Buffer.byteLength(p.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT);
      const card = JSON.parse(p.content);
      assert.equal(p.content.includes('(9999/9999)'), false);
      return card.body.elements
        .map((el) => (el.tag === 'markdown' ? el.content : JSON.stringify(el)))
        .join('\n');
    })
    .join('\n');
  assert.equal(tableRendered.includes('Intro line'), true);
  assert.equal(tableRendered.includes('row_1'), true);
  assert.equal(tableRendered.includes('row_20'), true);
  assert.equal(tableRendered.includes('Outro line'), true);

  // Oversized atomic fenced code block (> maxChars) must expand into sub-lines cleanly.
  const fenceLines = [
    '```txt',
    ...Array.from({ length: 15 }, (_, i) => `code_line_${i + 1} = ${i + 1};`),
    '```',
  ];
  const fenceDoc = `Before fence\n${fenceLines.join('\n')}\nAfter fence`;
  const fencePayloads = buildReplyPayloads({
    text: fenceDoc,
    format: 'card',
    title: 'BigFence',
    maxChars: 90,
  });
  assert.ok(fencePayloads.length >= 3);
  const fenceRendered = fencePayloads
    .map((p) => {
      assert.ok(Buffer.byteLength(p.content, 'utf8') <= CARD_PAYLOAD_BYTE_LIMIT);
      const card = JSON.parse(p.content);
      return card.body.elements.map((el) => el.content ?? '').join('\n');
    })
    .join('\n');
  assert.equal(fenceRendered.includes('Before fence'), true);
  assert.equal(fenceRendered.includes('code_line_1 = 1;'), true);
  assert.equal(fenceRendered.includes('code_line_15 = 15;'), true);
  assert.equal(fenceRendered.includes('After fence'), true);

  // Oversized single line with astral Unicode code points splits safely using index offset.
  const emojiLine = '🚀'.repeat(45);
  const emojiPayloads = buildReplyPayloads({
    text: emojiLine,
    format: 'card',
    title: 'Emoji',
    maxChars: 10,
  });
  assert.equal(emojiPayloads.length, 5);
  assert.equal(
    emojiPayloads
      .map((p) => JSON.parse(p.content).body.elements[0].content)
      .join(''),
    emojiLine,
  );
});
