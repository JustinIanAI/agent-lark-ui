import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UsageError,
  buildCardContent,
  buildReplyPayloads,
  deliverReply,
  main,
  parseReplyArgs,
} from '../src/reply.mjs';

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
  return { stream: { write: (chunk) => { text += chunk; } }, read: () => text };
}

test('card format auto-promotes a leading ATX heading into header.title with default blue template', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# 发布周报\n\n本周发布 **3** 个服务。',
    format: 'card',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: '发布周报' },
  });
  assert.deepEqual(card.body.elements, [
    { tag: 'markdown', content: '本周发布 **3** 个服务。' },
  ]);
});

test('card format honors --template on an auto-promoted heading', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '## 周报\n\nbody',
    format: 'card',
    headerTemplate: 'turquoise',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.template, 'turquoise');
  assert.equal(card.header.title.content, '周报');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

test('card format fails closed with MISSING_CARD_TITLE when there is no promotable leading heading', async () => {
  for (const text of ['plain paragraph only', '```\n# Heading\n```\nbody', '~~~\n# Heading\n~~~\nbody']) {
    await assert.rejects(
      (async () => {
        const { client } = mockClient();
        await deliverReply({
          client,
          target: { type: 'chat', id: 'oc_target' },
          text,
          format: 'card',
        });
      })(),
      (error) =>
        error instanceof UsageError && /MISSING_CARD_TITLE/.test(error.message),
      `text=${JSON.stringify(text)}`,
    );
  }
});

test('card format accepts --no-header for genuinely headerless cards', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: 'plain paragraph only',
    format: 'card',
    noHeader: true,
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.equal('header' in card, false);
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'plain paragraph only' }]);
});

test('card format rejects --no-header combined with --title or --template', async () => {
  for (const extra of [
    ['--title', 'Demo'],
    ['--template', 'green'],
  ]) {
    assert.throws(
      () => parseReplyArgs([
        '--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', ...extra,
      ]),
      (error) => error instanceof UsageError && /--no-header/.test(error.message),
      `extra=${JSON.stringify(extra)}`,
    );
  }
});

test('card format rejects --template with --format text or --no-header', async () => {
  assert.throws(
    () => parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'text', '--template', 'green']),
    /--template is only supported with --format card/,
  );
  assert.throws(
    () => parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', '--template', 'green']),
    /--no-header/,
  );
});

test('a message that is only a single heading still yields a valid non-empty Card 2.0 body', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Only A Heading',
    format: 'card',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Only A Heading' },
  });
  // Never strip into an empty body: a minimal non-empty body is kept.
  assert.ok(card.body.elements.length >= 1);
  for (const element of card.body.elements) {
    if (element.tag === 'markdown') assert.ok(element.content.length > 0);
  }
});

test('explicit --title strips a duplicate leading heading from the body', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Demo\n\nbody text',
    format: 'card',
    title: 'Demo',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Demo' },
  });
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body text' }]);
});

test('explicit --title strips a duplicate leading heading with collapsed whitespace and ** wrappers', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '##  **Demo**  \n\nbody text',
    format: 'card',
    title: 'Demo',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Demo' },
  });
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body text' }]);
});

test('explicit --title keeps the body when the heading is the only content', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Demo',
    format: 'card',
    title: 'Demo',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: 'Demo' },
  });
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '# Demo' }]);
});

test('explicit --title keeps a different leading heading instead of stripping it', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Other\n\nbody',
    format: 'card',
    title: 'Demo',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'Demo');
  assert.deepEqual(card.body.elements, [
    { tag: 'markdown', content: '# Other\n\nbody' },
  ]);
});

test('multi-chunk card replies preserve the promoted header with (n/N) suffixes', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'message', id: 'om_target' },
    text: '# Report\n\naaaa\nbbbb\ncccc',
    format: 'card',
    maxChars: 4,
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => JSON.parse(call.params.data.content).header.title.content),
    ['Report (1/3)', 'Report (2/3)', 'Report (3/3)'],
  );
  assert.equal(JSON.parse(calls[1].params.data.content).header.template, 'blue');
});

test('multi-chunk card replies preserve the explicit header with (n/N) suffixes', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'message', id: 'om_target' },
    text: '# Report\n\naaaa\nbbbb',
    format: 'card',
    title: 'Report',
    maxChars: 4,
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => JSON.parse(call.params.data.content).header.title.content),
    ['Report (1/2)', 'Report (2/2)'],
  );
});

test('buildReplyPayloads applies the same fail-closed header contract', () => {
  const payloads = buildReplyPayloads({
    text: '# Heading\n\nbody',
    format: 'card',
  });
  assert.equal(payloads.length, 1);
  const card = JSON.parse(payloads[0].content);
  assert.equal(card.header.title.content, 'Heading');

  assert.throws(
    () => buildReplyPayloads({ text: 'body', format: 'card' }),
    (error) => error instanceof UsageError && /MISSING_CARD_TITLE/.test(error.message),
  );

  const headerless = buildReplyPayloads({ text: 'body', format: 'card', noHeader: true });
  const headerlessCard = JSON.parse(headerless[0].content);
  assert.equal('header' in headerlessCard, false);
});

test('buildCardContent accepts noHeader to build a headerless card', () => {
  const card = JSON.parse(buildCardContent('body', { noHeader: true }));
  assert.equal('header' in card, false);
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

test('main --dry-run applies auto-promotion and rejects untitled card format', async () => {
  const out = capture();
  const err = capture();
  const code = await main(
    ['--chat-id', 'oc_example', '--format', 'card', '--text', '# 周报\n\nbody', '--dry-run', '--json'],
    { env: {}, stdout: out.stream, stderr: err.stream },
  );
  assert.equal(code, 0, err.read());
  const result = JSON.parse(out.read());
  const card = JSON.parse(result.payloads[0].content);
  assert.equal(card.header.title.content, '周报');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);

  const fail = capture();
  const failErr = capture();
  const failCode = await main(
    ['--chat-id', 'oc_example', '--format', 'card', '--text', 'plain body', '--dry-run', '--json'],
    { env: {}, stdout: fail.stream, stderr: failErr.stream },
  );
  assert.equal(failCode, 2);
  assert.match(failErr.read(), /MISSING_CARD_TITLE/);
});
