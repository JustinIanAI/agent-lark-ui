import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_REPLY_TITLE_LENGTH,
  extractLeadingCardHeading,
  buildCardContent,
  buildReplyPayloads,
  deliverReply,
} from '../src/reply.mjs';
import { REPLY_USAGE, UsageError, main, parseReplyArgs } from '../src/reply-cli.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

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
    stream: {
      write: (chunk) => {
        text += chunk;
      },
    },
    read: () => text,
  };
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
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '本周发布 **3** 个服务。' }]);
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

test('card format fails closed with MISSING_CARD_TITLE under --strict when there is no promotable leading heading', async () => {
  for (const text of ['plain paragraph only', '```\n# Heading\n```\nbody', '~~~\n# Heading\n~~~\nbody']) {
    await assert.rejects(
      (async () => {
        const { client } = mockClient();
        await deliverReply({
          client,
          target: { type: 'chat', id: 'oc_target' },
          text,
          format: 'card',
          strict: true,
        });
      })(),
      (error) => error instanceof UsageError && /MISSING_CARD_TITLE/.test(error.message),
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
      () => parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', ...extra]),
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
    () =>
      parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', '--template', 'green']),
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

test('explicit --title keeps a different leading heading instead of stripping it and emits title contract warnings', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Other\n\nbody',
    format: 'card',
    title: 'Demo',
  });

  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'Demo');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '# Other\n\nbody' }]);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.warnings.map((w) => w.code),
    ['TITLE_HEADING_MISMATCH', 'MULTIPLE_H1_HEADINGS'],
  );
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

  // Default (Strategy B): never-block fallback with a structured warning.
  const fallback = buildReplyPayloads({ text: 'body', format: 'card' });
  assert.equal(payloads.length, 1);
  const fallbackCard = JSON.parse(fallback[0].content);
  assert.equal(fallbackCard.header.title.content, 'body');
  assert.equal(fallbackCard.header.template, 'blue');

  assert.throws(
    () => buildReplyPayloads({ text: 'body', format: 'card', strict: true }),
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

  // Strategy B default: unheaded prose succeeds with a fallback + warning.
  const fallback = capture();
  const fallbackErr = capture();
  const fallbackCode = await main(
    ['--chat-id', 'oc_example', '--format', 'card', '--text', 'plain body', '--dry-run', '--json'],
    { env: {}, stdout: fallback.stream, stderr: fallbackErr.stream },
  );
  assert.equal(fallbackCode, 0);
  assert.match(fallbackErr.read(), /\[warn\]/);
  assert.equal(JSON.parse(fallback.read()).warnings.length, 1);

  // --strict: fail closed with MISSING_CARD_TITLE (exit 2).
  const fail = capture();
  const failErr = capture();
  const failCode = await main(
    ['--chat-id', 'oc_example', '--format', 'card', '--text', 'plain body', '--strict', '--dry-run', '--json'],
    { env: {}, stdout: fail.stream, stderr: failErr.stream },
  );
  assert.equal(failCode, 2);
  assert.match(failErr.read(), /MISSING_CARD_TITLE/);
});

// --- F1: programmatic noHeader mutual exclusion ----------------------------

test('F1: buildReplyPayloads rejects noHeader combined with title or headerTemplate', () => {
  assert.throws(
    () => buildReplyPayloads({ text: 'body', format: 'card', noHeader: true, title: 'Demo' }),
    (error) => error instanceof UsageError && /--no-header/.test(error.message),
  );
  assert.throws(
    () => buildReplyPayloads({ text: 'body', format: 'card', noHeader: true, headerTemplate: 'green' }),
    (error) => error instanceof UsageError && /--no-header/.test(error.message),
  );
});

test('F1: deliverReply rejects noHeader combined with title or headerTemplate', async () => {
  const { client } = mockClient();
  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_target' },
      text: 'body',
      format: 'card',
      noHeader: true,
      title: 'Demo',
    }),
    (error) => error instanceof UsageError && /--no-header/.test(error.message),
  );
  await assert.rejects(
    deliverReply({
      client,
      target: { type: 'chat', id: 'oc_target' },
      text: 'body',
      format: 'card',
      noHeader: true,
      headerTemplate: 'green',
    }),
    (error) => error instanceof UsageError && /--no-header/.test(error.message),
  );
});

test('F1: noHeader: true never emits a header even with a promotable heading', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Heading\n\nbody',
    format: 'card',
    noHeader: true,
  });
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal('header' in card, false);
  // No header is emitted; the heading simply stays body Markdown.
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '# Heading\n\nbody' }]);
});

// --- F2: centralized validation + surrogate-safe truncation ------------------

test('F2: an over-long auto-promoted heading fails closed with UsageError', () => {
  const longHeading = '# ' + 'a'.repeat(MAX_REPLY_TITLE_LENGTH + 1);
  assert.throws(
    () => buildReplyPayloads({ text: `${longHeading}\n\nbody`, format: 'card' }),
    (error) => error instanceof UsageError && /--title/i.test(error.message),
  );
});

test('F2: a heading with control characters (BEL) fails closed with UsageError, single- and multi-chunk', () => {
  const belText = '# Heading\u0007\n\nbody';
  assert.throws(
    () => buildReplyPayloads({ text: belText, format: 'card' }),
    (error) => error instanceof UsageError && /--title/i.test(error.message),
  );
  const longBel = '# ' + 'a'.repeat(215) + '\u0007';
  assert.throws(
    () =>
      buildReplyPayloads({
        text: `${longBel}\n\nbody`,
        format: 'card',
        maxChars: 8,
      }),
    (error) => error instanceof UsageError && /--title/i.test(error.message),
  );
});

test('F2: multi-chunk title truncation is surrogate-pair-safe', async () => {
  const emoji = '😀';
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'message', id: 'om_target' },
    text: `# ${emoji.repeat(60)}\n\n${'x'.repeat(200)}`,
    format: 'card',
    maxChars: 12,
  });

  assert.ok(calls.length > 1);
  for (const call of calls) {
    const title = JSON.parse(call.params.data.content).header.title.content;
    // No unpaired surrogates: every high surrogate is followed by its low half.
    for (let i = 0; i < title.length; i += 1) {
      const code = title.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = title.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `unpaired high surrogate at ${i}`);
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        assert.fail(`lone low surrogate at ${i}`);
      }
    }
    assert.ok(Array.from(title).length <= MAX_REPLY_TITLE_LENGTH, `title too long: ${Array.from(title).length}`);
  }
});

// --- F3: CommonMark-compliant ATX closing-hash parsing ----------------------

test('F3: content hashes without preceding whitespace are preserved (# C#)', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# C#\n\nbody',
    format: 'card',
  });
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'C#');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);

  // Deduplicates with an explicit title of the same visible text.
  const dedup = mockClient();
  await deliverReply({
    client: dedup.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# C#\n\nbody',
    format: 'card',
    title: 'C#',
  });
  const dedupCard = JSON.parse(dedup.calls[0].params.data.content);
  assert.equal(dedupCard.header.title.content, 'C#');
  assert.deepEqual(dedupCard.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

test('F3: a closing-hash sequence preceded by whitespace is stripped (# Title ###)', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Title ###\n\nbody',
    format: 'card',
  });
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'Title');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

test('F3: escaped hashes in a heading are unescaped (# C\\#)', async () => {
  const { client, calls } = mockClient();
  await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# C\\#\n\nbody',
    format: 'card',
  });
  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'C#');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

// --- F4: inline Markdown stripped for plain_text promotion & dedup ----------

test('F4: inline Markdown wrappers are stripped when promoting a heading', async () => {
  const cases = [
    ['# **Release**\n\nbody', 'Release'],
    ['# Release `v1`\n\nbody', 'Release v1'],
    ['# *Release*\n\nbody', 'Release'],
    ['# _Release_\n\nbody', 'Release'],
    ['# __Release__\n\nbody', 'Release'],
    ['# ~~Release~~\n\nbody', 'Release'],
    ['# **Release** *and* `v1`\n\nbody', 'Release and v1'],
  ];
  for (const [text, expectedTitle] of cases) {
    const { client, calls } = mockClient();
    await deliverReply({
      client,
      target: { type: 'chat', id: 'oc_target' },
      text,
      format: 'card',
    });
    const card = JSON.parse(calls[0].params.data.content);
    assert.equal(card.header.title.content, expectedTitle, `text=${JSON.stringify(text)}`);
    assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
  }
});

test('F4: deduplication uses the same visible plain-text normalization', async () => {
  async function run(title, wrap) {
    return (async () => {
      const { client, calls } = mockClient();
      await deliverReply({
        client,
        target: { type: 'chat', id: 'oc_target' },
        text: `# ${wrap}\n\nbody`,
        format: 'card',
        title,
      });
      const card = JSON.parse(calls[0].params.data.content);
      assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: 'body' }]);
    })();
  }
  await run('Demo', '**Demo**');
  await run('Demo', '`Demo`');
  await run('Demo', '*Demo*');
  await run('Release v1', '**Release** `v1`');
});

// --- R2 F2: UTF-16 budget + surrogate-safe multi-chunk truncation ---------

function assertNoUnpairedSurrogates(value, label) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label}: unpaired high surrogate at ${i}`);
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`${label}: lone low surrogate at ${i}`);
    }
  }
}

test('R2 F2: 100-emoji auto-promoted heading truncates surrogate-safely across 10 chunks', () => {
  const emojiHeading = `# ${'😀'.repeat(100)}`;
  const body = 'x'.repeat(100);
  const payloads = buildReplyPayloads({
    text: `${emojiHeading}\n\n${body}`,
    format: 'card',
    maxChars: 10,
  });

  assert.equal(payloads.length, 10);
  for (let i = 0; i < payloads.length; i += 1) {
    const title = JSON.parse(payloads[i].content).header.title.content;
    assert.ok(title.length <= MAX_REPLY_TITLE_LENGTH, `chunk ${i}: title ${title.length} > 200`);
    assert.ok(title.endsWith(` (${i + 1}/10)`), `chunk ${i}: title does not end with (${i + 1}/10)`);
    assertNoUnpairedSurrogates(title, `chunk ${i}`);
  }
});

test('R2 F2: 100-emoji explicit title truncates surrogate-safely across 10 chunks', () => {
  const emojiTitle = '😀'.repeat(100);
  // Short heading line + 90 body chars = exactly 10 chunks at maxChars 10.
  const body = 'x'.repeat(90);
  const payloads = buildReplyPayloads({
    text: `# anything\n\n${body}`,
    format: 'card',
    title: emojiTitle,
    maxChars: 10,
  });

  assert.equal(payloads.length, 10);
  for (let i = 0; i < payloads.length; i += 1) {
    const title = JSON.parse(payloads[i].content).header.title.content;
    assert.ok(title.length <= MAX_REPLY_TITLE_LENGTH, `chunk ${i}: title ${title.length} > 200`);
    assert.ok(title.endsWith(` (${i + 1}/10)`), `chunk ${i}: title does not end with (${i + 1}/10)`);
    assertNoUnpairedSurrogates(title, `chunk ${i}`);
  }
});

// --- R2 F4: markdown-aware stripper + plain-text title comparison ---------

test('R2 F4: intraword underscores are never stripped (# foo_bar_baz)', () => {
  assert.equal(extractLeadingCardHeading('# foo_bar_baz\n\nbody').title, 'foo_bar_baz');
  assert.equal(extractLeadingCardHeading('# a__b__c\n\nbody').title, 'a__b__c');
});

test('R2 F4: code spans protect their literal inner text (# `**literal**`)', () => {
  assert.equal(extractLeadingCardHeading('# `**literal**`\n\nbody').title, '**literal**');
});

test('R2 F4: escaped punctuation is unescaped, never emphasis-stripped (# \\*literal\\*)', () => {
  assert.equal(extractLeadingCardHeading('# \\*literal\\*\n\nbody').title, '*literal*');
  assert.equal(extractLeadingCardHeading('# C\\#\n\nbody').title, 'C#');
});

test('R2 F4: explicit title is compared as plain text (no markdown stripping)', async () => {
  // `foo_bar_baz` explicit title vs `# foobarbaz` heading: NO dedup.
  const noDedup = mockClient();
  await deliverReply({
    client: noDedup.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# foobarbaz\n\nbody',
    format: 'card',
    title: 'foo_bar_baz',
  });
  const noDedupCard = JSON.parse(noDedup.calls[0].params.data.content);
  assert.deepEqual(noDedupCard.body.elements, [{ tag: 'markdown', content: '# foobarbaz\n\nbody' }]);

  // `Demo` explicit title vs ``# `Demo` `` heading: DOES dedup.
  const dedup = mockClient();
  await deliverReply({
    client: dedup.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# `Demo`\n\nbody',
    format: 'card',
    title: 'Demo',
  });
  const dedupCard = JSON.parse(dedup.calls[0].params.data.content);
  assert.deepEqual(dedupCard.body.elements, [{ tag: 'markdown', content: 'body' }]);

  // Combined inline markdown promotes to visible plain text.
  const combined = mockClient();
  await deliverReply({
    client: combined.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# **Release** `v1`\n\nbody',
    format: 'card',
  });
  const combinedCard = JSON.parse(combined.calls[0].params.data.content);
  assert.equal(combinedCard.header.title.content, 'Release v1');
  assert.deepEqual(combinedCard.body.elements, [{ tag: 'markdown', content: 'body' }]);
});

// --- R3 F4-1/F4-3: zero-sentinel token scanner ---------------------------

test('R3 F4-1: NUL characters survive the scanner (no sentinel collision)', () => {
  const extracted = extractLeadingCardHeading('# x\u00000\u0000y\n\nbody');
  assert.ok(extracted, 'heading should be promotable');
  assert.equal(extracted.title, 'x\u00000\u0000y');
  // A control char fails closed at the validation contract.
  assert.throws(
    () => buildReplyPayloads({ text: '# x\u00000\u0000y\n\nbody', format: 'card' }),
    (error) => error instanceof UsageError && /--title/i.test(error.message),
  );
  // Escaped punctuation is never substituted into a NUL slot.
  const escaped = extractLeadingCardHeading('# \\*z\\* x\u00000\u0000y\n\nbody');
  assert.equal(escaped.title, '*z* x\u00000\u0000y');
});

test('R3 F4-2: explicit-title dedup is single-pass (no double stripping)', async () => {
  // Visible heading is **literal** (code span protected) !== 'literal'.
  const noDedup1 = mockClient();
  await deliverReply({
    client: noDedup1.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# `**literal**`\n\nbody',
    format: 'card',
    title: 'literal',
  });
  assert.deepEqual(JSON.parse(noDedup1.calls[0].params.data.content).body.elements, [
    { tag: 'markdown', content: '# `**literal**`\n\nbody' },
  ]);

  // Visible heading is *literal* (escape unescaped) !== 'literal'.
  const noDedup2 = mockClient();
  await deliverReply({
    client: noDedup2.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# \\*literal\\*\n\nbody',
    format: 'card',
    title: 'literal',
  });
  assert.deepEqual(JSON.parse(noDedup2.calls[0].params.data.content).body.elements, [
    { tag: 'markdown', content: '# \\*literal\\*\n\nbody' },
  ]);

  // Visible heading is **literal** === '**literal**' -> DOES dedup.
  const dedup = mockClient();
  await deliverReply({
    client: dedup.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# `**literal**`\n\nbody',
    format: 'card',
    title: '**literal**',
  });
  assert.deepEqual(JSON.parse(dedup.calls[0].params.data.content).body.elements, [
    { tag: 'markdown', content: 'body' },
  ]);
});

test('R3 F4-1: multi-backtick code spans match by exact length', () => {
  assert.equal(extractLeadingCardHeading('# ``code ` tick``\n\nbody').title, 'code ` tick');
  // A lone backtick run with no matching close stays literal.
  assert.equal(extractLeadingCardHeading('# `unclosed\n\nbody').title, '`unclosed');
});

test('R3 F4-1: full CommonMark ASCII punctuation escapes unescape', () => {
  assert.equal(extractLeadingCardHeading('# A \\& B \\? C \\: D \\/ E\n\nbody').title, 'A & B ? C : D / E');
});

test('R3 F4-1: Unicode-aware intraword underscore flanking', () => {
  assert.equal(extractLeadingCardHeading('# 中文_foo_中文\n\nbody').title, '中文_foo_中文');
  assert.equal(extractLeadingCardHeading('# 中文 _foo_ 中文\n\nbody').title, '中文 foo 中文');
  assert.equal(extractLeadingCardHeading('# a__b__c\n\nbody').title, 'a__b__c');
});

test('R3 F4-1: emphasis wrapping a literal token strips cleanly', () => {
  assert.equal(extractLeadingCardHeading('# **Release** `v1`\n\nbody').title, 'Release v1');
  assert.equal(extractLeadingCardHeading('# **`v1`**\n\nbody').title, 'v1');
  assert.equal(extractLeadingCardHeading('# **foo \\& bar**\n\nbody').title, 'foo & bar');
});

// --- Strategy B: never-block fallback + warnings[] + --strict -------------

test('Strategy B: default card format never blocks on unheaded prose', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '部署完成，全部测试通过',
    format: 'card',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, [
    {
      code: 'IMPLICIT_TITLE_FALLBACK',
      message:
        'Card 2.0 reply had no --title and no leading Markdown heading; derived a fallback header title so delivery was not blocked.',
      suggestion:
        'Pass --title "<title>" --template <color> (or start the Markdown with a #/## heading) to control the card header explicitly.',
    },
  ]);
  const card = JSON.parse(calls[0].params.data.content);
  assert.deepEqual(card.header, {
    template: 'blue',
    title: { tag: 'plain_text', content: '部署完成，全部测试通过' },
  });
  // Full body intact — the first prose sentence is NOT stripped.
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '部署完成，全部测试通过' }]);
});

test('Strategy B: fallback title is UTF-16-safe truncated to <=40 units with …', () => {
  const longFirst = `${'😀'.repeat(30)} 这是很长的一行部署说明文字`;
  const payloads = buildReplyPayloads({ text: longFirst, format: 'card' });
  const title = JSON.parse(payloads[0].content).header.title.content;
  assert.ok(title.length <= 40, `title ${title.length} > 40`);
  assert.ok(title.endsWith('…'));
  assertNoUnpairedSurrogates(title, 'fallback title');
  assert.equal(title.startsWith('😀'), true);
});

test('Strategy B: fallback strips list/quote markers and inline Markdown', () => {
  const payloads = buildReplyPayloads({
    text: '- **部署完成**：*全部*测试通过\n\nmore body',
    format: 'card',
  });
  const card = JSON.parse(payloads[0].content);
  assert.equal(card.header.title.content, '部署完成：全部测试通过');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '- **部署完成**：*全部*测试通过\n\nmore body' }]);
});

test('Strategy B: code-block-only first line falls back to 通知', () => {
  const payloads = buildReplyPayloads({
    text: '```js\nconst x = 1;\n```\n\nbody text',
    format: 'card',
  });
  const card = JSON.parse(payloads[0].content);
  assert.equal(card.header.title.content, '通知');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '```js\nconst x = 1;\n```\n\nbody text' }]);
});

test('Strategy B: AGENT_LARK_DEFAULT_TITLE overrides the fallback default', () => {
  const payloads = buildReplyPayloads({
    text: '```js\ncode\n```\n\nbody',
    format: 'card',
    env: { AGENT_LARK_DEFAULT_TITLE: '自定义标题' },
  });
  assert.equal(JSON.parse(payloads[0].content).header.title.content, '自定义标题');
});

test('Strategy B: strict mode fails closed on unheaded prose', () => {
  assert.throws(
    () => buildReplyPayloads({ text: '部署完成', format: 'card', strict: true }),
    (error) => error instanceof UsageError && /MISSING_CARD_TITLE/.test(error.message),
  );
});

test('Strategy B: aligned explicit title and promoted headings emit zero warnings', async () => {
  const explicit = mockClient();
  const explicitResult = await deliverReply({
    client: explicit.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '## Section\n\nbody',
    format: 'card',
    title: 'Section',
  });
  assert.deepEqual(explicitResult.warnings, []);
  assert.equal(JSON.parse(explicit.calls[0].params.data.content).header.title.content, 'Section');

  const explicitPlain = mockClient();
  const explicitPlainResult = await deliverReply({
    client: explicitPlain.client,
    target: { type: 'chat', id: 'oc_target' },
    text: 'plain body',
    format: 'card',
    title: 'Other',
  });
  assert.deepEqual(explicitPlainResult.warnings, []);
  assert.equal(JSON.parse(explicitPlain.calls[0].params.data.content).header.title.content, 'Other');

  const promoted = mockClient();
  const promotedResult = await deliverReply({
    client: promoted.client,
    target: { type: 'chat', id: 'oc_target' },
    text: '# Heading\n\nbody',
    format: 'card',
  });
  assert.deepEqual(promotedResult.warnings, []);
  assert.equal(JSON.parse(promoted.calls[0].params.data.content).header.title.content, 'Heading');
});

test('Strategy B: --no-header emits a headerless card with zero warnings', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: 'plain body',
    format: 'card',
    noHeader: true,
  });
  assert.deepEqual(result.warnings, []);
  assert.equal('header' in JSON.parse(calls[0].params.data.content), false);
});

test('Strategy B: --strict rejects --no-header and --format text', () => {
  assert.throws(
    () => parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'card', '--no-header', '--strict']),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
  assert.throws(
    () => parseReplyArgs(['--chat-id', 'oc_x', '--text', 'x', '--format', 'text', '--strict']),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
});

test('Strategy B: CLI --strict with unheaded prose exits 2; default exits 0 with warnings', async () => {
  const strictErr = capture();
  const strictCode = await main(
    ['--chat-id', 'oc_x', '--text', '部署完成', '--format', 'card', '--strict', '--dry-run'],
    { env: {}, stdout: capture().stream, stderr: strictErr.stream },
  );
  assert.equal(strictCode, 2);
  assert.match(strictErr.read(), /MISSING_CARD_TITLE/);

  const fallbackOut = capture();
  const fallbackErr = capture();
  const fallbackCode = await main(
    ['--chat-id', 'oc_x', '--text', '部署完成，全部测试通过', '--format', 'card', '--dry-run', '--json'],
    { env: {}, stdout: fallbackOut.stream, stderr: fallbackErr.stream },
  );
  assert.equal(fallbackCode, 0);
  const result = JSON.parse(fallbackOut.read());
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, 'IMPLICIT_TITLE_FALLBACK');
  // Non-json stderr also carries the [warn] line.
  assert.match(fallbackErr.read(), /\[warn\]/);
});

test('Strategy B: CLI --json surfaces warnings on live delivery', async () => {
  const { client } = mockClient();
  const out = capture();
  const err = capture();
  const code = await main(
    ['--message-id', 'om_target', '--text', '部署完成，全部测试通过', '--format', 'card', '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 'secret' },
      client,
      stdout: out.stream,
      stderr: err.stream,
    },
  );
  assert.equal(code, 0);
  const result = JSON.parse(out.read());
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.warnings.map((w) => w.code),
    ['IMPLICIT_TITLE_FALLBACK'],
  );
  assert.match(err.read(), /\[warn\] IMPLICIT_TITLE_FALLBACK/);
});

// --- Round 5: F1 strict mutual exclusions + F2 boundary + F3/NB-1 docs/env-file

test('R5 F1: buildReplyPayloads rejects noHeader + strict with UsageError', () => {
  assert.throws(
    () =>
      buildReplyPayloads({
        text: 'body',
        format: 'card',
        noHeader: true,
        strict: true,
      }),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
});

test('R5 F1: deliverReply rejects noHeader + strict with UsageError and makes zero API calls', async () => {
  const { client, calls } = mockClient();
  await assert.rejects(
    (async () =>
      deliverReply({
        client,
        target: { type: 'chat', id: 'oc_target' },
        text: 'body',
        format: 'card',
        noHeader: true,
        strict: true,
      }))(),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
  assert.equal(calls.length, 0);
});

test('R5 F1: buildReplyPayloads rejects format text + strict with UsageError (not ReplyError)', () => {
  assert.throws(
    () => buildReplyPayloads({ text: 'body', format: 'text', strict: true }),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
});

test('R5 F1: deliverReply rejects format text + strict with UsageError and makes zero API calls', async () => {
  const { client, calls } = mockClient();
  await assert.rejects(
    (async () =>
      deliverReply({
        client,
        target: { type: 'chat', id: 'oc_target' },
        text: 'body',
        format: 'text',
        strict: true,
      }))(),
    (error) => error instanceof UsageError && /--strict/.test(error.message),
  );
  assert.equal(calls.length, 0);
});

function fallbackTitleOf(text, extra = {}) {
  const payloads = buildReplyPayloads({ text, format: 'card', ...extra });
  return JSON.parse(payloads[0].content).header.title.content;
}

test('R5 F2: fallback title keeps 39 ASCII chars unchanged', () => {
  assert.equal(fallbackTitleOf(`${'a'.repeat(39)}\n\nbody`), 'a'.repeat(39));
});

test('R5 F2: fallback title keeps 40 ASCII chars unchanged with no ellipsis', () => {
  const title = fallbackTitleOf(`${'a'.repeat(40)}\n\nbody`);
  assert.equal(title, 'a'.repeat(40));
  assert.ok(!title.endsWith('…'));
});

test('R5 F2: fallback title truncates 41 ASCII chars to 39 + …', () => {
  const title = fallbackTitleOf(`${'a'.repeat(41)}\n\nbody`);
  assert.equal(title, `${'a'.repeat(39)}…`);
  assert.equal(title.length, 40);
});

test('R5 F2: fallback title keeps 20 emojis (40 UTF-16 units) unchanged', () => {
  const emojis = '😀'.repeat(20);
  assert.equal(fallbackTitleOf(`${emojis}\n\nbody`), emojis);
});

test('R5 F2: fallback title truncates 21 emojis to 19 emojis + … with no unpaired surrogates', () => {
  const title = fallbackTitleOf(`${'😀'.repeat(21)}\n\nbody`);
  assert.equal(title, `${'😀'.repeat(19)}…`);
  assert.equal(title.length, 39);
  assertNoUnpairedSurrogates(title, 'emoji fallback title');
});

test('R5 F3: REPLY_USAGE documents AGENT_LARK_DEFAULT_TITLE and the structured warning', () => {
  assert.match(REPLY_USAGE, /AGENT_LARK_DEFAULT_TITLE/);
  assert.match(REPLY_USAGE, /IMPLICIT_TITLE_FALLBACK/);
  assert.match(REPLY_USAGE, /通知/);
});

test('R5 F3: README.md documents AGENT_LARK_DEFAULT_TITLE in the Configuration table', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /AGENT_LARK_DEFAULT_TITLE/);
  const configTable = readme.slice(readme.indexOf('## Configuration'));
  assert.match(configTable, /\| `AGENT_LARK_DEFAULT_TITLE` \|/);
  assert.match(configTable, /通知/);
});

test('R5 F3: docs/protocol.md agrees on AGENT_LARK_DEFAULT_TITLE and the warning code', () => {
  const protocol = fs.readFileSync(path.join(ROOT, 'docs/protocol.md'), 'utf8');
  assert.match(protocol, /AGENT_LARK_DEFAULT_TITLE/);
  assert.match(protocol, /IMPLICIT_TITLE_FALLBACK/);
});

test('R5 NB-1: --env-file AGENT_LARK_DEFAULT_TITLE drives the fallback title in live delivery', async () => {
  const envFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r5-${process.pid}-${Date.now()}.env`);
  fs.writeFileSync(envFile, 'AGENT_LARK_DEFAULT_TITLE=部署通知\n');
  try {
    const { client, calls } = mockClient();
    const out = capture();
    const code = await main(
      [
        '--message-id',
        'om_target',
        '--text',
        '```js\nconst x = 1;\n```\n\nbody',
        '--format',
        'card',
        '--json',
        '--env-file',
        envFile,
      ],
      {
        env: { FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 'secret' },
        client,
        stdout: out.stream,
        stderr: capture().stream,
      },
    );
    assert.equal(code, 0);
    const result = JSON.parse(out.read());
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['IMPLICIT_TITLE_FALLBACK'],
    );
    assert.equal(JSON.parse(calls[0].params.data.content).header.title.content, '部署通知');
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

test('R5 NB-1: process env overrides --env-file for the fallback title', () => {
  const envFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r5-${process.pid}-${Date.now()}.env`);
  fs.writeFileSync(envFile, 'AGENT_LARK_DEFAULT_TITLE=文件标题\n');
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      envFile,
      env: { AGENT_LARK_DEFAULT_TITLE: '进程标题' },
    });
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '进程标题');
    const fromFile = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      envFile,
      env: {},
    });
    assert.equal(JSON.parse(fromFile[0].content).header.title.content, '文件标题');
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

// --- Round 6: default .env / AGENT_ENV_FILE lookup + REPLY_USAGE warnings[]

test('R6: AGENT_ENV_FILE drives the fallback default title (buildReplyPayloads)', () => {
  const envFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r6-agent-env-file-${process.pid}.env`);
  fs.writeFileSync(envFile, 'AGENT_LARK_DEFAULT_TITLE=环境文件标题\n');
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: {},
    });
    // Without AGENT_ENV_FILE wiring this yields 通知.
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '通知');

    const withFile = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: { AGENT_ENV_FILE: envFile },
    });
    assert.equal(JSON.parse(withFile[0].content).header.title.content, '环境文件标题');
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

test('R6: AGENT_ENV_FILE drives the fallback default title via main() live delivery', async () => {
  const envFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r6-agent-env-file-main-${process.pid}.env`);
  fs.writeFileSync(envFile, 'AGENT_LARK_DEFAULT_TITLE=部署通知\n');
  try {
    const { client, calls } = mockClient();
    const out = capture();
    const code = await main(
      ['--message-id', 'om_target', '--text', '```js\nconst x = 1;\n```\n\nbody', '--format', 'card', '--json'],
      {
        env: {
          FEISHU_APP_ID: 'cli_x',
          FEISHU_APP_SECRET: 'secret',
          AGENT_ENV_FILE: envFile,
        },
        client,
        stdout: out.stream,
        stderr: capture().stream,
      },
    );
    assert.equal(code, 0);
    const result = JSON.parse(out.read());
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ['IMPLICIT_TITLE_FALLBACK'],
    );
    assert.equal(JSON.parse(calls[0].params.data.content).header.title.content, '部署通知');
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

test('R6: default .env (package root) drives the fallback default title', () => {
  const envDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-lark-reply-r6-'));
  try {
    fs.writeFileSync(path.join(envDir, '.env'), 'AGENT_LARK_DEFAULT_TITLE=默认标题\n');
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: {},
      packageRoot: envDir,
    });
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '默认标题');
  } finally {
    fs.rmSync(envDir, { recursive: true, force: true });
  }
});

test('R6: absent default .env never throws and falls back to 通知', () => {
  const envDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-lark-reply-r6-empty-'));
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: {},
      packageRoot: envDir,
    });
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '通知');
  } finally {
    fs.rmSync(envDir, { recursive: true, force: true });
  }
});

test('R6: REPLY_USAGE documents the structured warnings[] JSON field', () => {
  assert.match(REPLY_USAGE, /warnings\[\]/);
  assert.match(REPLY_USAGE, /IMPLICIT_TITLE_FALLBACK/);
});

// --- Round 7: single authoritative env file, zero fallthrough

test('R7: explicit --env-file omitting AGENT_LARK_DEFAULT_TITLE never falls through to AGENT_ENV_FILE', () => {
  const explicitFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r7-explicit-${process.pid}.env`);
  const lowerFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r7-lower-${process.pid}.env`);
  fs.writeFileSync(explicitFile, 'FEISHU_APP_ID=cli_x\n');
  fs.writeFileSync(lowerFile, 'AGENT_LARK_DEFAULT_TITLE=其他标题\n');
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: { AGENT_ENV_FILE: lowerFile },
      envFile: explicitFile,
    });
    // Zero fallthrough: the explicit file omits the key, so the built-in
    // default wins — the lower-priority AGENT_ENV_FILE value must NOT leak in.
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '通知');
  } finally {
    fs.rmSync(explicitFile, { force: true });
    fs.rmSync(lowerFile, { force: true });
  }
});

test('R7: explicit --env-file omitting the key never falls through to package-root .env', () => {
  const explicitFile = path.join(fs.realpathSync(os.tmpdir()), `agent-lark-reply-r7-explicit-root-${process.pid}.env`);
  const envDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-lark-reply-r7-'));
  fs.writeFileSync(explicitFile, 'FEISHU_APP_ID=cli_x\n');
  fs.writeFileSync(path.join(envDir, '.env'), 'AGENT_LARK_DEFAULT_TITLE=其他标题\n');
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: {},
      envFile: explicitFile,
      packageRoot: envDir,
    });
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '通知');
  } finally {
    fs.rmSync(explicitFile, { force: true });
    fs.rmSync(envDir, { recursive: true, force: true });
  }
});

test('R7: AGENT_ENV_FILE selecting the authoritative file omits the key -> no package-root fallthrough', () => {
  const envDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-lark-reply-r7-2-'));
  const agentEnvFile = path.join(envDir, 'agent.env');
  fs.writeFileSync(agentEnvFile, 'FEISHU_APP_ID=cli_x\n');
  fs.writeFileSync(path.join(envDir, '.env'), 'AGENT_LARK_DEFAULT_TITLE=其他标题\n');
  try {
    const payloads = buildReplyPayloads({
      text: '```js\ncode\n```\n\nbody',
      format: 'card',
      env: { AGENT_ENV_FILE: agentEnvFile },
      packageRoot: envDir,
    });
    assert.equal(JSON.parse(payloads[0].content).header.title.content, '通知');
  } finally {
    fs.rmSync(envDir, { recursive: true, force: true });
  }
});

// --- PR-3: Title contract warnings (TITLE_HEADING_MISMATCH & MULTIPLE_H1_HEADINGS)

test('PR-3: explicit --title mismatching leading heading emits TITLE_HEADING_MISMATCH and keeps body untouched', async () => {
  const { client, calls } = mockClient();
  const result = await deliverReply({
    client,
    target: { type: 'chat', id: 'oc_target' },
    text: '## Actual Heading\n\nbody paragraph',
    format: 'card',
    title: 'Different Title',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.warnings.map((w) => w.code),
    ['TITLE_HEADING_MISMATCH'],
  );
  assert.match(result.warnings[0].message, /Different Title/);
  assert.match(result.warnings[0].message, /Actual Heading/);
  assert.equal(typeof result.warnings[0].suggestion, 'string');

  const card = JSON.parse(calls[0].params.data.content);
  assert.equal(card.header.title.content, 'Different Title');
  assert.deepEqual(card.body.elements, [{ tag: 'markdown', content: '## Actual Heading\n\nbody paragraph' }]);
});

test('PR-3: multiple outside-fence H1 headings and header + residual H1 emit MULTIPLE_H1_HEADINGS without mutating body', async () => {
  const multiPromoted = buildReplyPayloads({
    text: '# First Title\n\nintro\n\n# Second Title\n\ndetails',
    format: 'card',
  });
  assert.deepEqual(
    (multiPromoted.warnings ?? []).map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );
  const promotedCard = JSON.parse(multiPromoted[0].content);
  assert.equal(promotedCard.header.title.content, 'First Title');
  assert.deepEqual(promotedCard.body.elements, [{ tag: 'markdown', content: 'intro\n\n# Second Title\n\ndetails' }]);

  const multiNoHeader = buildReplyPayloads({
    text: '# First\n\nbody\n\n# Second',
    format: 'card',
    noHeader: true,
  });
  assert.deepEqual(
    (multiNoHeader.warnings ?? []).map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );
  assert.deepEqual(JSON.parse(multiNoHeader[0].content).body.elements, [
    { tag: 'markdown', content: '# First\n\nbody\n\n# Second' },
  ]);

  const residualWithExplicit = buildReplyPayloads({
    text: 'intro paragraph\n\n# Residual Heading',
    format: 'card',
    title: 'Card Title',
  });
  assert.deepEqual(
    (residualWithExplicit.warnings ?? []).map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );
  const residualCard = JSON.parse(residualWithExplicit[0].content);
  assert.equal(residualCard.header.title.content, 'Card Title');
  assert.deepEqual(residualCard.body.elements, [{ tag: 'markdown', content: 'intro paragraph\n\n# Residual Heading' }]);
});

test('PR-3: # lines inside backtick and tilde fenced code blocks produce zero false positives', () => {
  const fencedMd = [
    '# Release Summary',
    '',
    '```bash',
    '# comment inside backtick fence',
    'echo ok',
    '```',
    '',
    '~~~markdown',
    '# heading inside tilde fence',
    '~~~',
    '',
    '## Details',
    'All green.',
  ].join('\n');

  const promoted = buildReplyPayloads({ text: fencedMd, format: 'card' });
  assert.deepEqual(promoted.warnings ?? [], []);
  assert.equal(JSON.parse(promoted[0].content).header.title.content, 'Release Summary');

  const explicitOnFenced = buildReplyPayloads({
    text: '```md\n# Fenced Heading\n```\n\n~~~\n# Another Fenced Heading\n~~~',
    format: 'card',
    title: 'Code Sample',
  });
  assert.deepEqual(explicitOnFenced.warnings ?? [], []);
  assert.equal(JSON.parse(explicitOnFenced[0].content).header.title.content, 'Code Sample');
});

test('PR-3: single promoted H1 and heading-only inputs emit zero false positives', () => {
  const singlePromoted = buildReplyPayloads({
    text: '# Single Title\n\n## Section\n\nbody text',
    format: 'card',
  });
  assert.deepEqual(singlePromoted.warnings ?? [], []);

  const headingOnlyPromoted = buildReplyPayloads({
    text: '# Only A Heading',
    format: 'card',
  });
  assert.deepEqual(headingOnlyPromoted.warnings ?? [], []);

  const headingOnlyMatchingExplicit = buildReplyPayloads({
    text: '# Only A Heading',
    format: 'card',
    title: 'Only A Heading',
  });
  assert.deepEqual(headingOnlyMatchingExplicit.warnings ?? [], []);
});

test('PR-3: warnings propagate through dry-run, live JSON, and stderr without breaking ok, exit 0, or --strict', async () => {
  const dryOut = capture();
  const dryErr = capture();
  const dryCode = await main(
    [
      '--chat-id',
      'oc_x',
      '--text',
      '# Leading\n\nbody\n\n# Second',
      '--title',
      'Custom Title',
      '--format',
      'card',
      '--strict',
      '--dry-run',
      '--json',
    ],
    { env: {}, stdout: dryOut.stream, stderr: dryErr.stream },
  );
  assert.equal(dryCode, 0);
  const dryResult = JSON.parse(dryOut.read());
  assert.equal(dryResult.ok, true);
  assert.deepEqual(
    dryResult.warnings.map((w) => w.code),
    ['TITLE_HEADING_MISMATCH', 'MULTIPLE_H1_HEADINGS'],
  );
  assert.match(dryErr.read(), /\[warn\] TITLE_HEADING_MISMATCH:/);
  assert.match(dryErr.read(), /\[warn\] MULTIPLE_H1_HEADINGS:/);

  const { client, calls } = mockClient();
  const liveOut = capture();
  const liveErr = capture();
  const liveCode = await main(
    ['--message-id', 'om_target', '--text', '# First\n\nbody\n\n# Second', '--format', 'card', '--strict', '--json'],
    {
      env: { FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 'secret' },
      client,
      stdout: liveOut.stream,
      stderr: liveErr.stream,
    },
  );
  assert.equal(liveCode, 0);
  const liveResult = JSON.parse(liveOut.read());
  assert.equal(liveResult.ok, true);
  assert.deepEqual(
    liveResult.warnings.map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );
  assert.match(liveErr.read(), /\[warn\] MULTIPLE_H1_HEADINGS:/);
  assert.equal(JSON.parse(calls[0].params.data.content).header.title.content, 'First');

  // --strict still fails closed on unheaded prose (even if a later H1 exists).
  const strictErr = capture();
  const strictCode = await main(
    ['--chat-id', 'oc_x', '--text', 'plain lead\n\n# Late H1', '--format', 'card', '--strict', '--dry-run'],
    { env: {}, stdout: capture().stream, stderr: strictErr.stream },
  );
  assert.equal(strictCode, 2);
  assert.match(strictErr.read(), /MISSING_CARD_TITLE/);
});
