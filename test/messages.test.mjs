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
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_x' }),
  });

  assert.equal(result.supported, false);
  assert.equal(result.text, '[unsupported Feishu message_type: image]');
});

test('malformed content does not throw', () => {
  assert.deepEqual(extractMessageText({ message_type: 'text', content: '{bad' }), {
    messageType: 'text',
    text: '',
    supported: true,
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
