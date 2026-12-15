import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractMessageText,
  hasBotMention,
  stripMentions,
} from '../src/messages.mjs';

test('extracts text messages and strips @_user_N placeholders', () => {
  const result = extractMessageText({
    message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 帮我看下本周计划' }),
  });

  assert.deepEqual(result, {
    messageType: 'text',
    text: '帮我看下本周计划',
    supported: true,
    images: [],
  });
});

test('extracts post messages with title, links and mention tags', () => {
  const content = JSON.stringify({
    title: '周报',
    content: [
      [
        { tag: 'at', user_id: 'ou_bot', user_name: 'Assistant Bot' },
        { tag: 'text', text: ' 本周进展：' },
      ],
      [
        { tag: 'text', text: '详情见 ' },
        { tag: 'a', text: '看板', href: 'https://example.com/board' },
      ],
      [{ tag: 'emotion', emoji_type: 'SMILE' }],
    ],
  });

  const result = extractMessageText({ message_type: 'post', content });

  assert.equal(result.supported, true);
  assert.equal(result.messageType, 'post');
  assert.equal(result.text, '周报\n本周进展：\n详情见 看板');
});

test('extracts locale-wrapped post payloads', () => {
  const content = JSON.stringify({
    zh_cn: {
      title: '',
      content: [[{ tag: 'text', text: '你好' }], [{ tag: 'text', text: '世界' }]],
    },
  });

  const result = extractMessageText({ message_type: 'post', content });
  assert.equal(result.text, '你好\n世界');
});

test('post extraction falls back to href when link text is missing', () => {
  const content = JSON.stringify({
    content: [[{ tag: 'a', href: 'https://example.com/x' }]],
  });
  const result = extractMessageText({ message_type: 'post', content });
  assert.equal(result.text, 'https://example.com/x');
});

test('unsupported message types become an explicit placeholder', () => {
  const result = extractMessageText({
    message_type: 'audio',
    content: JSON.stringify({ file_key: 'file_x' }),
  });

  assert.equal(result.supported, false);
  assert.equal(result.text, '[unsupported Feishu message_type: audio]');
  assert.deepEqual(result.images, []);
});

test('image messages extract image_key and are supported', () => {
  const result = extractMessageText({
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_v2_abc123' }),
  });

  assert.deepEqual(result, {
    messageType: 'image',
    text: '',
    supported: true,
    images: [{ imageKey: 'img_v2_abc123' }],
  });
});

test('image messages with a missing or invalid image_key fail closed', () => {
  for (const content of [
    '{}',
    JSON.stringify({ image_key: '' }),
    JSON.stringify({ image_key: '   ' }),
    JSON.stringify({ image_key: 42 }),
    JSON.stringify({ image_key: '../evil' }),
    JSON.stringify({ image_key: 'img_ok/extra' }),
    '{bad',
    'null',
  ]) {
    const result = extractMessageText({ message_type: 'image', content });
    assert.equal(result.supported, false, `content=${content}`);
    assert.equal(result.messageType, 'image');
    assert.equal(result.text, '[unsupported Feishu message_type: image]');
    assert.deepEqual(result.images, []);
  }
});

test('post messages collect img nodes in order and dedupe exact duplicate keys', () => {
  const content = JSON.stringify({
    title: '截图',
    content: [
      [
        { tag: 'text', text: '第一张 ' },
        { tag: 'img', image_key: 'img_a' },
        { tag: 'img', image_key: 'img_b', alt: '图表 B' },
      ],
      [
        { tag: 'img', image_key: 'img_a' },
        { tag: 'img', image_key: 'img_c' },
        { tag: 'img' },
        { tag: 'text', text: ' 完成' },
      ],
    ],
  });

  const result = extractMessageText({ message_type: 'post', content });

  assert.equal(result.supported, true);
  assert.equal(result.messageType, 'post');
  assert.equal(result.text, '截图\n第一张\n完成');
  assert.deepEqual(result.images, [
    { imageKey: 'img_a' },
    { imageKey: 'img_b', alt: '图表 B' },
    { imageKey: 'img_c' },
  ]);
});

test('post messages without img nodes return an empty images array', () => {
  const content = JSON.stringify({
    content: [[{ tag: 'text', text: 'hello' }]],
  });
  const result = extractMessageText({ message_type: 'post', content });
  assert.deepEqual(result.images, []);
});

test('locale-wrapped post payloads also collect img nodes', () => {
  const content = JSON.stringify({
    zh_cn: {
      title: '',
      content: [[{ tag: 'img', image_key: 'img_locale' }]],
    },
  });
  const result = extractMessageText({ message_type: 'post', content });
  assert.deepEqual(result.images, [{ imageKey: 'img_locale' }]);
});

test('malformed content does not throw', () => {
  assert.deepEqual(extractMessageText({ message_type: 'text', content: '{bad' }), {
    messageType: 'text',
    text: '',
    supported: true,
    images: [],
  });
  assert.equal(
    extractMessageText({ message_type: 'post', content: 'null' }).text,
    '',
  );
});

test('stripMentions handles text placeholders, @_all and <at> tags', () => {
  assert.equal(
    stripMentions('@_user_1  @_user_22 hello @_all\n\n\nworld'),
    'hello\n\nworld',
  );
  assert.equal(
    stripMentions('<at user_id="ou_x">Bot</at> 请处理'),
    '请处理',
  );
});

test('hasBotMention detects the mentions array and @_all fallback', () => {
  assert.equal(hasBotMention({ mentions: [{ key: '@_user_1' }] }), true);
  assert.equal(hasBotMention({ mentions: [] }), false);
  assert.equal(hasBotMention({}), false);
  assert.equal(hasBotMention({ content: JSON.stringify({ text: '@_all 开会' }) }), true);
});
